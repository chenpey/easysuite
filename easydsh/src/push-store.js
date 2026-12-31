/**
 * Web Push single validation boundary and DSH Credentials persistence
 * (`src/push-store.js`).
 *
 * The HTTP write boundary (`src/admin.js` → `parseSubscribePayload` /
 * `parseUnsubscribePayload`) validates and normalizes every external field
 * once: endpoint SSRF allowlist, subscription keys through
 * `push-crypto.validateSubscriptionKeys`, locale, label and user agent. The
 * persistence read boundary (`readRecord` / `readVapid`) validates the stored
 * VAPID scalar and filters stored subscription entries once.
 *
 * Storage reuses DSH Credentials: the VAPID private scalar is a CredentialRef
 * (`EASYDSH_VAPID_PRIVATE_KEY`) and the subscription list is a GrantRecord
 * (`easydsh-admin/push-subscriptions`), inheriting the 0600 atomic write and
 * cross-process file lock. Successful or temporarily failed deliveries never
 * touch the disk; only subscribe, unsubscribe and 404/410 pruning write.
 */
import { createHash } from 'node:crypto'
import {
  PushCryptoError,
  deriveVapidPublicKey,
  generateVapidKeyPair,
  validateSubscriptionKeys,
} from './push-crypto.js'

/** CredentialRef holding the 32-byte P-256 VAPID private scalar (base64url). */
export const VAPID_PRIVATE_KEY_REF = 'EASYDSH_VAPID_PRIVATE_KEY'

/** GrantRecord key holding the subscription list; scope matches `name`. */
export const PUSH_SUBSCRIPTIONS_RECORD_KEY = 'easydsh-admin/push-subscriptions'

/** Maximum number of stored device subscriptions (same id updates in place). */
export const MAX_SUBSCRIPTIONS = 20

/**
 * Outbound push endpoint allowlist. Exact hosts match literally; dotted
 * entries match any subdomain suffix.
 * shortcut: 覆盖主流四大 Web Push 厂商；新增浏览器推送域时在单点常量扩展.
 */
export const ALLOWED_PUSH_HOST_SUFFIXES = Object.freeze([
  'fcm.googleapis.com',
  'android.googleapis.com',
  '.push.apple.com',
  '.push.services.mozilla.com',
  '.notify.windows.com',
])

const MAX_ENDPOINT_LENGTH = 2048
const MAX_LABEL_LENGTH = 64
const MAX_USER_AGENT_LENGTH = 256
const SUBSCRIPTION_ID_RE = /^[0-9a-f]{16}$/u

/** Typed failure carrying the HTTP status and stable error code literal. */
export class PushStoreError extends Error {
  constructor(code, statusCode, message) {
    super(message ?? code)
    this.name = 'PushStoreError'
    this.code = code
    this.statusCode = statusCode
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function isIpHost(hostname) {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return true
  return hostname.includes(':') || hostname.startsWith('[')
}

function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength)
}

function normalizeLocale(value) {
  if (typeof value === 'string' && value.trim().toLowerCase().startsWith('zh')) return 'zh'
  return 'en'
}

/**
 * Whether an endpoint is an allowed HTTPS push service URL (SSRF allowlist).
 * @param endpoint - candidate subscription endpoint.
 * @param options.allowLoopbackEndpointsForTest - test-only loopback allowance.
 * @returns true when the endpoint may be stored and contacted.
 */
export function isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest = false } = {}) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) return false
  let url
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') return false
  const hostname = url.hostname.toLowerCase()
  if (hostname === '') return false
  if (allowLoopbackEndpointsForTest === true
    && (url.protocol === 'http:' || url.protocol === 'https:')
    && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1')) {
    return true
  }
  if (url.protocol !== 'https:') return false
  if (url.port !== '' && url.port !== '443') return false
  if (isIpHost(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.')) return false
  return ALLOWED_PUSH_HOST_SUFFIXES.some((entry) => (
    entry.startsWith('.') ? hostname.endsWith(entry) && hostname.length > entry.length : hostname === entry
  ))
}

/** Stable 16-hex device id derived from the endpoint URL. */
export function deriveSubscriptionId(endpoint) {
  return createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 16)
}

