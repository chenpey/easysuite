/**
 * Bounded outbound Web Push delivery queue (`src/push-sender.js`).
 *
 * Uses `globalThis.fetch` with `redirect: 'error'` and one bounded concurrent
 * queue. Each delivery encrypts the payload per subscription (RFC 8291),
 * signs a cached VAPID token (RFC 8292) and applies the response contract:
 * 201 success; 404/410 permanent removal via the store; 413 no retry; 401/403
 * one token-cache clear then stop; 429 honours `Retry-After`; 5xx/network/timeout
 * retries with exponential backoff up to `MAX_DELIVERY_ATTEMPTS`. Pending
 * notifications can be revoked by `dispatchKey` (completion or decision
 * cancelled by new activity). Failures never escape into the DSH event loop
 * and diagnostics/logs never contain endpoint URLs, keys or JWTs.
 */
import {
  PushCryptoError,
  VapidTokenCache,
  encryptWebPushPayload,
} from './push-crypto.js'
import { PushStoreError, isAllowedPushEndpoint } from './push-store.js'
import { renderNotification } from './push-policy.js'

/** Per-request network timeout. */
export const REQUEST_TIMEOUT_MS = 10_000

/** Maximum simultaneous outbound deliveries. */
export const MAX_CONCURRENT_DELIVERIES = 4

/** Maximum queued (waiting) deliveries before evicting the oldest non-decision entry. */
export const MAX_QUEUE_SIZE = 64

/** Maximum attempts per delivery (initial + retries). */
export const MAX_DELIVERY_ATTEMPTS = 3

/** Minimum interval between two `POST /push/test` requests. */
export const TEST_PUSH_COOLDOWN_MS = 5_000

/** A pending dispatch expires after five minutes even if a retry timer is stuck. */
const DISPATCH_EXPIRE_MS = 300_000
const RETRY_DELAYS_MS = [2_000, 4_000]
const JITTER_RATIO = 0.1
const RETRY_AFTER_MIN_MS = 1_000
const RETRY_AFTER_MAX_MS = 30_000
const CONTENT_ENCODING = 'aes128gcm'

/** Typed failure for HTTP-boundary mapping (`429 rate-limited`). */
export class PushSenderError extends Error {
  constructor(code, statusCode, message) {
    super(message ?? code)
    this.name = 'PushSenderError'
    this.code = code
    this.statusCode = statusCode
  }
}

function hostOf(endpoint) {
  try {
    return new URL(endpoint).hostname
  } catch {
    return 'unknown'
  }
}

function parseRetryAfter(res, nowMs) {
  let raw
  try {
    raw = typeof res?.headers?.get === 'function' ? res.headers.get('retry-after') : undefined
  } catch {
    raw = undefined
  }
  if (typeof raw !== 'string' || raw.trim() === '') return RETRY_AFTER_MIN_MS
  const trimmed = raw.trim()
  let delayMs
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    delayMs = Number(trimmed) * 1000
  } else {
    const date = Date.parse(trimmed)
    if (!Number.isFinite(date)) return RETRY_AFTER_MIN_MS
    delayMs = date - nowMs
  }
  if (!Number.isFinite(delayMs)) return RETRY_AFTER_MIN_MS
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, delayMs))
}

/**
 * Create the per-admin push sender.
 * @param options.store - push store providing `ensureVapid`, `listSubscriptions`, `pruneSubscriptions`.
 * @param options.getSubject - returns `https://<publicHostname>` or null when remote access is inactive.
 * @param options.fetchImpl - fetch implementation (defaults to globalThis.fetch).
 * @param options.allowLoopbackEndpointsForTest - test-only loopback allowance.
 */
