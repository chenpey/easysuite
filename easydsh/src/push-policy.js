/**
 * Top-level task notification policy (`src/push-policy.js`).
 *
 * Subscribes to DSH root lifecycle events and the two decision waterfalls
 * (`approval/request`, `user-questions/request`) and maintains an in-memory
 * per-session state machine: epoch, completion debounce, decision grace and
 * retry window. Only a truly finished top-level task (`task-completed`), a
 * stopped/stuck task (`task-interrupted` / `task-stuck`) or a decision waiting
 * on the user (`decision-required`) produces a notification.
 *
 * Waterfall listeners are registered with `{ prepend: true }` and always
 * `return next()` from inside a try/catch so a policy failure can never claim
 * or break a decision. Completion probes are fail-closed: missing services,
 * malformed shapes and thrown probes all report `'unknown'` and suppress
 * `task-completed`.
 *
 * Policy state is memory-only: a DSH restart tracks only sessions that enter
 * the running state afterwards and never replays history.
 */
import { createHash } from 'node:crypto'

/** Debounce after idle before confirming that the whole top-level task finished. */
// shortcut: 3 秒静默确认，过滤子代理结算与 goal 续跑瞬态假 idle.
export const COMPLETION_DEBOUNCE_MS = 3_000

/** Grace period for a decision request (absorbs instant local approvals/cancels). */
// shortcut: 1.5 秒宽限期，兼顾立即提醒与吸收本机秒批/瞬时取消.
export const DECISION_GRACE_MS = 1_500

/** Non-blocking poll interval for `agent.whenIdle()` maintenance detection. */
// shortcut: 非阻塞探测 agent.whenIdle() 是否仍处于 runMaintenance.
const MAINTENANCE_POLL_MS = 50

/** Consecutive retries before a retry window can count as stuck. */
// shortcut: 连续重试第 3 次起纳入卡住判定，过滤偶发 1-2 次抖动.
export const RETRY_STUCK_MIN_COUNT = 3

/** `mode:'always'` infinite retries reach the stuck threshold here. */
// shortcut: mode:'always' 无限重试达到第 5 次即判卡住，约 15.5s.
export const RETRY_STUCK_ALWAYS_COUNT = 5

/** Elapsed retry window duration that counts as stuck. */
// shortcut: 持续重试满 30 秒判卡住，覆盖长 Retry-After.
export const RETRY_STUCK_MIN_ELAPSED_MS = 30_000

/** Per-session dedupe set cap with FIFO eviction. */
// shortcut: 单会话内存去重集合上限，FIFO 淘汰.
const MAX_DEDUPE_ENTRIES_PER_SESSION = 64

const LLM_CODE_RE = /^[A-Z0-9_]{1,40}$/u
const ROUTE_MODEL_CODES = new Set([
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  'CLIENT_UPGRADE_REQUIRED',
])
const AUTH_CODES = new Set([
  'AUTH',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'NO_CREDENTIAL_STORE',
])
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT'])
const ROUTE_UNREACHABLE_CODES = new Set([
  'TIMEOUT',
  'TRANSPORT',
  'SERVER',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'INVALID_RESPONSE',
])
const CONTEXT_CODES = new Set([
  'CONTEXT_WINDOW_EXCEEDED',
  'CONTENT_REFUSED',
  'IMAGE_OFFLOAD_REQUIRED',
  'UNSUPPORTED_CONTENT',
])

const KIND_TITLES = {
  'task-completed': { zh: 'DSH · 任务已完成', en: 'DSH · Task completed' },
  'decision-required': { zh: 'DSH · 需要你的决策', en: 'DSH · Decision needed' },
  'task-interrupted': { zh: 'DSH · 任务已中断', en: 'DSH · Task interrupted' },
  'task-stuck': { zh: 'DSH · 任务疑似卡住', en: 'DSH · Task appears stuck' },
  test: { zh: 'DSH · 测试通知', en: 'DSH · Test notification' },
}

const KIND_SHORT = {
  'task-completed': 'done',
  'decision-required': 'dec',
  'task-interrupted': 'int',
  'task-stuck': 'stk',
  test: 'test',
}

const KIND_DELIVERY = {
  'task-completed': { ttl: 86_400, urgency: 'normal' },
  'decision-required': { ttl: 14_400, urgency: 'high' },
  'task-interrupted': { ttl: 21_600, urgency: 'high' },
  'task-stuck': { ttl: 14_400, urgency: 'high' },
  test: { ttl: 60, urgency: 'high' },
}

const INTERRUPTED_TEXT = {
  'route-model': {
    zh: '模型或路由不可用，建议检查或切换模型',
    en: 'The model or route is unavailable; check or switch models',
  },
  auth: {
    zh: '模型鉴权异常，请检查凭据或切换模型',
    en: 'Model authentication failed; check credentials or switch models',
  },
  'quota-rate': {
    zh: '模型额度或频控受限，建议考虑切换模型',
    en: 'Model quota or rate limit reached; consider switching models',
  },
  'route-unreachable': {
    zh: '模型路由持续异常或超时，建议考虑切换模型',
    en: 'The model route keeps failing or timing out; consider switching models',
  },
  'context-content': {
    zh: '请求触及上下文或内容边界，需要你处理',
    en: 'The request hit a context or content limit and needs your attention',
  },
  'max-tokens': {
    zh: '输出达到上限，任务已中断',
    en: 'Output reached the limit and the task stopped',
  },
  blocked: {
    zh: '任务在当前步骤被暂停，需要你查看',
    en: 'The task was held at its next step; review it when you can',
  },
  aborted: {
    zh: '任务已被中断',
    en: 'The task was interrupted',
  },
  other: {
    zh: '任务执行出错并已中断',
    en: 'The task failed and stopped',
  },
}