/**
 * Validate and normalize one `POST /easydsh/api/push/subscribe` body.
 * @param payload - parsed JSON body: `{ subscription: { endpoint, keys }, locale?, label? }`.
 * @param options.allowLoopbackEndpointsForTest - test-only loopback allowance.
 * @param options.userAgent - request User-Agent header fallback.
 * @returns normalized subscription fields ready for storage.
 */
export function parseSubscribePayload(payload, { allowLoopbackEndpointsForTest = false, userAgent = '' } = {}) {
  if (!isRecord(payload)) {
    throw new PushStoreError('invalid-subscription', 400, '请求体必须是 JSON 对象')
  }
  const subscription = payload.subscription
  if (!isRecord(subscription)) {
    throw new PushStoreError('invalid-subscription', 400, '缺少 subscription 对象')
  }
  const endpoint = subscription.endpoint
  if (!isAllowedPushEndpoint(endpoint, { allowLoopbackEndpointsForTest })) {
    throw new PushStoreError('invalid-endpoint', 400, '推送订阅地址不在允许的推送服务范围内')
  }
  const keys = subscription.keys
  if (!isRecord(keys) || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
    throw new PushStoreError('invalid-subscription-key', 400, '缺少有效的订阅密钥')
  }
  let normalizedKeys
  try {
    normalizedKeys = validateSubscriptionKeys(keys.p256dh, keys.auth)
  } catch (error) {
    if (error instanceof PushCryptoError) {
      throw new PushStoreError('invalid-subscription-key', 400, '订阅密钥格式无效')
    }
    throw error
  }
  const uaSource = typeof payload.userAgent === 'string' && payload.userAgent !== ''
    ? payload.userAgent
    : (typeof userAgent === 'string' ? userAgent : '')
  return {
    id: deriveSubscriptionId(endpoint),
    endpoint,
    p256dh: normalizedKeys.p256dh,
    auth: normalizedKeys.auth,
    locale: normalizeLocale(payload.locale),
    label: sanitizeText(payload.label, MAX_LABEL_LENGTH),
    userAgent: sanitizeText(uaSource, MAX_USER_AGENT_LENGTH),
  }
}

/**
 * Validate one `POST /easydsh/api/push/unsubscribe` body.
 * @param payload - `{ id }` or `{ endpoint }` or `{ all: true }`.
 * @param options.allowLoopbackEndpointsForTest - test-only loopback allowance.
 * @returns normalized unsubscribe target.
 */
export function parseUnsubscribePayload(payload, { allowLoopbackEndpointsForTest = false } = {}) {
  if (!isRecord(payload)) {
    throw new PushStoreError('invalid-unsubscribe', 400, '请求体必须是 JSON 对象')
  }
  if (payload.all === true) return { all: true }
  if (payload.id !== undefined) {
    if (typeof payload.id !== 'string' || !SUBSCRIPTION_ID_RE.test(payload.id)) {
      throw new PushStoreError('invalid-unsubscribe', 400, 'id 必须是 16 位小写十六进制设备标识')
    }
    return { id: payload.id }
  }
  if (payload.endpoint !== undefined) {
    if (!isAllowedPushEndpoint(payload.endpoint, { allowLoopbackEndpointsForTest })) {
      throw new PushStoreError('invalid-unsubscribe', 400, '推送订阅地址不在允许的推送服务范围内')
    }
    return { endpoint: payload.endpoint }
  }
  throw new PushStoreError('invalid-unsubscribe', 400, '需要提供 id、endpoint 或 all:true')
}

function emptyRecord() {
  return { version: 1, subscriptions: [] }
}

function sanitizeStoredEntry(entry, { allowLoopbackEndpointsForTest }) {
  if (!isRecord(entry)) return undefined
  if (typeof entry.id !== 'string' || !SUBSCRIPTION_ID_RE.test(entry.id)) return undefined
  if (!isAllowedPushEndpoint(entry.endpoint, { allowLoopbackEndpointsForTest })) return undefined
  if (typeof entry.p256dh !== 'string' || typeof entry.auth !== 'string') return undefined
  let keys
  try {
    keys = validateSubscriptionKeys(entry.p256dh, entry.auth)
  } catch {
    return undefined
  }
  return {
    id: entry.id,
    endpoint: entry.endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    locale: normalizeLocale(entry.locale),
    label: sanitizeText(entry.label, MAX_LABEL_LENGTH),
    userAgent: sanitizeText(entry.userAgent, MAX_USER_AGENT_LENGTH),
    createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
    updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
  }
}