export function createPushSender({
  store,
  getSubject,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  random = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_DELIVERIES,
  maxQueue = MAX_QUEUE_SIZE,
  maxAttempts = MAX_DELIVERY_ATTEMPTS,
  testCooldownMs = TEST_PUSH_COOLDOWN_MS,
  retryDelaysMs = RETRY_DELAYS_MS,
  jitterRatio = JITTER_RATIO,
  allowLoopbackEndpointsForTest = false,
  logger,
}) {
  const tokenCache = new VapidTokenCache({ now })
  const diagnostics = { lastAttemptAt: null, lastSuccessAt: null, lastErrorCode: null, lastErrorAt: null }
  const queue = []
  const waiting = new Set()
  let inFlight = 0
  let lastTestAt = null
  let disposed = false
  let taskSeq = 0

  function logFailure(task, status, code) {
    logger?.warn?.('easydsh: 推送投递失败', {
      id: task.subscription.id,
      host: hostOf(task.subscription.endpoint),
      status,
      code,
    })
  }

  function recordError(code, task, status) {
    diagnostics.lastErrorCode = code
    diagnostics.lastErrorAt = now()
    if (task !== undefined) logFailure(task, status, code)
  }

  function finish(task, outcome) {
    if (task.settled) return
    task.settled = true
    task.outcome = outcome
    if (typeof task.resolve === 'function') task.resolve(outcome)
  }

  function pendingCount() {
    return queue.length + waiting.size
  }

  function evictOldestIfNeeded() {
    if (pendingCount() < maxQueue) return
    let index = queue.findIndex((task) => task.kind !== 'decision-required' && !task.cancelled)
    if (index === -1) {
      for (const task of waiting) {
        if (task.kind !== 'decision-required') {
          clearTimeoutFn(task.timer)
          task.timer = null
          waiting.delete(task)
          task.cancelled = true
          finish(task, 'cancelled')
          return
        }
      }
      index = 0
    }
    const [evicted] = queue.splice(index, 1)
    if (evicted !== undefined) {
      evicted.cancelled = true
      finish(evicted, 'cancelled')
    }
  }

  function pump() {
    if (disposed) return
    while (inFlight < maxConcurrent && queue.length > 0) {
      const task = queue.shift()
      if (task.cancelled || task.settled) continue
      inFlight += 1
      void runTask(task)
        .catch((error) => {
          logger?.warn?.('easydsh: 推送投递内部错误', { id: task.subscription.id, code: error?.code ?? 'unknown' })
          recordError('push-delivery-failed', task, 0)
          finish(task, 'failed')
        })
        .finally(() => {
          inFlight -= 1
          pump()
        })
    }
  }

  function enqueueTask(task) {
    if (disposed) {
      finish(task, 'cancelled')
      return
    }
    evictOldestIfNeeded()
    queue.push(task)
    pump()
  }

  function scheduleRetry(task, delayMs) {
    if (task.cancelled || task.settled) {
      finish(task, 'cancelled')
      return
    }
    task.waiting = true
    waiting.add(task)
    const delay = Math.max(0, Math.min(DISPATCH_EXPIRE_MS, delayMs))
    task.timer = setTimeoutFn(() => {
      task.timer = null
      waiting.delete(task)
      task.waiting = false
      if (task.cancelled || task.settled) {
        finish(task, 'cancelled')
        return
      }
      queue.push(task)
      pump()
    }, delay)
  }

  function retryDelayFor(attempt) {
    const base = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? retryDelaysMs.at(-1) ?? 2_000
    const jitter = 1 + (random() * jitterRatio)
    return Math.round(base * jitter)
  }

  function makeTask({ subscription, payload, kind, ttl, urgency, topic, dispatchKey, track }) {
    taskSeq += 1
    const task = {
      seq: taskSeq,
      subscription,
      payload,
      kind,
      ttl,
      urgency,
      topic,
      dispatchKey,
      attempts: 0,
      authRetried: false,
      cancelled: false,
      settled: false,
      waiting: false,
      timer: null,
      outcome: null,
    }
    if (track === true) {
      task.done = new Promise((resolve) => { task.resolve = resolve })
    }
    return task
  }

  async function handleResponse(task, res, origin) {
    const status = typeof res?.status === 'number' ? res.status : 0
    if (status >= 200 && status < 300) {
      diagnostics.lastSuccessAt = now()
      finish(task, 'delivered')
      return
    }
    if (status === 404 || status === 410) {
      recordError('subscription-gone', task, status)
      try {
        await store.pruneSubscriptions([task.subscription.id])
      } catch (error) {
        logger?.warn?.('easydsh: 清理失效推送订阅失败', { id: task.subscription.id, code: error?.code ?? 'unknown' })
      }
      finish(task, 'pruned')
      return
    }
    if (status === 413) {
      recordError('payload-too-large', task, status)
      finish(task, 'failed')
      return
    }
    if (status === 401 || status === 403) {
      if (!task.authRetried && task.attempts < maxAttempts) {
        task.authRetried = true
        tokenCache.clear(origin)
        queue.unshift(task)
        return
      }
      recordError('vapid-auth-rejected', task, status)
      finish(task, 'failed')
      return
    }
    if (status === 429) {
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, parseRetryAfter(res, now()))
        return
      }
      recordError('push-rate-limited', task, status)
      finish(task, 'failed')
      return
    }
    if (status >= 500 || status === 0) {
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, retryDelayFor(task.attempts))
        return
      }
      recordError('push-delivery-failed', task, status)
      finish(task, 'failed')
      return
    }
    recordError('push-delivery-failed', task, status)
    finish(task, 'failed')
  }

  async function runTask(task) {
    if (task.cancelled || task.settled) {
      finish(task, 'cancelled')
      return
    }
    const endpoint = task.subscription.endpoint
    if (!isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest })) {
      recordError('invalid-endpoint', task, 0)
      finish(task, 'failed')
      return
    }
    task.attempts += 1
    diagnostics.lastAttemptAt = now()
    let vapid
    try {
      vapid = await store.ensureVapid()
    } catch (error) {
      const code = error instanceof PushStoreError ? error.code : 'vapid-unavailable'
      recordError(code, task, 0)
      finish(task, 'failed')
      return
    }
    const subject = typeof getSubject === 'function' ? getSubject() : null
    if (typeof subject !== 'string' || subject === '') {
      recordError('vapid-unavailable', task, 0)
      finish(task, 'failed')
      return
    }
    const controller = new AbortController()
    const timer = setTimeoutFn(() => {
      try {
        controller.abort()
      } catch {
        // Abort is best-effort.
      }
    }, requestTimeoutMs)
    let res
    try {
      const body = encryptWebPushPayload({
        plaintext: JSON.stringify(task.payload),
        uaPublic: Buffer.from(task.subscription.p256dh, 'base64url'),
        authSecret: Buffer.from(task.subscription.auth, 'base64url'),
      })
      const origin = new URL(endpoint).origin
      const authorization = tokenCache.get({
        privateKey: vapid.privateKey,
        publicKey: vapid.publicKey,
        subject,
        origin,
      })
      const headers = {
        'content-type': 'application/octet-stream',
        'content-encoding': CONTENT_ENCODING,
        'content-length': String(body.length),
        ttl: String(task.ttl),
        urgency: task.urgency,
        ...(task.topic === undefined ? {} : { topic: task.topic }),
        authorization,
      }
      res = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body,
        signal: controller.signal,
      })
    } catch (error) {
      if (task.cancelled) {
        finish(task, 'cancelled')
        return
      }
      if (error instanceof PushCryptoError) {
        recordError(error.code, task, 0)
        finish(task, 'failed')
        return
      }
      if (error instanceof PushSenderError || error instanceof PushStoreError) {
        recordError(error.code, task, 0)
        finish(task, 'failed')
        return
      }
      if (task.attempts < maxAttempts) {
        scheduleRetry(task, retryDelayFor(task.attempts))
        return
      }
      recordError('push-delivery-failed', task, 0)
      finish(task, 'failed')
      return
    } finally {
      clearTimeoutFn(timer)
    }
    if (task.cancelled) {
      finish(task, 'cancelled')
      return
    }
    await handleResponse(task, res, new URL(endpoint).origin)
  }

  /**
   * Enqueue one notification for every stored (or supplied) subscription.
   * Never throws: delivery failures stay in diagnostics.
   */
  async function notify({ model, dispatchKey, subscriptions }) {
    if (disposed) return 0
    let targets = subscriptions
    if (!Array.isArray(targets)) {
      try {
        targets = await store.listSubscriptions()
      } catch (error) {
        logger?.warn?.('easydsh: 读取推送订阅失败', { code: error?.code ?? 'unknown' })
        return 0
      }
    }
    let queued = 0
    for (const subscription of targets) {
      let rendered
      try {
        rendered = renderNotification({ ...model, locale: subscription.locale })
      } catch (error) {
        logger?.warn?.('easydsh: 生成推送通知失败', { code: error?.code ?? 'unknown' })
        continue
      }
      const task = makeTask({
        subscription,
        payload: rendered.payload,
        kind: model.kind,
        ttl: rendered.ttl,
        urgency: rendered.urgency,
        topic: rendered.topic,
        dispatchKey: dispatchKey ?? model.dedupeKey,
        track: false,
      })
      enqueueTask(task)
      queued += 1
    }
    return queued
  }

  /** Revoke queued or waiting deliveries matching one dispatch key. */
  function cancelPending(dispatchKey) {
    if (typeof dispatchKey !== 'string' || dispatchKey === '') return 0
    let cancelled = 0
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].dispatchKey !== dispatchKey) continue
      const [task] = queue.splice(i, 1)
      task.cancelled = true
      finish(task, 'cancelled')
      cancelled += 1
    }
    for (const task of [...waiting]) {
      if (task.dispatchKey !== dispatchKey) continue
      clearTimeoutFn(task.timer)
      task.timer = null
      waiting.delete(task)
      task.cancelled = true
      finish(task, 'cancelled')
      cancelled += 1
    }
    return cancelled
  }

  /**
   * Send one test notification to the supplied subscriptions and wait for the
   * outcome. Enforces `TEST_PUSH_COOLDOWN_MS`.
   */
  async function test({ subscriptions }) {
    const current = now()
    const subject = typeof getSubject === 'function' ? getSubject() : null
    if (typeof subject !== 'string' || subject === '') {
      throw new PushSenderError('vapid-unavailable', 503, '远程访问当前未启用，无法发送测试通知')
    }
    if (lastTestAt !== null && current - lastTestAt < testCooldownMs) {
      throw new PushSenderError('rate-limited', 429, '测试推送过于频繁，请稍后再试')
    }
    lastTestAt = current
    const targets = Array.isArray(subscriptions) ? subscriptions : []
    const tasks = targets.map((subscription) => {
      const rendered = renderNotification({ kind: 'test', locale: subscription.locale, sessionId: 'test', now: current })
      return makeTask({
        subscription,
        payload: rendered.payload,
        kind: 'test',
        ttl: rendered.ttl,
        urgency: rendered.urgency,
        topic: rendered.topic,
        dispatchKey: `test:${subscription.id}`,
        track: true,
      })
    })
    for (const task of tasks) enqueueTask(task)
    const outcomes = await Promise.all(tasks.map((task) => task.done))
    const count = (outcome) => outcomes.filter((value) => value === outcome).length
    return {
      attempted: tasks.length,
      delivered: count('delivered'),
      pruned: count('pruned'),
      failed: count('failed') + count('cancelled'),
      lastErrorCode: diagnostics.lastErrorCode,
    }
  }

  function getDiagnostics() {
    return { ...diagnostics }
  }

  function dispose() {
    disposed = true
    for (const task of queue.splice(0)) {
      task.cancelled = true
      finish(task, 'cancelled')
    }
    for (const task of [...waiting]) {
      clearTimeoutFn(task.timer)
      task.timer = null
      waiting.delete(task)
      task.cancelled = true
      finish(task, 'cancelled')
    }
  }

  return { notify, cancelPending, test, getDiagnostics, dispose }
}