const GOAL_BLOCKED_TEXT = {
  'round-limit': {
    zh: '目标轮次已达上限，需要你决定是否继续',
    en: 'The goal reached its round limit; decide whether to continue',
  },
  'queue-failed': {
    zh: '目标续跑排队失败，需要你查看',
    en: 'The goal continuation could not be queued; review it when you can',
  },
  'prompt-rejected': {
    zh: '目标续跑被拒绝，需要你查看',
    en: 'The goal continuation was declined; review it when you can',
  },
  default: {
    zh: '目标已阻塞，需要你查看',
    en: 'The goal is blocked and needs your attention',
  },
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength)
}

function clipText(value, maxLength) {
  const text = String(value)
  return text.length <= maxLength ? text : text.slice(0, maxLength)
}

/**
 * Redacted `LlmFailure` classification. Only a literal uppercase error code
 * is extracted; raw `error.message` never reaches a lock-screen payload.
 * @param error - `LlmFailure` or any unknown error value.
 * @returns `{ category, code }` where category is one of the six fixed classes.
 */
export function classifyLlmFailure(error) {
  const raw = isRecord(error) && typeof error.code === 'string' && LLM_CODE_RE.test(error.code) ? error.code : ''
  let category = 'other'
  if (raw !== '') {
    if (ROUTE_MODEL_CODES.has(raw) || raw.startsWith('INVALID_MODEL_')) category = 'route-model'
    else if (AUTH_CODES.has(raw)) category = 'auth'
    else if (QUOTA_CODES.has(raw)) category = 'quota-rate'
    else if (ROUTE_UNREACHABLE_CODES.has(raw) || raw.startsWith('HTTP_')) category = 'route-unreachable'
    else if (CONTEXT_CODES.has(raw)) category = 'context-content'
  }
  return { category, code: raw }
}

function sessionHash(sessionId) {
  return createHash('sha256').update(String(sessionId)).digest('base64url').slice(0, 12)
}

function notificationId(seed) {
  return createHash('sha256').update(String(seed)).digest('hex').slice(0, 16)
}

function bodyFor({ kind, locale, title, category, reasonCode, decision }) {
  const en = locale === 'en'
  const quotedTitle = title === '' ? '' : (en ? `“${title}” ` : `「${title}」`)
  if (kind === 'task-completed') {
    if (en) return title === '' ? 'Your DSH task has finished' : `${title} has finished`
    return title === '' ? 'DSH 任务已全部完成' : `${quotedTitle}已全部完成`
  }
  if (kind === 'decision-required') {
    const type = isRecord(decision) ? decision.type : ''
    if (type === 'approval') {
      const toolName = sanitizeText(decision.toolName, 80)
      const text = en
        ? `Tool approval needed${toolName === '' ? '' : `: ${toolName}`}`
        : `工具审批${toolName === '' ? '' : `：${toolName}`}`
      return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
    }
    if (type === 'question') {
      const detail = sanitizeText(decision.header || decision.question, 80)
      const text = en ? `Question${detail === '' ? '' : `: ${detail}`}` : `需要回答${detail === '' ? '' : `：${detail}`}`
      return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
    }
    if (type === 'plan-review') {
      const detail = sanitizeText(decision.header || decision.question, 80)
      const text = en ? `Plan review${detail === '' ? '' : `: ${detail}`}` : `计划待确认${detail === '' ? '' : `：${detail}`}`
      return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
    }
    if (type === 'goal-paused') {
      const text = en
        ? 'The model paused the goal and is waiting for your decision'
        : '模型已暂停目标，等待你决定是否继续'
      return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
    }
    const text = en ? 'The task is paused and waiting for you' : '任务暂停，等待你的处理'
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
  }
  if (kind === 'task-interrupted') {
    const entry = INTERRUPTED_TEXT[category] ?? INTERRUPTED_TEXT.other
    const text = en ? entry.en : entry.zh
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
  }
  if (kind === 'task-stuck') {
    if (category === 'goal-blocked') {
      const entry = GOAL_BLOCKED_TEXT[reasonCode] ?? GOAL_BLOCKED_TEXT.default
      const text = en ? entry.en : entry.zh
      return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
    }
    const text = en
      ? 'The model route keeps retrying; consider switching models'
      : '模型路由持续重试，建议考虑切换模型'
    return en ? `${quotedTitle}${text}` : `${quotedTitle}${text}`
  }
  if (kind === 'test') {
    return en
      ? 'EasyDSH push delivery works. You will be notified when tasks finish, stop, or need a decision.'
      : 'EasyDSH 推送链路正常，任务完成、中断或需要决策时会通知你。'
  }
  return ''
}