/**
 * Create the per-admin push store.
 * @param options.credentials - DSH credentials service (`resolve`, `set`, `readRecord`, `modifyRecord`, `deleteRecord`).
 * @param options.logger - optional logger (messages never include endpoints or keys).
 * @param options.now - clock injection for tests.
 * @param options.allowLoopbackEndpointsForTest - test-only loopback allowance.
 */
export function createPushStore({
  credentials,
  logger,
  now = () => Date.now(),
  allowLoopbackEndpointsForTest = false,
}) {
  const loopbackOptions = { allowLoopbackEndpointsForTest }
  let vapidInFlight = null
  // In-process serial chain for subscription writes. DSH Credentials serializes
  // each modifyRecord/deleteRecord call across processes, but the empty-list
  // cleanup is two calls: keeping "modifyRecord → optional deleteRecord" in one
  // in-process critical section stops a concurrent subscribe from this admin
  // runtime from being erased by the trailing deleteRecord. A different process
  // writing between our empty modifyRecord and deleteRecord remains a residual
  // boundary (DSH exposes no multi-call lock through CredentialProvider).
  let writeChain = Promise.resolve()

  function hasRecordStorage() {
    return credentials !== null && typeof credentials === 'object'
      && typeof credentials.readRecord === 'function'
      && typeof credentials.modifyRecord === 'function'
      && typeof credentials.deleteRecord === 'function'
  }

  function parseRecord(record) {
    if (record === undefined || record === null) return emptyRecord()
    const corrupt = () => {
      logger?.warn?.('easydsh: 推送订阅记录结构损坏，按空集处理并在下次写入时修复')
      return emptyRecord()
    }
    if (!isRecord(record) || record.kind !== 'grant' || !isRecord(record.payload)) return corrupt()
    const payload = record.payload
    if (payload.version !== 1 || !Array.isArray(payload.subscriptions)) return corrupt()
    const subscriptions = []
    for (const entry of payload.subscriptions) {
      const normalized = sanitizeStoredEntry(entry, loopbackOptions)
      if (normalized !== undefined) subscriptions.push(normalized)
    }
    return { version: 1, subscriptions }
  }

  async function readRecord() {
    if (!hasRecordStorage()) throw new PushStoreError('push-storage-unsupported', 501, '当前 DSH Credentials 未提供记录存储接口')
    let record
    try {
      record = await credentials.readRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY)
    } catch (error) {
      throw new PushStoreError('credentials-error', 500, `读取推送订阅记录失败：${errorMessage(error)}`)
    }
    return parseRecord(record)
  }

  function serializeWrite(operation) {
    const run = writeChain.then(operation, operation)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  async function writeSubscriptions(mutate) {
    if (!hasRecordStorage()) throw new PushStoreError('push-storage-unsupported', 501, '当前 DSH Credentials 未提供记录存储接口')
    return serializeWrite(async () => {
      let nextSubscriptions = null
      let deleteAll = false
      try {
        await credentials.modifyRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY, async (current) => {
          const base = parseRecord(current)
          const next = mutate(base.subscriptions)
          nextSubscriptions = next
          if (next.length === 0) {
            deleteAll = true
            return undefined
          }
          return { kind: 'grant', payload: { version: 1, subscriptions: next } }
        })
      } catch (error) {
        if (error instanceof PushStoreError) throw error
        throw new PushStoreError('credentials-error', 500, `写入推送订阅记录失败：${errorMessage(error)}`)
      }
      if (deleteAll) {
        try {
          await credentials.deleteRecord(PUSH_SUBSCRIPTIONS_RECORD_KEY)
        } catch (error) {
          throw new PushStoreError('credentials-error', 500, `清理推送订阅记录失败：${errorMessage(error)}`)
        }
      }
      return nextSubscriptions ?? []
    })
  }

  async function readVapid() {
    let hit
    try {
      hit = await credentials.resolve(VAPID_PRIVATE_KEY_REF)
    } catch (error) {
      throw new PushStoreError('credentials-error', 500, `读取 VAPID 私钥失败：${errorMessage(error)}`)
    }
    const value = typeof hit?.value === 'string' ? hit.value.trim() : ''
    if (value === '') return { status: 'missing' }
    try {
      return { status: 'ready', privateKey: value, publicKey: deriveVapidPublicKey(value) }
    } catch {
      return { status: 'invalid' }
    }
  }

  /** Single-flight lazy VAPID key generation; a corrupt key is never overwritten. */
  function ensureVapid() {
    if (vapidInFlight !== null) return vapidInFlight
    const run = (async () => {
      const current = await readVapid()
      if (current.status === 'ready') return { privateKey: current.privateKey, publicKey: current.publicKey }
      if (current.status === 'invalid') {
        throw new PushStoreError('vapid-invalid', 500, `VAPID 私钥格式损坏，请检查 DSH Credentials 中的 ${VAPID_PRIVATE_KEY_REF}`)
      }
      const pair = generateVapidKeyPair()
      try {
        await credentials.set(VAPID_PRIVATE_KEY_REF, pair.privateKey)
      } catch (error) {
        throw new PushStoreError('credentials-error', 500, `保存 VAPID 私钥失败：${errorMessage(error)}`)
      }
      return { privateKey: pair.privateKey, publicKey: pair.publicKey }
    })()
    vapidInFlight = run
    const settle = () => {
      if (vapidInFlight === run) vapidInFlight = null
    }
    run.then(settle, settle)
    return run
  }

  async function listSubscriptions() {
    return (await readRecord()).subscriptions
  }

  /** Public projection for `GET /push/status`; never exposes endpoint or keys. */
  async function listPublicSubscriptions() {
    const subscriptions = await listSubscriptions()
    return subscriptions.map((entry) => {
      let host = ''
      try {
        host = new URL(entry.endpoint).hostname
      } catch {
        host = ''
      }
      return {
        id: entry.id,
        host,
        label: entry.label,
        locale: entry.locale,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }
    })
  }

  async function subscribe(normalized) {
    let created = false
    let subscriptionCount = 0
    await writeSubscriptions((subscriptions) => {
      const index = subscriptions.findIndex((entry) => entry.id === normalized.id)
      const timestamp = now()
      if (index >= 0) {
        const previous = subscriptions[index]
        const updated = {
          ...previous,
          ...normalized,
          createdAt: previous.createdAt || timestamp,
          updatedAt: timestamp,
        }
        const next = [...subscriptions]
        next[index] = updated
        created = false
        subscriptionCount = next.length
        return next
      }
      if (subscriptions.length >= MAX_SUBSCRIPTIONS) {
        throw new PushStoreError('subscription-limit-reached', 409, `最多保存 ${MAX_SUBSCRIPTIONS} 个推送订阅`)
      }
      const next = [...subscriptions, { ...normalized, createdAt: timestamp, updatedAt: timestamp }]
      created = true
      subscriptionCount = next.length
      return next
    })
    return { id: normalized.id, created, subscriptionCount }
  }

  async function unsubscribe(target) {
    let removed = 0
    let subscriptionCount = 0
    await writeSubscriptions((subscriptions) => {
      let next
      if (target.all === true) {
        next = []
      } else if (target.id !== undefined) {
        next = subscriptions.filter((entry) => entry.id !== target.id)
      } else {
        next = subscriptions.filter((entry) => entry.endpoint !== target.endpoint)
      }
      removed = subscriptions.length - next.length
      subscriptionCount = next.length
      return next
    })
    return { removed, subscriptionCount }
  }

  async function pruneSubscriptions(ids) {
    const idSet = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [])
    let removed = 0
    let subscriptionCount = 0
    if (idSet.size === 0) return { removed: 0, subscriptionCount: (await listSubscriptions()).length }
    await writeSubscriptions((subscriptions) => {
      const next = subscriptions.filter((entry) => !idSet.has(entry.id))
      removed = subscriptions.length - next.length
      subscriptionCount = next.length
      return next
    })
    return { removed, subscriptionCount }
  }

  return {
    hasRecordStorage,
    readVapid,
    ensureVapid,
    readRecord,
    listSubscriptions,
    listPublicSubscriptions,
    subscribe,
    unsubscribe,
    pruneSubscriptions,
  }
}