/**
 * Render one lock-screen-safe notification payload and its delivery headers.
 * @param input.kind - `task-completed | decision-required | task-interrupted | task-stuck | test`.
 * @param input.locale - `'zh' | 'en'` (any other value falls back to `'zh'`).
 * @param input.sessionId - session id (hashed into tag/topic; never included in plaintext).
 * @param input.sessionTitle - optional session title (sanitized, ≤36 chars).
 * @param input.category - interruption category or `goal-blocked`/`retry` for stuck.
 * @param input.reasonCode - `blockedReason.code` for a blocked goal.
 * @param input.decision - structured decision summary (`{ type, toolName, header, question }`).
 * @param input.dedupeKey - stable event key used to derive the 16-hex payload id.
 * @param input.now - epoch milliseconds.
 * @returns `{ payload, ttl, urgency, topic? }`.
 */
export function renderNotification({
  kind,
  locale = 'zh',
  sessionId = '',
  sessionTitle = '',
  category = 'other',
  reasonCode = '',
  decision = null,
  dedupeKey = '',
  now = Date.now(),
}) {
  const lang = locale === 'en' ? 'en' : 'zh'
  const safeKind = Object.hasOwn(KIND_TITLES, kind) ? kind : 'task-interrupted'
  const titleText = sanitizeText(sessionTitle, 36)
  const title = KIND_TITLES[safeKind][lang]
  const body = clipText(bodyFor({ kind: safeKind, locale: lang, title: titleText, category, reasonCode, decision }), 160)
  const h12 = sessionHash(sessionId)
  const short = KIND_SHORT[safeKind]
  const tag = `ed-${short}-${h12}`
  const delivery = KIND_DELIVERY[safeKind]
  const payload = {
    v: 1,
    id: notificationId(dedupeKey || `${safeKind}:${sessionId}:${now}`),
    kind: safeKind,
    title: clipText(title, 60),
    body,
    tag,
    url: '/',
    ts: typeof now === 'number' && Number.isFinite(now) ? now : Date.now(),
  }
  return {
    payload,
    ttl: delivery.ttl,
    urgency: delivery.urgency,
    ...(safeKind === 'test' ? {} : { topic: tag }),
  }
}

function isTopLevelSession(session) {
  const origin = session?.header?.origin
  return origin !== 'subagent' && origin !== 'side'
}

function agentIdOf(agent) {
  if (typeof agent?.id === 'string' && agent.id !== '') return agent.id
  if (typeof agent?.session?.id === 'string' && agent.session.id !== '') return agent.session.id
  return ''
}

function createState(sid) {
  return {
    sid,
    session: undefined,
    epoch: 0,
    seenRunning: false,
    lastStatus: undefined,
    lastTurn: 0,
    lastTurnEnd: null,
    completionTimer: null,
    goalCompleted: false,
    goalSeen: false,
    goalsServiceSeen: false,
    subagentSeen: false,
    subagentsServiceSeen: false,
    activeSubagents: new Set(),
    pauses: [],
    pendingDecisions: new Map(),
    approvalCallIds: new Map(),
    retryWindow: null,
    errorTurn: null,
    dedupe: new Set(),
    dedupeOrder: [],
  }
}

/**
 * Create the notification policy for one admin context.
 * @param options.ctx - root Cordis context (listeners registered through `ctx.on`).
 * @param options.sender - push sender (`notify`, `cancelPending`).
 * @param options.isEnabled - returns whether remote push delivery is active.
 * @param options.now - clock injection for tests.
 * @param options.setTimeoutFn - timer injection for tests.
 * @param options.clearTimeoutFn - timer injection for tests.
 * @param options.logger - optional logger.
 */
export function createPushPolicy({
  ctx,
  sender,
  isEnabled = () => true,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  logger,
}) {
  const sessions = new Map()
  const subagentRoots = new Map()
  const disposers = []
  let disposed = false

  function readService(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
    } catch {
      return undefined
    }
  }

  function ensureState(sid) {
    let state = sessions.get(sid)
    if (state === undefined) {
      state = createState(sid)
      sessions.set(sid, state)
    }
    return state
  }

  function rememberDedupe(state, key) {
    if (state.dedupe.has(key)) return false
    state.dedupe.add(key)
    state.dedupeOrder.push(key)
    while (state.dedupeOrder.length > MAX_DEDUPE_ENTRIES_PER_SESSION) {
      const oldest = state.dedupeOrder.shift()
      state.dedupe.delete(oldest)
    }
    return true
  }

  function titleFor(state) {
    try {
      const service = readService('sessionTitle')
      let session = state.session
      if (session === undefined) {
        const agents = readService('agents')
        session = agents?.get?.(state.sid)?.session
      }
      const snapshot = session === undefined ? undefined : service?.get?.(session)
      return typeof snapshot?.title === 'string' ? snapshot.title : ''
    } catch {
      return ''
    }
  }

  function emitNotification(state, { kind, dedupeKey, dispatchKey, category, reasonCode, decision }) {
    if (!rememberDedupe(state, dedupeKey)) return false
    if (disposed) return false
    let enabled = false
    try {
      enabled = isEnabled() === true
    } catch {
      enabled = false
    }
    if (!enabled) return false
    const model = {
      kind,
      sessionId: state.sid,
      sessionTitle: titleFor(state),
      category,
      reasonCode,
      decision,
      dedupeKey,
      now: now(),
    }
    try {
      const result = sender?.notify?.({ model, dispatchKey: dispatchKey ?? dedupeKey })
      if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
        result.catch((error) => {
          logger?.warn?.('easydsh: 推送通知失败', { code: error?.code ?? 'unknown' })
        })
      }
    } catch (error) {
      logger?.warn?.('easydsh: 推送通知失败', { code: error?.code ?? 'unknown' })
    }
    return true
  }

  function clearCompletion(state) {
    if (state.completionTimer !== null) {
      clearTimeoutFn(state.completionTimer)
      state.completionTimer = null
    }
  }

  function scheduleCompletion(state, { purpose = 'completed', turn, epoch = state.epoch, delay = COMPLETION_DEBOUNCE_MS } = {}) {
    clearCompletion(state)
    state.completionTimer = setTimeoutFn(() => {
      state.completionTimer = null
      void verifyTaskCompleted(state, { epoch, turn, purpose })
    }, delay)
  }

  function rescheduleForPurpose(state, epoch, turn, purpose) {
    scheduleCompletion(state, { purpose, turn, epoch })
  }

  function markRunning(state) {
    state.seenRunning = true
    state.epoch += 1
    state.lastTurnEnd = null
    clearCompletion(state)
    try {
      sender?.cancelPending?.(`task-completed:${state.sid}`)
    } catch {
      // Cancellation is best-effort.
    }
  }

  async function probeMaintenance(agent) {
    let whenIdle
    try {
      whenIdle = agent.whenIdle()
    } catch {
      return 'unknown'
    }
    if (whenIdle === null || typeof whenIdle !== 'object' || typeof whenIdle.then !== 'function') return 'unknown'
    let settled = null
    const settledPromise = Promise.resolve(whenIdle).then(() => {
      settled = 'idle'
      return settled
    }, () => {
      settled = 'unknown'
      return settled
    })
    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeoutFn(() => resolve('busy'), MAINTENANCE_POLL_MS)
    })
    try {
      return await Promise.race([settledPromise, timeoutPromise])
    } finally {
      clearTimeoutFn(timer)
    }
  }

  async function verifyTaskCompleted(state, { epoch, turn, purpose }) {
    const sid = state.sid
    if (disposed || state.epoch !== epoch) return 'stale'
    const agents = readService('agents')
    const jobs = readService('jobs')
    if (agents === undefined || agents === null || typeof agents.get !== 'function'
      || jobs === undefined || jobs === null || typeof jobs.list !== 'function'
      || typeof ctx?.waterfall !== 'function') {
      return 'unknown'
    }
    let agent
    try {
      agent = agents.get(sid)
    } catch {
      return 'unknown'
    }
    if (disposed || state.epoch !== epoch) return 'stale'
    if (!isRecord(agent) || agent.status !== 'idle') return 'not-idle'
    if (typeof agent.whenIdle !== 'function' || !isRecord(agent.inbox)
      || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep)) {
      return 'unknown'
    }
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return 'busy'
    const maintenance = await probeMaintenance(agent)
    if (disposed || state.epoch !== epoch) return 'stale'
    if (maintenance === 'unknown') return 'unknown'
    if (maintenance === 'busy') {
      rescheduleForPurpose(state, epoch, turn, purpose)
      return 'deferred'
    }
    for (const scope of [undefined, sid]) {
      let roster
      try {
        roster = await jobs.list(scope)
      } catch {
        return 'unknown'
      }
      if (disposed || state.epoch !== epoch) return 'stale'
      if (!Array.isArray(roster)) return 'unknown'
      for (const job of roster) {
        if (!isRecord(job) || typeof job.status !== 'string') return 'unknown'
        if (job.status === 'running' || job.status === 'stopping') return 'busy'
      }
    }
    let activity
    try {
      activity = await ctx.waterfall('workspace/session-activity', { sessionId: sid }, () => Promise.resolve([]))
    } catch {
      return 'unknown'
    }
    if (disposed || state.epoch !== epoch) return 'stale'
    if (!Array.isArray(activity)) return 'unknown'
    for (const entry of activity) {
      if (!isRecord(entry) || typeof entry.kind !== 'string') return 'unknown'
      if (entry.kind === 'schedule') return 'busy'
    }
    const goals = readService('goals')
    if (goals === undefined) {
      if (state.goalSeen || state.goalsServiceSeen) return 'unknown'
    } else {
      if (typeof goals.get !== 'function') return 'unknown'
      state.goalsServiceSeen = true
      let goal
      try {
        goal = await goals.get(agent)
      } catch {
        return 'unknown'
      }
      if (disposed || state.epoch !== epoch) return 'stale'
      if (goal !== undefined && goal !== null) {
        if (!isRecord(goal) || typeof goal.phase !== 'string' || typeof goal.activation !== 'string') return 'unknown'
        if (goal.phase === 'active' && goal.activation === 'armed') return 'goal-armed'
      }
    }
    const subagents = readService('subagents')
    if (subagents === undefined) {
      if (state.subagentSeen || state.subagentsServiceSeen) return 'unknown'
    } else {
      if (typeof subagents.waitForTreeWork !== 'function') return 'unknown'
      state.subagentsServiceSeen = true
      let joined
      try {
        joined = await subagents.waitForTreeWork(agent)
      } catch {
        return 'unknown'
      }
      if (disposed || state.epoch !== epoch) return 'stale'
      if (typeof joined !== 'boolean') return 'unknown'
      if (joined === true) {
        // Active tree work joined: current state is not decidable yet; defer.
        rescheduleForPurpose(state, epoch, turn, purpose)
        return 'deferred'
      }
    }
    if (disposed || state.epoch !== epoch) return 'stale'
    if (purpose === 'blocked') {
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:blocked`
      emitNotification(state, {
        kind: 'task-interrupted',
        dedupeKey,
        dispatchKey: dedupeKey,
        category: 'blocked',
      })
    } else {
      emitNotification(state, {
        kind: 'task-completed',
        dedupeKey: `task-completed:${sid}:turn:${turn}`,
        dispatchKey: `task-completed:${sid}`,
      })
    }
    return 'notified'
  }

  function handleTurnEnd(state, data) {
    const turn = typeof data.turn === 'number' ? data.turn : state.lastTurn
    state.lastTurn = turn
    const reason = isRecord(data.reason) ? data.reason : {}
    const kind = typeof reason.kind === 'string' ? reason.kind : ''
    state.lastTurnEnd = { turn, kind }
    const sid = state.sid
    if (kind === 'completed') return
    if (kind === 'error') {
      clearCompletion(state)
      state.retryWindow = null
      state.errorTurn = turn
      const { category } = classifyLlmFailure(reason.error)
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:error`
      emitNotification(state, { kind: 'task-interrupted', dedupeKey, dispatchKey: dedupeKey, category })
      return
    }
    if (kind === 'max-tokens') {
      clearCompletion(state)
      const dedupeKey = `task-interrupted:${sid}:turn:${turn}:max-tokens`
      emitNotification(state, { kind: 'task-interrupted', dedupeKey, dispatchKey: dedupeKey, category: 'max-tokens' })
      return
    }
    if (kind === 'blocked') {
      clearCompletion(state)
      scheduleCompletion(state, { purpose: 'blocked', turn, epoch: state.epoch })
      return
    }
    if (kind === 'aborted') {
      const cause = isRecord(reason.reason) ? reason.reason.kind : undefined
      if (cause === 'disposed' || cause === 'parent' || cause === 'hook') {
        clearCompletion(state)
        const dedupeKey = `task-interrupted:${sid}:turn:${turn}:aborted:${cause}`
        emitNotification(state, { kind: 'task-interrupted', dedupeKey, dispatchKey: dedupeKey, category: 'aborted' })
      } else if (cause === 'user' || cause === 'legacy') {
        clearCompletion(state)
        state.retryWindow = null
      }
    }
  }

  function handleJobSettled(state) {
    if (state.lastStatus !== 'idle') return
    if (state.lastTurnEnd?.kind !== 'completed') return
    if (state.pauses.length > 0 || state.activeSubagents.size > 0) return
    scheduleCompletion(state, {
      purpose: 'completed',
      turn: state.lastTurnEnd.turn,
      epoch: state.epoch,
    })
  }

  function handleLlmRetry(state, data) {
    const turn = data.turn
    const step = data.step
    const provider = data.provider
    const mode = data.mode === 'always' ? 'always' : 'normal'
    const retry = typeof data.retry === 'number' ? data.retry : 0
    const maxRetries = typeof data.maxRetries === 'number' ? data.maxRetries : undefined
    const retryId = typeof data.retryId === 'string' && data.retryId !== ''
      ? data.retryId
      : `${turn}:${step}:${retry}`
    const current = now()
    let window = state.retryWindow
    if (window === null || window.turn !== turn || window.step !== step || window.provider !== provider) {
      window = { turn, step, provider, count: 0, firstAt: current, lastAt: current, notified: false }
      state.retryWindow = window
    }
    window.count += 1
    window.lastAt = current
    if (window.notified) return
    const elapsed = current - window.firstAt
    let stuck = false
    if (mode === 'always') {
      stuck = window.count >= RETRY_STUCK_MIN_COUNT
        && (elapsed >= RETRY_STUCK_MIN_ELAPSED_MS || window.count >= RETRY_STUCK_ALWAYS_COUNT)
    } else {
      stuck = window.count >= RETRY_STUCK_MIN_COUNT
        && elapsed >= RETRY_STUCK_MIN_ELAPSED_MS
        && (maxRetries === undefined || retry < maxRetries)
    }
    if (!stuck) return
    window.notified = true
    const dedupeKey = `task-stuck:${state.sid}:retry:${retryId}`
    emitNotification(state, { kind: 'task-stuck', dedupeKey, dispatchKey: dedupeKey, category: 'retry' })
  }

  function latestPause(state) {
    return state.pauses.length === 0 ? undefined : state.pauses[state.pauses.length - 1]
  }

  function upgradePause(state, pauseEntry) {
    if (pauseEntry.timer !== null) {
      clearTimeoutFn(pauseEntry.timer)
      pauseEntry.timer = null
    }
    pauseEntry.upgraded = true
    try {
      sender?.cancelPending?.(pauseEntry.dispatchKey)
    } catch {
      // Cancellation is best-effort.
    }
  }

  function cancelDecisionEntry(state, key, entry) {
    if (entry.timer !== null) {
      clearTimeoutFn(entry.timer)
      entry.timer = null
    }
    entry.cancelled = true
    state.pendingDecisions.delete(key)
    try {
      sender?.cancelPending?.(entry.dispatchKey)
    } catch {
      // Cancellation is best-effort.
    }
  }

  function scheduleDecision(state, dedupeKey, entry, decision) {
    const previous = state.pendingDecisions.get(dedupeKey)
    if (previous !== undefined) {
      if (previous.timer !== null) clearTimeoutFn(previous.timer)
      previous.cancelled = true
    }
    state.pendingDecisions.set(dedupeKey, entry)
    entry.timer = setTimeoutFn(() => {
      entry.timer = null
      if (entry.cancelled || disposed) return
      state.pendingDecisions.delete(dedupeKey)
      emitNotification(state, {
        kind: 'decision-required',
        dedupeKey,
        dispatchKey: entry.dispatchKey,
        decision,
      })
    }, DECISION_GRACE_MS)
  }

  function watchSignal(signal, onAbort) {
    if (signal === null || signal === undefined || typeof signal !== 'object') return
    if (signal.aborted === true) {
      onAbort()
      return
    }
    if (typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', onAbort, { once: true })
      } catch {
        // Abort wiring is best-effort.
      }
    }
  }

  function handleApprovalRequest(req) {
    if (!isRecord(req)) return
    const agent = req.agent
    if (!isTopLevelSession(agent?.session)) return
    const sid = agentIdOf(agent)
    if (sid === '') return
    const state = ensureState(sid)
    state.session = agent.session
    const callId = typeof req.callId === 'string' && req.callId !== '' ? req.callId : undefined
    const pauseEntry = latestPause(state)
    const pauseId = pauseEntry?.pauseId
    const idPart = callId ?? pauseId ?? 'approval'
    const dedupeKey = `decision:${sid}:approval:${idPart}`
    let dispatchKey = dedupeKey
    if (pauseEntry !== undefined) {
      dispatchKey = pauseEntry.dispatchKey
      upgradePause(state, pauseEntry)
    }
    const entry = { timer: null, dispatchKey, pauseId, callId, kind: 'approval', cancelled: false }
    scheduleDecision(state, dedupeKey, entry, {
      type: 'approval',
      toolName: typeof req.toolName === 'string' ? req.toolName : '',
    })
    watchSignal(req.signal, () => { cancelDecisionEntry(state, dedupeKey, entry) })
  }

  function handleUserQuestionsRequest(req) {
    if (!isRecord(req)) return
    const questions = Array.isArray(req.questions) ? req.questions : []
    const first = isRecord(questions[0]) ? questions[0] : {}
    const intent = isRecord(first.intent) ? first.intent : undefined
    const type = intent?.kind === 'plan-review'
      ? 'plan-review'
      : intent?.kind === 'approval' ? 'approval' : 'question'
    const agent = req.agent
    let sid = 'global'
    let state
    if (agent !== undefined && agent !== null) {
      if (!isTopLevelSession(agent?.session)) return
      sid = agentIdOf(agent)
      if (sid === '') return
      state = ensureState(sid)
      state.session = agent.session
    } else {
      state = ensureState('global')
    }
    const waitCallId = isRecord(req.wait) && typeof req.wait.callId === 'string' && req.wait.callId !== ''
      ? req.wait.callId
      : undefined
    const intentCallId = typeof intent?.callId === 'string' && intent.callId !== '' ? intent.callId : undefined
    const timeoutId = isRecord(req.timeout) && typeof req.timeout.id === 'string' && req.timeout.id !== ''
      ? req.timeout.id
      : undefined
    const pauseEntry = agent !== undefined && agent !== null ? latestPause(state) : undefined
    const pauseId = pauseEntry?.pauseId
    const idPart = waitCallId ?? intentCallId ?? timeoutId ?? pauseId ?? 'question'
    const dedupeKey = `decision:${sid}:question:${idPart}`
    let dispatchKey = dedupeKey
    if (pauseEntry !== undefined) {
      dispatchKey = pauseEntry.dispatchKey
      upgradePause(state, pauseEntry)
    }
    const entry = {
      timer: null,
      dispatchKey,
      pauseId,
      callId: waitCallId ?? intentCallId ?? timeoutId,
      kind: 'question',
      cancelled: false,
    }
    scheduleDecision(state, dedupeKey, entry, {
      type,
      header: typeof first.header === 'string' ? first.header : '',
      question: typeof first.question === 'string' ? first.question : '',
    })
    watchSignal(req.signal, () => { cancelDecisionEntry(state, dedupeKey, entry) })
  }

  function handleApprovalDecided(state, data) {
    const approvalId = typeof data.id === 'string' ? data.id : ''
    if (approvalId === '') return
    const callId = state.approvalCallIds.get(approvalId)
    state.approvalCallIds.delete(approvalId)
    for (const [key, entry] of [...state.pendingDecisions]) {
      if (entry.kind !== 'approval') continue
      if (callId !== undefined && entry.callId === callId) cancelDecisionEntry(state, key, entry)
    }
  }

  // ---- event handlers (never throw into DSH dispatch) ----

  function onAgentStatus(payload) {
    try {
      const { agent, status } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      if (sid === '') return
      const state = ensureState(sid)
      state.session = agent.session
      state.lastStatus = status
      if (status === 'running') {
        markRunning(state)
        return
      }
      if (status === 'idle'
        && state.seenRunning === true
        && state.lastTurnEnd?.kind === 'completed'
        && state.pauses.length === 0
        && state.activeSubagents.size === 0) {
        scheduleCompletion(state, {
          purpose: 'completed',
          turn: state.lastTurnEnd.turn,
          epoch: state.epoch,
        })
      }
    } catch (error) {
      logger?.warn?.('easydsh: 处理 agent/status 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onAgentError(payload) {
    try {
      const { agent, turn, error } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      if (sid === '') return
      const state = ensureState(sid)
      state.session = agent.session
      const errTurn = Number.isInteger(turn) ? turn : state.lastTurn
      queueMicrotask(() => {
        try {
          if (disposed) return
          if (state.errorTurn === errTurn) return
          state.errorTurn = errTurn
          const { category } = classifyLlmFailure(error)
          const dedupeKey = `task-interrupted:${sid}:turn:${errTurn}:error`
          emitNotification(state, { kind: 'task-interrupted', dedupeKey, dispatchKey: dedupeKey, category })
        } catch (microError) {
          logger?.warn?.('easydsh: 处理 agent/error 失败', { code: microError?.code ?? 'unknown' })
        }
      })
    } catch (error) {
      logger?.warn?.('easydsh: 处理 agent/error 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onAgentPaused(payload) {
    try {
      const { agent, id } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      if (sid === '') return
      const state = ensureState(sid)
      state.session = agent.session
      const pauseId = typeof id === 'string' ? id : String(id ?? '')
      const dispatchKey = `decision:${sid}:pause:${pauseId}`
      const entry = { pauseId, dispatchKey, timer: null, upgraded: false, resumed: false }
      state.pauses.push(entry)
      entry.timer = setTimeoutFn(() => {
        entry.timer = null
        if (disposed || entry.resumed || entry.upgraded) return
        emitNotification(state, {
          kind: 'decision-required',
          dedupeKey: `decision:${sid}:pause:${pauseId}`,
          dispatchKey,
          decision: { type: 'pause' },
        })
      }, DECISION_GRACE_MS)
    } catch (error) {
      logger?.warn?.('easydsh: 处理 agent/paused 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onAgentResumed(payload) {
    try {
      const { agent, id } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      const state = sessions.get(sid)
      if (state === undefined) return
      const pauseId = typeof id === 'string' ? id : String(id ?? '')
      const index = state.pauses.findIndex((entry) => entry.pauseId === pauseId)
      let dispatchKey = `decision:${sid}:pause:${pauseId}`
      if (index >= 0) {
        const [entry] = state.pauses.splice(index, 1)
        entry.resumed = true
        if (entry.timer !== null) {
          clearTimeoutFn(entry.timer)
          entry.timer = null
        }
        dispatchKey = entry.dispatchKey
      }
      for (const [key, entry] of [...state.pendingDecisions]) {
        if (entry.pauseId === pauseId) cancelDecisionEntry(state, key, entry)
      }
      try {
        sender?.cancelPending?.(dispatchKey)
      } catch {
        // Cancellation is best-effort.
      }
    } catch (error) {
      logger?.warn?.('easydsh: 处理 agent/resumed 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onAgentDisposed(payload) {
    try {
      const { agent } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      const state = sessions.get(sid)
      if (state === undefined) return
      clearCompletion(state)
      for (const entry of state.pauses) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer)
      }
      for (const entry of state.pendingDecisions.values()) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer)
      }
      state.pauses = []
      state.pendingDecisions.clear()
      state.retryWindow = null
      try {
        sender?.cancelPending?.(`task-completed:${sid}`)
      } catch {
        // Cancellation is best-effort.
      }
      sessions.delete(sid)
      for (const [child, root] of [...subagentRoots]) {
        if (root === sid) subagentRoots.delete(child)
      }
    } catch (error) {
      logger?.warn?.('easydsh: 处理 agent/disposed 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onSessionEvent(session, event) {
    try {
      if (!isTopLevelSession(session) || !isRecord(event) || typeof event.type !== 'string') return
      const sid = session?.id
      if (typeof sid !== 'string' || sid === '') return
      const state = ensureState(sid)
      state.session = session
      const data = isRecord(event.data) ? event.data : {}
      switch (event.type) {
        case 'turn/start':
          markRunning(state)
          state.retryWindow = null
          state.goalCompleted = false
          if (typeof data.turn === 'number') state.lastTurn = data.turn
          return
        case 'step/start':
          markRunning(state)
          return
        case 'turn/end':
          handleTurnEnd(state, data)
          return
        case 'job/settled':
          handleJobSettled(state)
          return
        case 'llm/retry':
          handleLlmRetry(state, data)
          return
        case 'approval/asked':
          if (typeof data.id === 'string' && typeof data.callId === 'string') {
            state.approvalCallIds.set(data.id, data.callId)
          }
          return
        case 'approval/decided':
          handleApprovalDecided(state, data)
          return
        case 'goal/change':
          state.goalSeen = true
          if (data.operation === 'complete') state.goalCompleted = true
          return
        default:
          return
      }
    } catch (error) {
      logger?.warn?.('easydsh: 处理 session/event 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onApprovalRequest(req, next) {
    try {
      handleApprovalRequest(req)
    } catch (error) {
      logger?.warn?.('easydsh: 处理审批请求推送失败', { code: error?.code ?? 'unknown' })
    }
    return next()
  }

  function onUserQuestionsRequest(req, next) {
    try {
      handleUserQuestionsRequest(req)
    } catch (error) {
      logger?.warn?.('easydsh: 处理提问请求推送失败', { code: error?.code ?? 'unknown' })
    }
    return next()
  }

  function onGoalChanged(payload) {
    try {
      const { agent, change } = isRecord(payload) ? payload : {}
      if (!isTopLevelSession(agent?.session)) return
      const sid = agentIdOf(agent)
      if (sid === '') return
      const state = ensureState(sid)
      state.session = agent.session
      state.goalSeen = true
      if (!isRecord(change)) return
      const operation = change.operation
      const goal = isRecord(change.goal) ? change.goal : undefined
      if (operation === 'complete') {
        state.goalCompleted = true
        return
      }
      if (operation === 'clear' || goal === undefined) return
      if (operation === 'block') {
        const reasonCode = typeof goal.blockedReason?.code === 'string' ? goal.blockedReason.code : ''
        const dedupeKey = `goal-blocked:${sid}:${goal.id}:${goal.revision}`
        emitNotification(state, {
          kind: 'task-stuck',
          dedupeKey,
          dispatchKey: dedupeKey,
          category: 'goal-blocked',
          reasonCode,
        })
        return
      }
      if (operation === 'pause') {
        let initiator
        try {
          initiator = readService('agents')?.currentInitiator?.()
        } catch {
          initiator = undefined
        }
        if (initiator !== agent) return
        const dedupeKey = `goal-paused:${sid}:${goal.id}:${goal.revision}`
        emitNotification(state, {
          kind: 'decision-required',
          dedupeKey,
          dispatchKey: dedupeKey,
          decision: { type: 'goal-paused' },
        })
      }
    } catch (error) {
      logger?.warn?.('easydsh: 处理 goal/changed 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onSubagentStart(info) {
    try {
      if (!isRecord(info)) return
      const parent = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
      const runId = typeof info.runId === 'string' ? info.runId : ''
      const childId = typeof info.id === 'string' ? info.id : ''
      if (parent === '' || runId === '') return
      const root = subagentRoots.get(parent) ?? parent
      if (childId !== '') subagentRoots.set(childId, root)
      let state = sessions.get(root)
      if (state === undefined && root === parent) state = ensureState(root)
      if (state === undefined) return
      state.subagentSeen = true
      state.activeSubagents.add(runId)
      clearCompletion(state)
    } catch (error) {
      logger?.warn?.('easydsh: 处理 subagent/start 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function onSubagentEnd(info) {
    try {
      if (!isRecord(info)) return
      const parent = typeof info.parentSessionId === 'string' ? info.parentSessionId : ''
      const runId = typeof info.runId === 'string' ? info.runId : ''
      const childId = typeof info.id === 'string' ? info.id : ''
      const root = subagentRoots.get(parent) ?? parent
      const state = sessions.get(root)
      if (state !== undefined) {
        state.subagentSeen = true
        if (runId !== '') state.activeSubagents.delete(runId)
      }
      if (childId !== '') subagentRoots.delete(childId)
    } catch (error) {
      logger?.warn?.('easydsh: 处理 subagent/end 失败', { code: error?.code ?? 'unknown' })
    }
  }

  function register(name, handler, options) {
    if (typeof ctx?.on !== 'function') return
    try {
      const dispose = options === undefined ? ctx.on(name, handler) : ctx.on(name, handler, options)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      logger?.warn?.('easydsh: 订阅推送事件失败', { event: name, code: error?.code ?? 'unknown' })
    }
  }

  register('agent/status', onAgentStatus)
  register('agent/error', onAgentError)
  register('agent/paused', onAgentPaused)
  register('agent/resumed', onAgentResumed)
  register('agent/disposed', onAgentDisposed)
  register('session/event', onSessionEvent)
  register('approval/request', onApprovalRequest, { prepend: true })
  register('user-questions/request', onUserQuestionsRequest, { prepend: true })
  register('goal/changed', onGoalChanged)
  register('subagent/start', onSubagentStart)
  register('subagent/end', onSubagentEnd)

  function canConfirmCompletion() {
    try {
      const agents = readService('agents')
      const jobs = readService('jobs')
      return typeof agents?.get === 'function'
        && typeof jobs?.list === 'function'
        && typeof ctx?.waterfall === 'function'
    } catch {
      return false
    }
  }

  function dispose() {
    disposed = true
    for (const disposeListener of disposers.splice(0)) {
      try {
        disposeListener()
      } catch {
        // Disposal is best-effort.
      }
    }
    for (const state of sessions.values()) {
      clearCompletion(state)
      for (const entry of state.pauses) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer)
      }
      for (const entry of state.pendingDecisions.values()) {
        if (entry.timer !== null) clearTimeoutFn(entry.timer)
      }
    }
    sessions.clear()
    subagentRoots.clear()
  }

  return { dispose, canConfirmCompletion }
}
