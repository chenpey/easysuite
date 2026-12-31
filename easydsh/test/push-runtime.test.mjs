import test from 'node:test'
import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import {
  MAX_DELIVERY_ATTEMPTS,
  MAX_CONCURRENT_DELIVERIES,
  MAX_QUEUE_SIZE,
  PushSenderError,
  REQUEST_TIMEOUT_MS,
  TEST_PUSH_COOLDOWN_MS,
  createPushSender,
} from '../src/push-sender.js'
import {
  ALLOWED_PUSH_HOST_SUFFIXES,
  MAX_SUBSCRIPTIONS,
  PUSH_SUBSCRIPTIONS_RECORD_KEY,
  PushStoreError,
  VAPID_PRIVATE_KEY_REF,
  createPushStore,
  deriveSubscriptionId,
  isAllowedPushEndpoint,
  parseSubscribePayload,
  parseUnsubscribePayload,
} from '../src/push-store.js'
import {
  COMPLETION_DEBOUNCE_MS,
  DECISION_GRACE_MS,
  RETRY_STUCK_ALWAYS_COUNT,
  RETRY_STUCK_MIN_COUNT,
  RETRY_STUCK_MIN_ELAPSED_MS,
  classifyLlmFailure,
  createPushPolicy,
  renderNotification,
} from '../src/push-policy.js'
import { SW_HEADERS, SW_PATH, SW_SCRIPT, handleServiceWorkerRequest } from '../src/push-sw.js'
import { apply, handleApi } from '../src/admin.js'

const CONTENT_ENCODING = 'aes128gcm'
const OWNER = { principal: { kind: 'owner' } }

function makeKeys() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

function makeSubscription(endpoint, overrides = {}) {
  const keys = overrides.keys ?? makeKeys()
  return {
    id: deriveSubscriptionId(endpoint),
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    locale: overrides.locale ?? 'zh',
    label: overrides.label ?? '',
    userAgent: overrides.userAgent ?? '',
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.updatedAt ?? 1_000,
  }
}

function createFakeCredentials({ refs = {}, records = new Map(), withRecordApi = true, failReadRecord = false } = {}) {
  const refMap = new Map(Object.entries(refs))
  const recordMap = new Map(records)
  const setCalls = []
  const recordWrites = []
  const api = {
    async resolve(ref) {
      const value = refMap.get(ref)
      return value === undefined ? undefined : { value, source: 'file' }
    },
    async describe(ref) {
      const value = refMap.get(ref)
      return value === undefined ? { configured: false, writable: true } : { configured: true, source: 'file', writable: true }
    },
    async set(ref, value) {
      setCalls.push([ref, value])
      refMap.set(ref, value)
    },
    async unset(ref) {
      refMap.delete(ref)
    },
  }
  if (withRecordApi) {
    api.readRecord = async (key) => {
      if (failReadRecord) throw new Error('disk read failed')
      return recordMap.get(key)
    }
    api.modifyRecord = async (key, mutate) => {
      recordWrites.push(key)
      const current = recordMap.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      recordMap.set(key, next)
      return next
    }
    api.deleteRecord = async (key) => {
      recordMap.delete(key)
    }
  }
  return { api, refs: refMap, records: recordMap, setCalls, recordWrites }
}

function subscriptionRecord(subscriptions) {
  return { kind: 'grant', payload: { version: 1, subscriptions } }
}

function jsonResponse(status, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
  }
}

async function withPushServer(handler, run) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    await run(origin)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      let ok = false
      try {
        ok = predicate() === true
      } catch {
        ok = false
      }
      if (ok) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(tick, 5)
    }
    tick()
  })
}

// ---- case 2: push-sender against a real local HTTP push server ---------------

test('push-sender delivers encrypted payloads with the RFC 8291/8292 headers and a valid body', async () => {
  const requests = []
  await withPushServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(201)
      res.end()
    })
  }, async (origin) => {
    const endpoint = `${origin}/push/device-1`
    const subscription = makeSubscription(endpoint)
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([subscription])]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
      now: () => 1_735_630_800_000,
    })
    const result = await sender.test({ subscriptions: [subscription] })
    assert.deepEqual(result, {
      attempted: 1,
      delivered: 1,
      pruned: 0,
      failed: 0,
      lastErrorCode: null,
    })
    assert.equal(requests.length, 1)
    const [request] = requests
    assert.equal(request.headers['content-encoding'], CONTENT_ENCODING)
    assert.equal(request.headers.ttl, '60')
    assert.equal(request.headers.urgency, 'high')
    assert.equal(request.headers.topic, undefined)
    assert.match(request.headers.authorization, /^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+,k=[A-Za-z0-9_-]{87}$/u)
    assert.ok(request.body.length > 86 + 16, 'body carries the 86-byte header and GCM tag')
    assert.equal(request.body[20], 65, 'keyid is a 65-byte uncompressed point')
    assert.equal(request.body.readUInt32BE(16), 4096)
    const diagnostics = sender.getDiagnostics()
    assert.equal(diagnostics.lastSuccessAt, 1_735_630_800_000)
    assert.equal(diagnostics.lastAttemptAt, 1_735_630_800_000)
    assert.equal(diagnostics.lastErrorCode, null)
    sender.dispose()
  })
})

test('push-sender prunes 404/410 subscriptions precisely and never retries them', async () => {
  const hits = []
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      hits.push(req.url)
      if (req.url === '/push/gone') { res.writeHead(410); res.end(); return }
      if (req.url === '/push/missing') { res.writeHead(404); res.end(); return }
      res.writeHead(201)
      res.end()
    })
  }, async (origin) => {
    const gone = makeSubscription(`${origin}/push/gone`)
    const missing = makeSubscription(`${origin}/push/missing`)
    const alive = makeSubscription(`${origin}/push/alive`)
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([gone, missing, alive])]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
    })
    const result = await sender.test({ subscriptions: [gone, missing, alive] })
    assert.equal(result.attempted, 3)
    assert.equal(result.delivered, 1)
    assert.equal(result.pruned, 2)
    assert.equal(result.failed, 0)
    assert.deepEqual(hits.sort(), ['/push/alive', '/push/gone', '/push/missing'])
    const stored = await store.listSubscriptions()
    assert.deepEqual(stored.map((entry) => entry.id), [alive.id])
    assert.equal(result.lastErrorCode, 'subscription-gone')
    sender.dispose()
  })
})

test('push-sender honours 429 Retry-After, retries 5xx with backoff and stops at MAX_DELIVERY_ATTEMPTS', async () => {
  const counts = { limited: 0, failing: 0 }
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/push/limited') {
        counts.limited += 1
        if (counts.limited === 1) {
          res.writeHead(429, { 'retry-after': '1' })
          res.end()
          return
        }
        res.writeHead(201)
        res.end()
        return
      }
      counts.failing += 1
      res.writeHead(500)
      res.end()
    })
  }, async (origin) => {
    const limited = makeSubscription(`${origin}/push/limited`)
    const failing = makeSubscription(`${origin}/push/failing`)
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([limited, failing])]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
      retryDelaysMs: [10, 20],
      maxConcurrent: 4,
    })
    const started = Date.now()
    const result = await sender.test({ subscriptions: [limited, failing] })
    const elapsed = Date.now() - started
    assert.equal(result.attempted, 2)
    assert.equal(result.delivered, 1)
    assert.equal(result.failed, 1)
    assert.equal(counts.limited, 2, '429 retried after Retry-After')
    assert.equal(counts.failing, MAX_DELIVERY_ATTEMPTS)
    assert.ok(elapsed >= 950, `429 Retry-After delay respected (elapsed ${elapsed}ms)`)
    assert.equal(result.lastErrorCode, 'push-delivery-failed')
    sender.dispose()
  })
})

test('push-sender does not retry 413 and clears the VAPID cache once on 401/403', async () => {
  const counts = { large: 0, auth: 0, authRecover: 0 }
  const tokens = { auth: [], authRecover: [] }
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/push/large') {
        counts.large += 1
        res.writeHead(413)
        res.end()
        return
      }
      if (req.url === '/push/auth') {
        counts.auth += 1
        tokens.auth.push(req.headers.authorization)
        res.writeHead(401)
        res.end()
        return
      }
      counts.authRecover += 1
      tokens.authRecover.push(req.headers.authorization)
      if (counts.authRecover === 1) {
        res.writeHead(403)
        res.end()
        return
      }
      res.writeHead(201)
      res.end()
    })
  }, async (origin) => {
    const large = makeSubscription(`${origin}/push/large`)
    const auth = makeSubscription(`${origin}/push/auth`)
    const recover = makeSubscription(`${origin}/push/authRecover`)
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([large, auth, recover])]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
      retryDelaysMs: [10, 20],
    })
    const result = await sender.test({ subscriptions: [large, auth, recover] })
    assert.equal(counts.large, 1, '413 is never retried')
    assert.equal(counts.auth, 2, '401 retries once after clearing the token cache, then stops')
    assert.notEqual(tokens.auth[0], tokens.auth[1], 'cache clear forces a fresh VAPID token')
    assert.equal(counts.authRecover, 2, '403 retries once after clearing the token cache')
    assert.notEqual(tokens.authRecover[0], tokens.authRecover[1])
    assert.equal(result.attempted, 3)
    assert.equal(result.delivered, 1)
    assert.equal(result.failed, 2)
    assert.equal(result.lastErrorCode, 'vapid-auth-rejected')
    sender.dispose()
  })
})

test('push-sender times out stalled requests and records a sanitized failure', async () => {
  let hits = 0
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      hits += 1
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(201)
          res.end()
        }
      }, 200)
    })
  }, async (origin) => {
    const endpoint = `${origin}/push/slow`
    const subscription = makeSubscription(endpoint)
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([subscription])]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const logs = []
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
      requestTimeoutMs: 40,
      retryDelaysMs: [10, 20],
      logger: { warn: (...args) => logs.push(args) },
    })
    const result = await sender.test({ subscriptions: [subscription] })
    assert.equal(result.delivered, 0)
    assert.equal(result.failed, 1)
    assert.equal(result.lastErrorCode, 'push-delivery-failed')
    assert.equal(hits, MAX_DELIVERY_ATTEMPTS)
    const logged = JSON.stringify(logs)
    assert.equal(logged.includes(endpoint), false, 'logs never contain the endpoint URL')
    assert.equal(logged.includes(subscription.p256dh), false, 'logs never contain p256dh')
    assert.equal(logged.includes(subscription.auth), false, 'logs never contain auth')
    sender.dispose()
  })
})

test('push-sender bounds concurrency to MAX_CONCURRENT_DELIVERIES and cancels pending retries', async () => {
  let active = 0
  let maxActive = 0
  let total = 0
  let retryHits = 0
  let firstRetrySeen
  const retrySeen = new Promise((resolve) => { firstRetrySeen = resolve })
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      total += 1
      if (req.url.startsWith('/push/retry')) {
        retryHits += 1
        if (retryHits === 1) firstRetrySeen()
        res.writeHead(500)
        res.end()
        return
      }
      active += 1
      maxActive = Math.max(maxActive, active)
      setTimeout(() => {
        active -= 1
        res.writeHead(201)
        res.end()
      }, 25)
    })
  }, async (origin) => {
    const subscriptions = Array.from({ length: 6 }, (_, index) => makeSubscription(`${origin}/push/device-${index}`))
    const credentials = createFakeCredentials({
      records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord(subscriptions)]]),
    })
    const store = createPushStore({ credentials: credentials.api, allowLoopbackEndpointsForTest: true })
    const sender = createPushSender({
      store,
      getSubject: () => 'https://dsh.example.com',
      allowLoopbackEndpointsForTest: true,
      maxConcurrent: MAX_CONCURRENT_DELIVERIES,
    })
    const result = await sender.test({ subscriptions })
    assert.equal(result.delivered, 6)
    assert.ok(maxActive <= MAX_CONCURRENT_DELIVERIES, `max active ${maxActive} must stay <= ${MAX_CONCURRENT_DELIVERIES}`)
    assert.equal(total, 6)

    // cancelPending revokes a queued retry during backoff.
    const retrySubscription = makeSubscription(`${origin}/push/retry`)
    const before = retryHits
    await sender.notify({
      model: { kind: 'task-completed', sessionId: 'session-1', sessionTitle: 'Task', dedupeKey: 'k-cancel', now: 1 },
      dispatchKey: 'task-completed:session-1',
      subscriptions: [retrySubscription],
    })
    await retrySeen
    assert.ok(retryHits > before)
    sender.cancelPending('task-completed:session-1')
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(retryHits - before, 1, 'cancelled retry never reaches the push server')
    assert.ok(MAX_QUEUE_SIZE >= 1)
    assert.ok(REQUEST_TIMEOUT_MS >= 1000)
    assert.ok(TEST_PUSH_COOLDOWN_MS >= 1000)
    sender.dispose()
  })
})

test('push-sender rate-limits test pushes within TEST_PUSH_COOLDOWN_MS', async () => {
  const subscription = makeSubscription('https://web.push.apple.com/fake')
  const store = {
    async ensureVapid() { return { privateKey: 'x', publicKey: 'y' } },
    async listSubscriptions() { return [] },
    async pruneSubscriptions() { return { removed: 0, subscriptionCount: 0 } },
  }
  let now = 10_000
  const sender = createPushSender({
    store,
    getSubject: () => 'https://dsh.example.com',
    fetchImpl: async () => jsonResponse(201),
    now: () => now,
  })
  await sender.test({ subscriptions: [] })
  now += TEST_PUSH_COOLDOWN_MS - 1
  await assert.rejects(
    () => sender.test({ subscriptions: [] }),
    (error) => error instanceof PushSenderError && error.code === 'rate-limited' && error.statusCode === 429,
  )
  now += 1
  await assert.doesNotReject(() => sender.test({ subscriptions: [] }))
  sender.dispose()
})

// ---- case 3: push-store ------------------------------------------------------

test('push-store lazily generates the VAPID key once under concurrency and never overwrites a corrupt key', async () => {
  const credentials = createFakeCredentials()
  let timestamp = 500
  const store = createPushStore({ credentials: credentials.api, now: () => timestamp })
  const [first, second, third] = await Promise.all([store.ensureVapid(), store.ensureVapid(), store.ensureVapid()])
  assert.equal(first.privateKey, second.privateKey)
  assert.equal(first.privateKey, third.privateKey)
  assert.equal(first.publicKey, second.publicKey)
  assert.equal(credentials.setCalls.length, 1)
  assert.equal(credentials.setCalls[0][0], VAPID_PRIVATE_KEY_REF)
  assert.equal(credentials.refs.get(VAPID_PRIVATE_KEY_REF), first.privateKey)
  assert.equal(first.privateKey.length, 43)
  assert.equal(first.publicKey.length, 87)
  // A second store reading the stored key reuses it without writing.
  const store2 = createPushStore({ credentials: credentials.api })
  const reused = await store2.ensureVapid()
  assert.equal(reused.privateKey, first.privateKey)
  assert.equal(credentials.setCalls.length, 1)

  const corrupt = createFakeCredentials({ refs: { [VAPID_PRIVATE_KEY_REF]: 'not-a-valid-key' } })
  const corruptStore = createPushStore({ credentials: corrupt.api })
  assert.deepEqual(await corruptStore.readVapid(), { status: 'invalid' })
  await assert.rejects(
    () => corruptStore.ensureVapid(),
    (error) => error instanceof PushStoreError && error.code === 'vapid-invalid' && error.statusCode === 500,
  )
  assert.equal(corrupt.setCalls.length, 0, 'corrupt key is never silently regenerated')
  assert.equal(corrupt.refs.get(VAPID_PRIVATE_KEY_REF), 'not-a-valid-key')
})

test('push-store persists subscriptions via modifyRecord, enforces the 20-device cap and deletes an emptied record', async () => {
  const credentials = createFakeCredentials()
  let timestamp = 1_000
  const store = createPushStore({ credentials: credentials.api, now: () => timestamp })
  const payload = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/device-1', keys: makeKeys() },
    locale: 'zh-CN',
    label: '  iPhone\n 15  ',
  }, { userAgent: 'Mozilla/5.0 Test' })
  assert.equal(payload.locale, 'zh')
  assert.equal(payload.label, 'iPhone 15')
  assert.equal(payload.userAgent, 'Mozilla/5.0 Test')
  assert.match(payload.id, /^[0-9a-f]{16}$/u)
  const first = await store.subscribe(payload)
  assert.deepEqual(first, { id: payload.id, created: true, subscriptionCount: 1 })
  assert.equal(credentials.records.get(PUSH_SUBSCRIPTIONS_RECORD_KEY).kind, 'grant')
  assert.equal(credentials.records.get(PUSH_SUBSCRIPTIONS_RECORD_KEY).payload.version, 1)
  // Same endpoint updates in place without consuming a second slot.
  timestamp = 2_000
  const updated = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/device-1', keys: makeKeys() },
    locale: 'en',
    label: 'Renamed',
  })
  const second = await store.subscribe(updated)
  assert.deepEqual(second, { id: payload.id, created: false, subscriptionCount: 1 })
  const publicList = await store.listPublicSubscriptions()
  assert.equal(publicList.length, 1)
  assert.deepEqual(Object.keys(publicList[0]).sort(), ['createdAt', 'host', 'id', 'label', 'locale', 'updatedAt'])
  assert.equal(publicList[0].host, 'web.push.apple.com')
  assert.equal(publicList[0].label, 'Renamed')
  assert.equal(publicList[0].locale, 'en')
  assert.equal(JSON.stringify(publicList).includes('device-1'), false, 'public projection never leaks the endpoint path')
  assert.equal(JSON.stringify(publicList).includes(payload.p256dh), false)
  assert.equal(JSON.stringify(publicList).includes(payload.auth), false)

  // Fill to MAX_SUBSCRIPTIONS and reject the 21st distinct device.
  for (let index = 2; index <= MAX_SUBSCRIPTIONS; index += 1) {
    const next = parseSubscribePayload({
      subscription: { endpoint: `https://web.push.apple.com/device-${index}`, keys: makeKeys() },
      locale: 'zh',
    })
    await store.subscribe(next)
  }
  assert.equal((await store.listSubscriptions()).length, MAX_SUBSCRIPTIONS)
  const overflow = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/device-overflow', keys: makeKeys() },
    locale: 'zh',
  })
  await assert.rejects(
    () => store.subscribe(overflow),
    (error) => error instanceof PushStoreError && error.code === 'subscription-limit-reached' && error.statusCode === 409,
  )
  // Updating an existing id at the cap still succeeds.
  const sameAtCap = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/device-2', keys: makeKeys() },
    locale: 'en',
    label: 'updated at cap',
  })
  assert.equal((await store.subscribe(sameAtCap)).subscriptionCount, MAX_SUBSCRIPTIONS)

  const removedAll = await store.unsubscribe({ all: true })
  assert.deepEqual(removedAll, { removed: MAX_SUBSCRIPTIONS, subscriptionCount: 0 })
  assert.equal(credentials.records.has(PUSH_SUBSCRIPTIONS_RECORD_KEY), false, 'empty list calls deleteRecord')
})

test('push-store recovers from a corrupt record, propagates I/O failures and validates payloads at the boundary', async () => {
  const warnings = []
  const credentials = createFakeCredentials({
    records: new Map([[PUSH_SUBSCRIPTIONS_RECORD_KEY, { kind: 'grant', payload: { version: 1, subscriptions: 'corrupt' } }]]),
  })
  const store = createPushStore({ credentials: credentials.api, logger: { warn: (...args) => warnings.push(args) } })
  assert.deepEqual(await store.listSubscriptions(), [])
  assert.ok(warnings.length > 0)
  const valid = parseSubscribePayload({
    subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/token-1', keys: makeKeys() },
    locale: 'en',
  })
  assert.equal((await store.subscribe(valid)).created, true)
  assert.equal((await store.listSubscriptions()).length, 1, 'next write repairs the corrupt record')

  const failing = createPushStore({ credentials: createFakeCredentials({ failReadRecord: true }).api })
  await assert.rejects(
    () => failing.listSubscriptions(),
    (error) => error instanceof PushStoreError && error.code === 'credentials-error' && error.statusCode === 500,
  )

  // Endpoint SSRF allowlist table.
  const allowed = [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://android.googleapis.com/gcm/send/abc',
    'https://web.push.apple.com/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-bl2p.notify.windows.com/w/?token=abc',
  ]
  for (const endpoint of allowed) assert.equal(isAllowedPushEndpoint(endpoint), true, endpoint)
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/abc', { allowLoopbackEndpointsForTest: false }), true)
  const rejectedEndpoints = [
    'http://web.push.apple.com/abc',
    'https://user:pass@web.push.apple.com/abc',
    'https://web.push.apple.com:8443/abc',
    'https://127.0.0.1/abc',
    'https://[::1]/abc',
    'https://localhost/abc',
    'https://evil.example.com/abc',
    'https://fcm.googleapis.com.evil.example/abc',
    'https://web.push.apple.com.evil.example/abc',
    'not a url',
    `https://web.push.apple.com/${'a'.repeat(2100)}`,
    '',
  ]
  for (const endpoint of rejectedEndpoints) assert.equal(isAllowedPushEndpoint(endpoint), false, endpoint)
  assert.equal(isAllowedPushEndpoint('http://127.0.0.1:1234/push', { allowLoopbackEndpointsForTest: true }), true)
  assert.ok(ALLOWED_PUSH_HOST_SUFFIXES.includes('.push.apple.com'))

  // parseSubscribePayload error codes.
  const goodKeys = makeKeys()
  const badPayloads = [
    [null, 'invalid-subscription'],
    [{}, 'invalid-subscription'],
    [{ subscription: { endpoint: 'https://evil.example.com/x', keys: goodKeys } }, 'invalid-endpoint'],
    [{ subscription: { endpoint: 'http://web.push.apple.com/x', keys: goodKeys } }, 'invalid-endpoint'],
    [{ subscription: { endpoint: 'https://web.push.apple.com/x' } }, 'invalid-subscription-key'],
    [{ subscription: { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'bad', auth: goodKeys.auth } } }, 'invalid-subscription-key'],
    [{ subscription: { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: goodKeys.p256dh, auth: 'bad' } } }, 'invalid-subscription-key'],
  ]
  for (const [payload, code] of badPayloads) {
    assert.throws(
      () => parseSubscribePayload(payload),
      (error) => error instanceof PushStoreError && error.code === code && error.statusCode === 400,
      code,
    )
  }
  const longLabel = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/x', keys: goodKeys },
    locale: 'fr-FR',
    label: `a${'b'.repeat(100)}`,
    userAgent: 'u'.repeat(300),
  })
  assert.equal(longLabel.locale, 'en')
  assert.equal(longLabel.label.length, 64)
  assert.equal(longLabel.userAgent.length, 256)

  // parseUnsubscribePayload table.
  assert.deepEqual(parseUnsubscribePayload({ all: true }), { all: true })
  assert.deepEqual(parseUnsubscribePayload({ id: '0123456789abcdef' }), { id: '0123456789abcdef' })
  assert.deepEqual(parseUnsubscribePayload({ endpoint: 'https://web.push.apple.com/x' }), { endpoint: 'https://web.push.apple.com/x' })
  for (const payload of [null, {}, { id: 'ABC' }, { id: '0123456789ABCDEF' }, { endpoint: 'https://evil.example.com/x' }]) {
    assert.throws(
      () => parseUnsubscribePayload(payload),
      (error) => error instanceof PushStoreError && error.code === 'invalid-unsubscribe' && error.statusCode === 400,
    )
  }
  assert.equal((await store.unsubscribe({ id: valid.id })).removed, 1)
})

// ---- cases 4 & 5: push-policy state machine ----------------------------------

function createFakeClock(start = 1_000_000) {
  let current = start
  let seq = 0
  const timers = new Map()
  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      seq += 1
      timers.set(seq, { fn, at: current + Math.max(0, ms) })
      return seq
    },
    clearTimeout: (id) => { timers.delete(id) },
    async advance(ms) {
      current += ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= current).sort((a, b) => a[1].at - b[1].at)
        if (due.length === 0) break
        const [id, timer] = due[0]
        timers.delete(id)
        timer.fn()
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    pendingDelays: () => [...timers.values()].map((timer) => timer.at - current),
  }
}

function createFakeEventBus() {
  const listeners = new Map()
  const on = (name, handler, options = {}) => {
    const list = listeners.get(name) ?? []
    const entry = { handler, options }
    if (options.prepend === true) list.unshift(entry)
    else list.push(entry)
    listeners.set(name, list)
    return () => {
      const index = list.indexOf(entry)
      if (index >= 0) list.splice(index, 1)
    }
  }
  const emit = (name, ...args) => {
    for (const entry of [...(listeners.get(name) ?? [])]) entry.handler(...args)
  }
  const waterfall = (name, payload, fallback) => {
    const list = [...(listeners.get(name) ?? [])]
    let index = 0
    const dispatch = () => {
      const entry = list[index]
      index += 1
      if (entry === undefined) return fallback()
      let called = false
      const next = () => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return dispatch()
      }
      return entry.handler(payload, next)
    }
    return dispatch()
  }
  return { on, emit, waterfall, listeners }
}

function createServices({
  agents = new Map(),
  jobs = [],
  goals = undefined,
  subagents = undefined,
  activity = undefined,
  titles = new Map(),
  currentInitiator = undefined,
} = {}) {
  const services = {
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
      currentInitiator: () => currentInitiator,
    },
    jobs: { list: (scope) => (typeof jobs === 'function' ? jobs(scope) : jobs) },
    sessionTitle: { get: (session) => (titles.has(session.id) ? { title: titles.get(session.id) } : undefined) },
  }
  if (goals !== undefined) services.goals = { get: (agent) => (typeof goals === 'function' ? goals(agent) : goals) }
  if (subagents !== undefined) services.subagents = { waitForTreeWork: (agent) => (typeof subagents === 'function' ? subagents(agent) : subagents) }
  if (activity !== undefined) services.sessionActivity = (payload) => (typeof activity === 'function' ? activity(payload) : activity)
  return services
}

function makeAgent(sid, { origin, status = 'idle', whenIdle } = {}) {
  return {
    id: sid,
    status,
    session: { id: sid, header: origin === undefined ? {} : { origin } },
    inbox: { nextTurn: [], nextStep: [] },
    whenIdle: whenIdle ?? (() => Promise.resolve()),
  }
}

function createPolicyHarness({ services = createServices(), enabled = true, beforePolicy } = {}) {
  const bus = createFakeEventBus()
  const clock = createFakeClock()
  const notifications = []
  const cancelled = []
  const warnings = []
  const state = { enabled }
  const sender = {
    notify({ model, dispatchKey }) {
      notifications.push({ ...model, dispatchKey })
      return Promise.resolve(1)
    },
    cancelPending(key) {
      cancelled.push(key)
      return 1
    },
  }
  if (typeof beforePolicy === 'function') beforePolicy(bus)
  const ctx = {
    on: bus.on,
    get(name) {
      return services[name]
    },
    waterfall(name, payload, next) {
      if (name === 'workspace/session-activity') {
        if (typeof services.sessionActivity === 'function') return services.sessionActivity(payload)
        return next()
      }
      return bus.waterfall(name, payload, next)
    },
  }
  const policy = createPushPolicy({
    ctx,
    sender,
    isEnabled: () => state.enabled,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    logger: { warn: (...args) => warnings.push(args) },
  })
  return { ctx, bus, clock, sender, notifications, cancelled, warnings, state, services, policy }
}

function emitStatus(harness, agent, status) {
  agent.status = status
  harness.bus.emit('agent/status', { agent, status })
}

function emitSession(harness, agent, type, data) {
  harness.bus.emit('session/event', agent.session, { type, data })
}

async function runCompletedCycle(harness, agent, turn = 1) {
  emitStatus(harness, agent, 'running')
  emitSession(harness, agent, 'turn/start', { turn })
  emitSession(harness, agent, 'step/start', { turn, step: 1 })
  emitSession(harness, agent, 'turn/end', { turn, reason: { kind: 'completed' } })
  emitStatus(harness, agent, 'idle')
  await harness.clock.advance(COMPLETION_DEBOUNCE_MS)
}

test('policy case 4: only a fully finished top-level task notifies once (① completed, ② intermediate turns, ⑩ blocked re-run)', async () => {
  const agent = makeAgent('s1')
  const harness = createPolicyHarness({
    services: createServices({ agents: new Map([['s1', agent]]), titles: new Map([['s1', 'My task']]) }),
  })
  await runCompletedCycle(harness, agent, 1)
  assert.equal(harness.notifications.length, 1)
  assert.equal(harness.notifications[0].kind, 'task-completed')
  assert.equal(harness.notifications[0].dedupeKey, 'task-completed:s1:turn:1')
  assert.equal(harness.notifications[0].dispatchKey, 'task-completed:s1')
  assert.equal(harness.notifications[0].sessionTitle, 'My task')
  // Same turn re-emits the same dedupe key: no second notification.
  emitStatus(harness, agent, 'idle')
  await harness.clock.advance(COMPLETION_DEBOUNCE_MS * 2)
  assert.equal(harness.notifications.length, 1)

  // ② Multiple turns in one driver cycle: only the final idle notifies once.
  const multi = makeAgent('s2')
  const h2 = createPolicyHarness({ services: createServices({ agents: new Map([['s2', multi]]) }) })
  emitStatus(h2, multi, 'running')
  emitSession(h2, multi, 'turn/start', { turn: 1 })
  emitSession(h2, multi, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitSession(h2, multi, 'turn/start', { turn: 2 })
  emitSession(h2, multi, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  emitStatus(h2, multi, 'idle')
  await h2.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(h2.notifications.length, 1)
  assert.equal(h2.notifications[0].dedupeKey, 'task-completed:s2:turn:2')

  // New activity within the debounce window cancels the pending completion.
  const cancel = makeAgent('s3')
  const h3 = createPolicyHarness({ services: createServices({ agents: new Map([['s3', cancel]]) }) })
  emitStatus(h3, cancel, 'running')
  emitSession(h3, cancel, 'turn/start', { turn: 1 })
  emitSession(h3, cancel, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitStatus(h3, cancel, 'idle')
  await h3.clock.advance(COMPLETION_DEBOUNCE_MS - 500)
  emitStatus(h3, cancel, 'running')
  await h3.clock.advance(COMPLETION_DEBOUNCE_MS * 3)
  assert.equal(h3.notifications.length, 0)
  assert.ok(h3.cancelled.includes('task-completed:s3'))

  // ⑩ Blocked turn followed by new activity within 3s stays silent; a quiet blocked turn notifies.
  const blocked = makeAgent('s4')
  const h4 = createPolicyHarness({ services: createServices({ agents: new Map([['s4', blocked]]) }) })
  emitStatus(h4, blocked, 'running')
  emitSession(h4, blocked, 'turn/start', { turn: 1 })
  emitSession(h4, blocked, 'turn/end', { turn: 1, reason: { kind: 'blocked' } })
  emitStatus(h4, blocked, 'idle')
  await h4.clock.advance(COMPLETION_DEBOUNCE_MS - 1000)
  emitStatus(h4, blocked, 'running')
  await h4.clock.advance(COMPLETION_DEBOUNCE_MS * 3)
  assert.equal(h4.notifications.length, 0)
  emitSession(h4, blocked, 'turn/end', { turn: 2, reason: { kind: 'blocked' } })
  emitStatus(h4, blocked, 'idle')
  await h4.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(h4.notifications.length, 1)
  assert.equal(h4.notifications[0].kind, 'task-interrupted')
  assert.equal(h4.notifications[0].dedupeKey, 'task-interrupted:s4:turn:2:blocked')
  assert.equal(h4.notifications[0].category, 'blocked')
})

test('policy case 4: subagents, goal gates, jobs and schedules suppress false idle (③④⑤⑧⑨)', async () => {
  // ③ Subagent running keeps the parent fake idle silent; a real completion after end notifies.
  const parent = makeAgent('p1')
  const h3 = createPolicyHarness({ services: createServices({ agents: new Map([['p1', parent]]), subagents: async () => false }) })
  emitStatus(h3, parent, 'running')
  emitSession(h3, parent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitStatus(h3, parent, 'idle')
  h3.bus.emit('subagent/start', { runId: 'run-1', parentSessionId: 'p1', id: 'child-1' })
  await h3.clock.advance(COMPLETION_DEBOUNCE_MS * 2)
  assert.equal(h3.notifications.length, 0)
  h3.bus.emit('subagent/end', { runId: 'run-1', parentSessionId: 'p1', id: 'child-1' })
  await h3.clock.advance(COMPLETION_DEBOUNCE_MS * 2)
  assert.equal(h3.notifications.length, 0)
  await runCompletedCycle(h3, parent, 2)
  assert.equal(h3.notifications.length, 1)
  assert.equal(h3.notifications[0].dedupeKey, 'task-completed:p1:turn:2')

  // ④ Goal active+armed suppresses; goal complete merges into one task-completed; goal block pushes task-stuck.
  const goalAgent = makeAgent('g1')
  let goal = { phase: 'active', activation: 'armed', id: 'goal-1', revision: 1 }
  let initiator
  const h4 = createPolicyHarness({
    services: createServices({
      agents: new Map([['g1', goalAgent]]),
      goals: () => goal,
      currentInitiator: undefined,
      subagents: async () => false,
    }),
  })
  h4.services.agents.currentInitiator = () => initiator
  await runCompletedCycle(h4, goalAgent, 1)
  assert.equal(h4.notifications.length, 0, 'goal active+armed keeps auto-continuing')
  goal = { phase: 'complete', activation: 'disarmed', id: 'goal-1', revision: 2 }
  h4.bus.emit('goal/changed', {
    agent: goalAgent,
    change: { operation: 'complete', ref: { id: 'goal-1', revision: 2 }, goal: { ...goal, objective: 'x', maxGoalRounds: 5, roundsStarted: 1, createdAt: 1, updatedAt: 2 } },
  })
  await runCompletedCycle(h4, goalAgent, 2)
  assert.equal(h4.notifications.length, 1)
  assert.equal(h4.notifications[0].kind, 'task-completed')
  assert.equal(h4.notifications[0].dedupeKey, 'task-completed:g1:turn:2')
  await h4.clock.advance(COMPLETION_DEBOUNCE_MS * 2)
  assert.equal(h4.notifications.length, 1, 'goal complete does not duplicate task-completed')
  h4.bus.emit('goal/changed', {
    agent: goalAgent,
    change: {
      operation: 'block',
      ref: { id: 'goal-2', revision: 1 },
      goal: { id: 'goal-2', revision: 1, phase: 'blocked', activation: 'disarmed', blockedReason: { code: 'round-limit', message: 'x' } },
    },
  })
  assert.equal(h4.notifications.length, 2)
  assert.equal(h4.notifications[1].kind, 'task-stuck')
  assert.equal(h4.notifications[1].dedupeKey, 'goal-blocked:g1:goal-2:1')
  assert.equal(h4.notifications[1].reasonCode, 'round-limit')
  // Model-initiated goal pause notifies; a user-initiated pause stays silent.
  initiator = goalAgent
  h4.bus.emit('goal/changed', {
    agent: goalAgent,
    change: { operation: 'pause', ref: { id: 'goal-3', revision: 1 }, goal: { id: 'goal-3', revision: 1, phase: 'paused', activation: 'disarmed' } },
  })
  assert.equal(h4.notifications.length, 3)
  assert.equal(h4.notifications[2].kind, 'decision-required')
  assert.equal(h4.notifications[2].dedupeKey, 'goal-paused:g1:goal-3:1')
  assert.equal(h4.notifications[2].decision.type, 'goal-paused')
  initiator = undefined
  h4.bus.emit('goal/changed', {
    agent: goalAgent,
    change: { operation: 'pause', ref: { id: 'goal-4', revision: 1 }, goal: { id: 'goal-4', revision: 1, phase: 'paused', activation: 'disarmed' } },
  })
  assert.equal(h4.notifications.length, 3, 'user pause never notifies')

  // ⑤ Running background job or armed schedule suppresses completion; ⑧ job/settled reschedules and pushes.
  const jobAgent = makeAgent('j1')
  let jobs = [{ status: 'running' }]
  let activity = []
  const h5 = createPolicyHarness({
    services: createServices({
      agents: new Map([['j1', jobAgent]]),
      jobs: () => jobs,
      activity: () => activity,
      subagents: async () => false,
    }),
  })
  await runCompletedCycle(h5, jobAgent, 1)
  assert.equal(h5.notifications.length, 0, 'running job suppresses completion')
  activity = [{ kind: 'schedule' }]
  jobs = []
  await runCompletedCycle(h5, jobAgent, 2)
  assert.equal(h5.notifications.length, 0, 'armed schedule suppresses completion')
  activity = []
  emitSession(h5, jobAgent, 'job/settled', { jobId: 'job-1', status: 'completed' })
  await h5.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(h5.notifications.length, 1)
  assert.equal(h5.notifications[0].dedupeKey, 'task-completed:j1:turn:2')

  // ⑨ Goal active+disarmed does not suppress task-completed.
  const disarmAgent = makeAgent('d1')
  const h9 = createPolicyHarness({
    services: createServices({
      agents: new Map([['d1', disarmAgent]]),
      goals: () => ({ phase: 'active', activation: 'disarmed' }),
      subagents: async () => false,
    }),
  })
  await runCompletedCycle(h9, disarmAgent, 1)
  assert.equal(h9.notifications.length, 1)
  assert.equal(h9.notifications[0].kind, 'task-completed')
})

test('policy case 4: missing or throwing probes fail closed and maintenance defers confirmation (⑥⑦)', async () => {
  // ⑥ Missing jobs service suppresses completion.
  const a1 = makeAgent('a1')
  const missingJobs = createServices({ agents: new Map([['a1', a1]]) })
  delete missingJobs.jobs
  const h1 = createPolicyHarness({ services: missingJobs })
  await runCompletedCycle(h1, a1, 1)
  assert.equal(h1.notifications.length, 0)
  assert.equal(h1.policy.canConfirmCompletion(), false)

  // Throwing agents.get / jobs.list / waterfall / invalid activity / invalid goals all suppress.
  const scenarios = [
    ['agents.get throws', () => {
      const agent = makeAgent('a2')
      const services = createServices({ agents: new Map([['a2', agent]]) })
      services.agents.get = () => { throw new Error('boom') }
      return { agent, services }
    }],
    ['jobs.list throws', () => {
      const agent = makeAgent('a3')
      const services = createServices({ agents: new Map([['a3', agent]]), jobs: () => { throw new Error('boom') } })
      return { agent, services }
    }],
    ['activity non-array', () => {
      const agent = makeAgent('a4')
      const services = createServices({ agents: new Map([['a4', agent]]), activity: () => 'nope' })
      return { agent, services }
    }],
    ['invalid goal shape', () => {
      const agent = makeAgent('a5')
      const services = createServices({ agents: new Map([['a5', agent]]), goals: () => ({}) })
      return { agent, services }
    }],
    ['goals absent after goal/change seen', () => {
      const agent = makeAgent('a6')
      const services = createServices({ agents: new Map([['a6', agent]]) })
      return {
        agent,
        services,
        prepare: (harness) => {
          harness.bus.emit('session/event', agent.session, { type: 'goal/change', data: { operation: 'create' } })
        },
      }
    }],
    ['subagents absent after subagent/start seen', () => {
      const agent = makeAgent('a7')
      const services = createServices({ agents: new Map([['a7', agent]]) })
      return {
        agent,
        services,
        prepare: (harness) => {
          harness.bus.emit('subagent/start', { runId: 'r', parentSessionId: 'a7', id: 'child' })
          harness.bus.emit('subagent/end', { runId: 'r', parentSessionId: 'a7', id: 'child' })
        },
      }
    }],
    ['waitForTreeWork invalid', () => {
      const agent = makeAgent('a8')
      const services = createServices({ agents: new Map([['a8', agent]]), subagents: () => 'bad' })
      return { agent, services }
    }],
  ]
  for (const [label, build] of scenarios) {
    const { agent, services, prepare } = build()
    const harness = createPolicyHarness({ services })
    if (prepare !== undefined) prepare(harness)
    await runCompletedCycle(harness, agent, 1)
    assert.equal(harness.notifications.length, 0, label)
  }

  // ⑦ runMaintenance keeps whenIdle pending: the 3s confirmation defers until it settles.
  let resolveIdle
  const idlePromise = new Promise((resolve) => { resolveIdle = resolve })
  const maintenanceAgent = makeAgent('m1', { whenIdle: () => idlePromise })
  const h7 = createPolicyHarness({
    services: createServices({ agents: new Map([['m1', maintenanceAgent]]), subagents: async () => false }),
  })
  emitStatus(h7, maintenanceAgent, 'running')
  emitSession(h7, maintenanceAgent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitStatus(h7, maintenanceAgent, 'idle')
  await h7.clock.advance(COMPLETION_DEBOUNCE_MS)
  await h7.clock.advance(50)
  assert.equal(h7.notifications.length, 0, 'pending whenIdle defers confirmation')
  resolveIdle()
  await h7.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(h7.notifications.length, 1)
  assert.equal(h7.notifications[0].kind, 'task-completed')

  // waitForTreeWork true defers and reschedules without pushing.
  const treeAgent = makeAgent('t1')
  let joined = true
  const hTree = createPolicyHarness({
    services: createServices({ agents: new Map([['t1', treeAgent]]), subagents: async () => joined }),
  })
  emitStatus(hTree, treeAgent, 'running')
  emitSession(hTree, treeAgent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emitStatus(hTree, treeAgent, 'idle')
  await hTree.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(hTree.notifications.length, 0)
  joined = false
  await hTree.clock.advance(COMPLETION_DEBOUNCE_MS)
  assert.equal(hTree.notifications.length, 1)
})

test('policy case 5: interruptions, retries, decisions and waterfall next() contract (①-⑧)', async () => {
  // ① turn/end error dedupes with the same-tick agent/error and sanitizes the message.
  const agent = makeAgent('i1')
  const h1 = createPolicyHarness({ services: createServices({ agents: new Map([['i1', agent]]) }) })
  emitStatus(h1, agent, 'running')
  emitSession(h1, agent, 'turn/start', { turn: 1 })
  const failure = { code: 'HTTP_503', message: 'RAW SECRET HOST DETAIL /Users/alice/private' }
  h1.bus.emit('agent/error', { agent, turn: 1, step: 1, error: failure })
  emitSession(h1, agent, 'turn/end', { turn: 1, reason: { kind: 'error', error: failure } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h1.notifications.length, 1)
  assert.equal(h1.notifications[0].kind, 'task-interrupted')
  assert.equal(h1.notifications[0].dedupeKey, 'task-interrupted:i1:turn:1:error')
  assert.equal(h1.notifications[0].category, 'route-unreachable')
  assert.equal(JSON.stringify(h1.notifications[0]).includes('RAW SECRET'), false)
  assert.equal(JSON.stringify(h1.notifications[0]).includes('/Users/alice'), false)

  // agent/error outside a turn/end still notifies once via the microtask fallback.
  const outside = makeAgent('i2')
  const h2 = createPolicyHarness({ services: createServices({ agents: new Map([['i2', outside]]) }) })
  emitStatus(h2, outside, 'running')
  h2.bus.emit('agent/error', { agent: outside, turn: 4, step: 0, error: { code: 'AUTH', message: 'secret' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h2.notifications.length, 1)
  assert.equal(h2.notifications[0].dedupeKey, 'task-interrupted:i2:turn:4:error')
  assert.equal(h2.notifications[0].category, 'auth')

  // ② max-tokens and aborted(disposed|parent|hook) push; ③ user abort and subagent/side stay silent.
  const variants = makeAgent('i3')
  const h3 = createPolicyHarness({ services: createServices({ agents: new Map([['i3', variants]]) }) })
  emitStatus(h3, variants, 'running')
  emitSession(h3, variants, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
  assert.equal(h3.notifications.length, 1)
  assert.equal(h3.notifications[0].dedupeKey, 'task-interrupted:i3:turn:1:max-tokens')
  assert.equal(h3.notifications[0].category, 'max-tokens')
  for (const cause of ['disposed', 'parent', 'hook']) {
    emitSession(h3, variants, 'turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: cause } } })
  }
  assert.deepEqual(h3.notifications.slice(1).map((n) => n.dedupeKey), [
    'task-interrupted:i3:turn:2:aborted:disposed',
    'task-interrupted:i3:turn:2:aborted:parent',
    'task-interrupted:i3:turn:2:aborted:hook',
  ])
  emitSession(h3, variants, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  emitSession(h3, variants, 'turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'legacy' } } })
  emitSession(h3, variants, 'turn/end', { turn: 5, reason: { kind: 'interrupted' } })
  emitSession(h3, variants, 'turn/end', { turn: 6, reason: { kind: 'forked' } })
  assert.equal(h3.notifications.length, 4)
  for (const origin of ['subagent', 'side']) {
    const child = makeAgent(`child-${origin}`, { origin })
    const hChild = createPolicyHarness({ services: createServices({ agents: new Map([[child.id, child]]) }) })
    emitStatus(hChild, child, 'running')
    emitSession(hChild, child, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'TIMEOUT' } } })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(hChild.notifications.length, 0, origin)
  }

  // ④ llm/retry always mode notifies once at the 5th retry and never spams again.
  const retryAgent = makeAgent('r1')
  const h4 = createPolicyHarness({ services: createServices({ agents: new Map([['r1', retryAgent]]) }) })
  emitStatus(h4, retryAgent, 'running')
  emitSession(h4, retryAgent, 'turn/start', { turn: 1 })
  for (let retry = 1; retry <= 5; retry += 1) {
    emitSession(h4, retryAgent, 'llm/retry', {
      retryId: `retry-${retry}`,
      turn: 1,
      step: 1,
      provider: 'deepseek',
      mode: 'always',
      policyKey: 'p',
      retry,
      delayMs: 3000,
      failure: { code: 'TIMEOUT', message: 'raw' },
    })
  }
  assert.equal(h4.notifications.length, 1)
  assert.equal(h4.notifications[0].kind, 'task-stuck')
  assert.equal(h4.notifications[0].dedupeKey, 'task-stuck:r1:retry:retry-5')
  assert.equal(h4.notifications[0].category, 'retry')
  for (let retry = 6; retry <= 8; retry += 1) {
    emitSession(h4, retryAgent, 'llm/retry', {
      retryId: `retry-${retry}`, turn: 1, step: 1, provider: 'deepseek', mode: 'always', policyKey: 'p', retry, delayMs: 3000, failure: { code: 'TIMEOUT' },
    })
  }
  assert.equal(h4.notifications.length, 1, 'unbounded retries never spam')

  // normal mode needs 3 retries and 30s elapsed and retry < maxRetries.
  const normalAgent = makeAgent('r2')
  const hNorm = createPolicyHarness({ services: createServices({ agents: new Map([['r2', normalAgent]]) }) })
  emitStatus(hNorm, normalAgent, 'running')
  emitSession(hNorm, normalAgent, 'turn/start', { turn: 1 })
  const emitNormalRetry = (retry, maxRetries = 5) => emitSession(hNorm, normalAgent, 'llm/retry', {
    retryId: `n-${retry}`, turn: 1, step: 1, provider: 'p', mode: 'normal', policyKey: 'p', retry, maxRetries, delayMs: 1000, failure: { code: 'RATE_LIMIT' },
  })
  emitNormalRetry(1)
  emitNormalRetry(2)
  assert.equal(hNorm.notifications.length, 0)
  await hNorm.clock.advance(RETRY_STUCK_MIN_ELAPSED_MS)
  emitNormalRetry(3)
  assert.equal(hNorm.notifications.length, 1)
  assert.equal(hNorm.notifications[0].dedupeKey, 'task-stuck:r2:retry:n-3')
  // Last retry (retry >= maxRetries) leaves the interruption notification to turn/end error.
  const lastAgent = makeAgent('r3')
  const hLast = createPolicyHarness({ services: createServices({ agents: new Map([['r3', lastAgent]]) }) })
  emitStatus(hLast, lastAgent, 'running')
  emitSession(hLast, lastAgent, 'turn/start', { turn: 1 })
  for (const retry of [1, 2]) {
    emitSession(hLast, lastAgent, 'llm/retry', { retryId: `l-${retry}`, turn: 1, step: 1, provider: 'p', mode: 'normal', policyKey: 'p', retry, maxRetries: 3, delayMs: 1000, failure: { code: 'TIMEOUT' } })
  }
  await hLast.clock.advance(RETRY_STUCK_MIN_ELAPSED_MS)
  emitSession(hLast, lastAgent, 'llm/retry', { retryId: 'l-3', turn: 1, step: 1, provider: 'p', mode: 'normal', policyKey: 'p', retry: 3, maxRetries: 3, delayMs: 1000, failure: { code: 'TIMEOUT' } })
  assert.equal(hLast.notifications.length, 0)

  // ⑤ approval/request + agent/paused merge; prepended listener runs before a claiming answerer and always calls next().
  const decisionAgent = makeAgent('d1')
  const order = []
  const h5 = createPolicyHarness({
    services: createServices({ agents: new Map([['d1', decisionAgent]]) }),
    beforePolicy(bus) {
      bus.on('approval/request', (req, next) => {
        order.push('answerer')
        return 'allowed-once'
      })
      bus.on('user-questions/request', (req, next) => {
        order.push('question-answerer')
        return { answers: [] }
      })
    },
  })
  emitStatus(h5, decisionAgent, 'running')
  h5.bus.emit('agent/paused', { agent: decisionAgent, id: 'pause-1' })
  const approvalResult = await h5.ctx.waterfall('approval/request', {
    agent: decisionAgent,
    toolName: 'bash',
    callId: 'call-1',
  }, () => 'unavailable')
  assert.equal(approvalResult, 'allowed-once', 'downstream result passes through next()')
  assert.deepEqual(order, ['answerer'])
  assert.ok(h5.cancelled.includes('decision:d1:pause:pause-1'), 'upgrade revokes the pending pause fallback')
  await h5.clock.advance(DECISION_GRACE_MS)
  assert.equal(h5.notifications.length, 1, 'pause fallback and approval merge into one notification')
  assert.equal(h5.notifications[0].kind, 'decision-required')
  assert.equal(h5.notifications[0].dedupeKey, 'decision:d1:approval:call-1')
  assert.equal(h5.notifications[0].decision.type, 'approval')
  assert.equal(h5.notifications[0].decision.toolName, 'bash')
  await h5.clock.advance(DECISION_GRACE_MS * 3)
  assert.equal(h5.notifications.length, 1)

  // ⑥ agent/resumed or signal abort within the 1.5s grace cancels the notification.
  const cancelAgent = makeAgent('d2')
  const h6 = createPolicyHarness({ services: createServices({ agents: new Map([['d2', cancelAgent]]) }) })
  emitStatus(h6, cancelAgent, 'running')
  h6.bus.emit('agent/paused', { agent: cancelAgent, id: 'pause-2' })
  await h6.clock.advance(DECISION_GRACE_MS - 500)
  h6.bus.emit('agent/resumed', { agent: cancelAgent, id: 'pause-2' })
  await h6.clock.advance(DECISION_GRACE_MS * 3)
  assert.equal(h6.notifications.length, 0)
  const controller = new AbortController()
  const abortAgent = makeAgent('d3')
  const hAbort = createPolicyHarness({ services: createServices({ agents: new Map([['d3', abortAgent]]) }) })
  emitStatus(hAbort, abortAgent, 'running')
  await hAbort.ctx.waterfall('user-questions/request', {
    questions: [{ id: 'q1', question: 'Proceed?' }],
    agent: abortAgent,
    signal: controller.signal,
    wait: { callId: 'call-abort' },
  }, () => ({ answers: [] }))
  await hAbort.clock.advance(DECISION_GRACE_MS - 500)
  controller.abort()
  await hAbort.clock.advance(DECISION_GRACE_MS * 3)
  assert.equal(hAbort.notifications.length, 0)

  // ⑦ Two plan reviews with a fixed questions[0].id and distinct intent.callId notify separately.
  const planAgent = makeAgent('d4')
  const h7 = createPolicyHarness({ services: createServices({ agents: new Map([['d4', planAgent]]) }) })
  emitStatus(h7, planAgent, 'running')
  for (const callId of ['plan-A', 'plan-B']) {
    await h7.ctx.waterfall('user-questions/request', {
      questions: [{ id: 'plan-review', header: 'Plan', question: 'Approve?', intent: { kind: 'plan-review', approve: 'Yes', callId } }],
      agent: planAgent,
      wait: { callId },
    }, () => ({ answers: [] }))
    await h7.clock.advance(DECISION_GRACE_MS)
  }
  assert.equal(h7.notifications.length, 2)
  assert.deepEqual(h7.notifications.map((n) => n.dedupeKey), [
    'decision:d4:question:plan-A',
    'decision:d4:question:plan-B',
  ])
  for (const notification of h7.notifications) {
    assert.equal(notification.dedupeKey.includes('plan-review'), false)
    assert.equal(notification.decision.type, 'plan-review')
    assert.equal(notification.kind, 'decision-required')
  }

  // Global user-questions (no agent) use sid='global' and do not associate a pause.
  const hGlobal = createPolicyHarness()
  await hGlobal.ctx.waterfall('user-questions/request', {
    questions: [{ id: 'q', question: 'Global?' }],
    timeout: { id: 'timeout-1' },
  }, () => ({ answers: [] }))
  await hGlobal.clock.advance(DECISION_GRACE_MS)
  assert.equal(hGlobal.notifications.length, 1)
  assert.equal(hGlobal.notifications[0].dedupeKey, 'decision:global:question:timeout-1')
  assert.equal(hGlobal.notifications[0].sessionId, 'global')

  // ⑧ prepended waterfall listener runs even when a later answerer claims without next().
  const claimAgent = makeAgent('d5')
  const h8 = createPolicyHarness({
    services: createServices({ agents: new Map([['d5', claimAgent]]) }),
    beforePolicy(bus) {
      bus.on('approval/request', () => 'rejected')
      bus.on('user-questions/request', () => ({ answers: [{ id: 'q', selected: ['ok'] }] }))
    },
  })
  emitStatus(h8, claimAgent, 'running')
  const claimed = await h8.ctx.waterfall('approval/request', { agent: claimAgent, toolName: 'edit', callId: 'call-claim' }, () => 'unavailable')
  assert.equal(claimed, 'rejected')
  await h8.clock.advance(DECISION_GRACE_MS)
  assert.equal(h8.notifications.length, 1, 'prepend listener saw the request before the claiming answerer')
  assert.equal(h8.notifications[0].dedupeKey, 'decision:d5:approval:call-claim')
  const questionClaimed = await h8.ctx.waterfall('user-questions/request', {
    questions: [{ id: 'q', question: 'Allow access?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny', callId: 'call-approval-intent' } }],
    agent: claimAgent,
    wait: { callId: 'call-approval-intent' },
  }, () => ({ answers: [] }))
  assert.deepEqual(questionClaimed, { answers: [{ id: 'q', selected: ['ok'] }] })
  await h8.clock.advance(DECISION_GRACE_MS)
  assert.equal(h8.notifications.length, 2, 'the claiming question answerer still passed through next()')
  assert.equal(h8.notifications[1].dedupeKey, 'decision:d5:question:call-approval-intent')
  assert.equal(h8.notifications[1].decision.type, 'approval')
})

test('classifyLlmFailure and renderNotification enforce the sanitized payload contract', () => {
  const codeCases = [
    ['NO_ADAPTER', 'route-model'],
    ['INVALID_MODEL_X', 'route-model'],
    ['CLIENT_UPGRADE_REQUIRED', 'route-model'],
    ['AUTH', 'auth'],
    ['ACCOUNT_TOKEN_INVALID', 'auth'],
    ['QUOTA', 'quota-rate'],
    ['RATE_LIMIT', 'quota-rate'],
    ['HTTP_502', 'route-unreachable'],
    ['TIMEOUT', 'route-unreachable'],
    ['CONTEXT_WINDOW_EXCEEDED', 'context-content'],
    ['UNSUPPORTED_CONTENT', 'context-content'],
    ['SOMETHING_ELSE', 'other'],
    ['bad lower', 'other'],
    [undefined, 'other'],
  ]
  for (const [code, expected] of codeCases) {
    const result = classifyLlmFailure({ code, message: 'raw message must not leak' })
    assert.equal(result.category, expected, String(code))
    assert.equal(JSON.stringify(result).includes('raw message'), false)
  }
  assert.deepEqual(classifyLlmFailure(null), { category: 'other', code: '' })

  const expectedDelivery = {
    'task-completed': { ttl: 86_400, urgency: 'normal', short: 'done' },
    'decision-required': { ttl: 14_400, urgency: 'high', short: 'dec' },
    'task-interrupted': { ttl: 21_600, urgency: 'high', short: 'int' },
    'task-stuck': { ttl: 14_400, urgency: 'high', short: 'stk' },
    test: { ttl: 60, urgency: 'high', short: 'test' },
  }
  const longTitle = `T${'x'.repeat(80)}`
  for (const kind of Object.keys(expectedDelivery)) {
    for (const locale of ['zh', 'en']) {
      const rendered = renderNotification({
        kind,
        locale,
        sessionId: 'session-secret-id',
        sessionTitle: longTitle,
        category: 'route-unreachable',
        reasonCode: 'round-limit',
        decision: { type: 'approval', toolName: `bash${'\n'.repeat(3)}` },
        dedupeKey: `key-${kind}-${locale}`,
        now: 1_735_630_800_000,
      })
      const { payload } = rendered
      assert.equal(payload.v, 1)
      assert.equal(payload.kind, kind)
      assert.equal(payload.url, '/')
      assert.equal(payload.ts, 1_735_630_800_000)
      assert.ok(payload.title.length > 0 && payload.title.length <= 60, `${kind} ${locale} title`)
      assert.ok(payload.body.length > 0 && payload.body.length <= 160, `${kind} ${locale} body`)
      assert.match(payload.id, /^[0-9a-f]{16}$/u)
      assert.match(payload.tag, new RegExp(`^ed-${expectedDelivery[kind].short}-[A-Za-z0-9_-]{12}$`, 'u'))
      assert.equal(rendered.ttl, expectedDelivery[kind].ttl)
      assert.equal(rendered.urgency, expectedDelivery[kind].urgency)
      if (kind === 'test') assert.equal(rendered.topic, undefined)
      else {
        assert.equal(rendered.topic, payload.tag)
        assert.ok(rendered.topic.length <= 32)
      }
      assert.equal(JSON.stringify(payload).includes('session-secret-id'), false, 'plaintext never contains the session id')
      assert.equal(JSON.stringify(payload).includes('\n'), false)
      assert.equal(JSON.stringify(payload).includes('round-limit'), false, 'blocked reason code stays out of the body')
    }
  }
  const completedZh = renderNotification({ kind: 'task-completed', locale: 'zh', sessionId: 's', sessionTitle: 'My task', dedupeKey: 'k' })
  assert.equal(completedZh.payload.title, 'DSH · 任务已完成')
  assert.match(completedZh.payload.body, /My task/u)
  const completedEn = renderNotification({ kind: 'task-completed', locale: 'en', sessionId: 's', sessionTitle: 'My task', dedupeKey: 'k' })
  assert.equal(completedEn.payload.title, 'DSH · Task completed')
  assert.match(completedEn.payload.body, /My task/u)
  const stuck = renderNotification({ kind: 'task-stuck', locale: 'zh', sessionId: 's', category: 'goal-blocked', reasonCode: 'round-limit', dedupeKey: 'k' })
  assert.match(stuck.payload.body, /轮次/u)
  const decision = renderNotification({
    kind: 'decision-required',
    locale: 'en',
    sessionId: 's',
    decision: { type: 'approval', toolName: `bash${'x'.repeat(100)}` },
    dedupeKey: 'k',
  })
  assert.ok(decision.payload.body.length <= 160)
  assert.match(decision.payload.body, /Tool approval needed: bash/u)
  // Unknown kinds fall back to an interruption payload rather than leaking input.
  const fallback = renderNotification({ kind: 'nonsense', locale: 'zh', sessionId: 's', dedupeKey: 'k' })
  assert.equal(fallback.payload.kind, 'task-interrupted')
})

// ---- case 6: Service Worker route + admin push API ---------------------------

function rawResponse() {
  return {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
}

function apiResponse() {
  return rawResponse()
}

function jsonRequest(url, { method = 'GET', body, headers = {} } = {}) {
  const text = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const chunks = text === undefined ? [] : [Buffer.from(text)]
  return {
    url,
    method,
    headers: {
      ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }),
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

function createAdminHarness({
  enabled = true,
  publicHostname = 'dsh.example.com',
  credentials = createFakeCredentials(),
  services,
} = {}) {
  const bus = createFakeEventBus()
  const routes = []
  const effects = []
  const warnings = []
  const entries = [{ options: { id: 'easydsh', config: { enabled, publicHostname } } }]
  const defaultServices = {
    agents: { get: () => undefined, list: () => [], currentInitiator: () => undefined },
    jobs: { list: () => [] },
  }
  const mergedServices = services === undefined ? defaultServices : { ...defaultServices, ...services }
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    get(name) { return mergedServices[name] },
    waterfall(name, payload, next) { return next() },
    on: bus.on,
    effect(callback) { const cleanup = callback(); effects.push(cleanup); return cleanup },
    configEditor: { entries: () => entries, editRow: async () => {} },
    credentials: credentials.api,
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3080',
      register(route) { routes.push(route); return () => {} },
    },
  }
  return { ctx, routes, effects, warnings, entries, bus, credentials, services: mergedServices }
}

async function callApi(ctx, path, options = {}, peer = OWNER) {
  const res = apiResponse()
  const request = jsonRequest(`/easydsh/api${path}`, options)
  await handleApi(ctx, request, res, peer, options.apiOptions ?? {})
  let data = null
  try {
    data = JSON.parse(res.body)
  } catch {
    data = null
  }
  return { status: res.status, headers: res.headers, data, raw: res.body }
}

test('push-sw serves the root Service Worker with exact headers and methods', () => {
  const get = rawResponse()
  handleServiceWorkerRequest({ method: 'GET' }, get)
  assert.equal(get.status, 200)
  assert.equal(get.headers['content-type'], 'application/javascript; charset=utf-8')
  assert.equal(get.headers['cache-control'], 'no-cache, no-store, must-revalidate')
  assert.equal(get.headers['service-worker-allowed'], '/')
  assert.equal(get.headers['x-content-type-options'], 'nosniff')
  assert.equal(String(get.body), SW_SCRIPT)
  assert.equal(get.headers['content-length'], String(Buffer.byteLength(SW_SCRIPT)))

  const head = rawResponse()
  handleServiceWorkerRequest({ method: 'HEAD' }, head)
  assert.equal(head.status, 200)
  assert.equal(head.body, undefined)

  const post = rawResponse()
  handleServiceWorkerRequest({ method: 'POST' }, post)
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')

  assert.match(SW_SCRIPT, /self\.addEventListener\('install'/u)
  assert.match(SW_SCRIPT, /self\.skipWaiting\(\)/u)
  assert.match(SW_SCRIPT, /self\.clients\.claim\(\)/u)
  assert.match(SW_SCRIPT, /self\.addEventListener\('push'/u)
  assert.match(SW_SCRIPT, /showNotification/u)
  assert.match(SW_SCRIPT, /event\.waitUntil/u)
  assert.match(SW_SCRIPT, /self\.addEventListener\('notificationclick'/u)
  assert.match(SW_SCRIPT, /clients\.openWindow/u)
  assert.equal(SW_SCRIPT.includes("addEventListener('fetch'"), false, 'the worker never intercepts fetch')
  assert.equal(SW_SCRIPT.includes('caches'), false, 'the worker never caches responses')
  assert.equal(SW_PATH, '/sw.js')
})

test('admin apply registers the anonymous exact /sw.js route before the /easydsh/api prefix and mounts the push runtime', () => {
  const harness = createAdminHarness()
  apply(harness.ctx)
  assert.equal(harness.routes.length, 2)
  assert.equal(harness.routes[0].kind, 'exact')
  assert.equal(harness.routes[0].path, '/sw.js')
  assert.equal(harness.routes[0].auth, 'anonymous')
  assert.equal(typeof harness.routes[0].handler, 'function')
  assert.equal(harness.routes[1].kind, 'prefix')
  assert.equal(harness.routes[1].path, '/easydsh/api')
  assert.equal(harness.routes[1].auth, 'required')
  assert.equal(typeof harness.routes[1].handler, 'function')

  const swRes = rawResponse()
  harness.routes[0].handler({ method: 'GET' }, swRes)
  assert.equal(swRes.status, 200)
  assert.equal(String(swRes.body), SW_SCRIPT)

  // Disposing the push runtime effect clears timers and unregisters listeners.
  assert.ok((harness.bus.listeners.get('session/event') ?? []).length > 0)
  assert.ok((harness.bus.listeners.get('approval/request') ?? []).length > 0)
  for (const cleanup of harness.effects) {
    if (typeof cleanup === 'function') cleanup()
  }
  assert.equal((harness.bus.listeners.get('session/event') ?? []).length, 0, 'push policy listeners are disposed with the effect')
  assert.equal((harness.bus.listeners.get('approval/request') ?? []).length, 0)
  assert.doesNotThrow(() => harness.bus.emit('agent/status', { agent: makeAgent('x'), status: 'running' }))
})

test('push API is owner-only, method-checked and allows Cloudflare remote access for all four routes', async () => {
  const harness = createAdminHarness()
  const nonOwner = { principal: { kind: 'share-viewer' } }
  for (const [path, method] of [
    ['/push/status', 'GET'],
    ['/push/subscribe', 'POST'],
    ['/push/unsubscribe', 'POST'],
    ['/push/test', 'POST'],
  ]) {
    const denied = await callApi(harness.ctx, path, { method, body: {} }, nonOwner)
    assert.equal(denied.status, 403, `${method} ${path}`)
    assert.equal(denied.data.code, 'owner-only')
  }
  const wrongMethods = [
    ['/push/status', 'POST', 'GET'],
    ['/push/subscribe', 'GET', 'POST'],
    ['/push/unsubscribe', 'GET', 'POST'],
    ['/push/test', 'GET', 'POST'],
  ]
  for (const [path, method, allow] of wrongMethods) {
    const res = await callApi(harness.ctx, path, { method })
    assert.equal(res.status, 405, `${method} ${path}`)
    assert.equal(res.data.code, 'method-not-allowed')
    assert.equal(res.headers.allow, allow)
  }
  const unknown = await callApi(harness.ctx, '/push/nope', { method: 'GET' })
  assert.equal(unknown.status, 404)
  assert.equal(unknown.data.code, 'not-found')

  // viaCloudflare requests are allowed for status, subscribe, unsubscribe and test.
  const remote = { 'cf-ray': 'trace-1', host: 'dsh.example.com' }
  const status = await callApi(harness.ctx, '/push/status', { method: 'GET', headers: remote })
  assert.equal(status.status, 200)
  assert.equal(status.data.ok, true)
  const subscribe = await callApi(harness.ctx, '/push/subscribe', {
    method: 'POST',
    headers: remote,
    body: { subscription: { endpoint: 'https://web.push.apple.com/remote', keys: makeKeys() }, locale: 'zh' },
  })
  assert.equal(subscribe.status, 200)
  const unsubscribe = await callApi(harness.ctx, '/push/unsubscribe', { method: 'POST', headers: remote, body: { all: true } })
  assert.equal(unsubscribe.status, 200)
  assert.equal(unsubscribe.data.removed, 1)
})

test('push status/subscribe honor remote-disabled, storage-unsupported, VAPID invalid and credentials errors', async () => {
  // remote-disabled: status explains it, subscribe/test refuse, unsubscribe still works.
  const disabled = createAdminHarness({ enabled: false })
  const disabledStatus = await callApi(disabled.ctx, '/push/status')
  assert.equal(disabledStatus.status, 200)
  assert.equal(disabledStatus.data.remoteEnabled, false)
  assert.equal(disabledStatus.data.ready, false)
  assert.equal(disabledStatus.data.reason, 'remote-disabled')
  assert.equal(disabledStatus.data.vapidPublicKey, null)
  assert.equal(disabledStatus.data.maxSubscriptions, 20)
  assert.deepEqual(disabledStatus.data.capabilities, { canConfirmCompletion: true })
  assert.deepEqual(Object.keys(disabledStatus.data.diagnostics).sort(), ['lastAttemptAt', 'lastErrorAt', 'lastErrorCode', 'lastSuccessAt'])
  assert.equal(disabled.credentials.setCalls.length, 0, 'VAPID is not generated while remote access is disabled')
  const disabledSubscribe = await callApi(disabled.ctx, '/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: 'https://web.push.apple.com/x', keys: makeKeys() } },
  })
  assert.equal(disabledSubscribe.status, 409)
  assert.equal(disabledSubscribe.data.code, 'remote-disabled')
  const disabledTest = await callApi(disabled.ctx, '/push/test', { method: 'POST' })
  assert.equal(disabledTest.status, 409)
  assert.equal(disabledTest.data.code, 'remote-disabled')
  const disabledUnsubscribe = await callApi(disabled.ctx, '/push/unsubscribe', { method: 'POST', body: { all: true } })
  assert.equal(disabledUnsubscribe.status, 200)
  assert.equal(disabledUnsubscribe.data.removed, 0)

  // storage-unsupported: 501 on writes, status reports it without generating a key.
  const noRecords = createAdminHarness({ credentials: createFakeCredentials({ withRecordApi: false }) })
  const noRecordsStatus = await callApi(noRecords.ctx, '/push/status')
  assert.equal(noRecordsStatus.status, 200)
  assert.equal(noRecordsStatus.data.storageSupported, false)
  assert.equal(noRecordsStatus.data.ready, false)
  assert.equal(noRecordsStatus.data.reason, 'storage-unsupported')
  for (const [path, body] of [
    ['/push/subscribe', { subscription: { endpoint: 'https://web.push.apple.com/x', keys: makeKeys() } }],
    ['/push/unsubscribe', { all: true }],
    ['/push/test', undefined],
  ]) {
    const res = await callApi(noRecords.ctx, path, { method: 'POST', ...(body === undefined ? {} : { body }) })
    assert.equal(res.status, 501, path)
    assert.equal(res.data.code, 'push-storage-unsupported', path)
  }

  // vapid-invalid: status shows the reason; subscribe fails with 500 vapid-invalid; key is untouched.
  const corrupt = createAdminHarness({
    credentials: createFakeCredentials({ refs: { [VAPID_PRIVATE_KEY_REF]: 'corrupted' } }),
  })
  const corruptStatus = await callApi(corrupt.ctx, '/push/status')
  assert.equal(corruptStatus.status, 200)
  assert.equal(corruptStatus.data.ready, false)
  assert.equal(corruptStatus.data.reason, 'vapid-invalid')
  assert.equal(corruptStatus.data.vapidPublicKey, null)
  const corruptSubscribe = await callApi(corrupt.ctx, '/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: 'https://web.push.apple.com/x', keys: makeKeys() } },
  })
  assert.equal(corruptSubscribe.status, 500)
  assert.equal(corruptSubscribe.data.code, 'vapid-invalid')
  assert.equal(corrupt.credentials.setCalls.length, 0)
  assert.equal(corrupt.credentials.refs.get(VAPID_PRIVATE_KEY_REF), 'corrupted')

  // credentials I/O failure maps to 500 credentials-error.
  const ioFailure = createAdminHarness({ credentials: createFakeCredentials({ failReadRecord: true }) })
  const ioStatus = await callApi(ioFailure.ctx, '/push/status')
  assert.equal(ioStatus.status, 500)
  assert.equal(ioStatus.data.code, 'credentials-error')
  const ioTest = await callApi(ioFailure.ctx, '/push/test', { method: 'POST' })
  assert.equal(ioTest.status, 500)
  assert.equal(ioTest.data.code, 'credentials-error')
})

test('push subscribe/status validate the single boundary and keep the status response sanitized', async () => {
  const harness = createAdminHarness()
  const firstStatus = await callApi(harness.ctx, '/push/status')
  assert.equal(firstStatus.status, 200)
  assert.equal(firstStatus.data.ready, true)
  assert.equal(firstStatus.data.reason, 'ok')
  assert.equal(firstStatus.data.vapidPublicKey.length, 87)
  assert.equal(firstStatus.data.subscriptionCount, 0)
  assert.equal(harness.credentials.setCalls.length, 1, 'VAPID generated lazily on first status')
  const secondStatus = await callApi(harness.ctx, '/push/status')
  assert.equal(secondStatus.data.vapidPublicKey, firstStatus.data.vapidPublicKey)
  assert.equal(harness.credentials.setCalls.length, 1, 'VAPID reused across status calls')

  const keys = makeKeys()
  const subscribeBody = {
    subscription: { endpoint: 'https://web.push.apple.com/device-abc', keys },
    locale: 'zh-CN',
    label: '  iPhone\n 15  ',
  }
  const subscribed = await callApi(harness.ctx, '/push/subscribe', {
    method: 'POST',
    body: subscribeBody,
    headers: { 'user-agent': 'TestAgent/1.0' },
  })
  assert.equal(subscribed.status, 200)
  assert.match(subscribed.data.id, /^[0-9a-f]{16}$/u)
  assert.equal(subscribed.data.created, true)
  assert.equal(subscribed.data.subscriptionCount, 1)
  const updated = await callApi(harness.ctx, '/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: 'https://web.push.apple.com/device-abc', keys: makeKeys() }, locale: 'en', label: 'Renamed' },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.data.id, subscribed.data.id)
  assert.equal(updated.data.created, false)
  assert.equal(updated.data.subscriptionCount, 1)

  const status = await callApi(harness.ctx, '/push/status')
  assert.equal(status.data.subscriptionCount, 1)
  assert.equal(status.data.subscriptions.length, 1)
  assert.deepEqual(Object.keys(status.data.subscriptions[0]).sort(), ['createdAt', 'host', 'id', 'label', 'locale', 'updatedAt'])
  assert.equal(status.data.subscriptions[0].host, 'web.push.apple.com')
  assert.equal(status.data.subscriptions[0].label, 'Renamed')
  assert.equal(status.data.subscriptions[0].locale, 'en')
  const statusText = JSON.stringify(status.data)
  assert.equal(statusText.includes('device-abc'), false, 'status never echoes the endpoint')
  assert.equal(statusText.includes(keys.p256dh), false, 'status never echoes p256dh')
  assert.equal(statusText.includes(keys.auth), false, 'status never echoes auth')
  assert.equal(statusText.includes(harness.credentials.refs.get(VAPID_PRIVATE_KEY_REF)), false, 'status never echoes the VAPID private key')
  assert.equal(statusText.includes('vapid t='), false, 'status never echoes a JWT')

  const invalidCases = [
    ['raw invalid json', { body: '{not json' }, 400, 'invalid-json'],
    ['wrong content type', { body: '{}', headers: { 'content-type': 'text/plain' } }, 415, 'unsupported-media-type'],
    ['oversized body', { body: '{}', headers: { 'content-length': String(64 * 1024 + 1) } }, 413, 'body-too-large'],
    ['ssrf endpoint', { body: { subscription: { endpoint: 'https://evil.example.com/x', keys } } }, 400, 'invalid-endpoint'],
    ['http endpoint', { body: { subscription: { endpoint: 'http://web.push.apple.com/x', keys } } }, 400, 'invalid-endpoint'],
    ['ip endpoint', { body: { subscription: { endpoint: 'https://127.0.0.1/x', keys } } }, 400, 'invalid-endpoint'],
    ['userinfo endpoint', { body: { subscription: { endpoint: 'https://user:pass@web.push.apple.com/x', keys } } }, 400, 'invalid-endpoint'],
    ['missing subscription', { body: {} }, 400, 'invalid-subscription'],
    ['bad p256dh', { body: { subscription: { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'bad', auth: keys.auth } } } }, 400, 'invalid-subscription-key'],
    ['bad auth', { body: { subscription: { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: keys.p256dh, auth: 'bad' } } } }, 400, 'invalid-subscription-key'],
  ]
  for (const [label, options, statusCode, code] of invalidCases) {
    const res = await callApi(harness.ctx, '/push/subscribe', { method: 'POST', ...options })
    assert.equal(res.status, statusCode, label)
    assert.equal(res.data.code, code, label)
  }
  const invalidUnsubscribes = [
    ['raw invalid json', { body: '{not json' }, 400, 'invalid-json'],
    ['missing target', { body: {} }, 400, 'invalid-unsubscribe'],
    ['bad id', { body: { id: 'nope' } }, 400, 'invalid-unsubscribe'],
    ['uppercase id', { body: { id: '0123456789ABCDEF' } }, 400, 'invalid-unsubscribe'],
    ['bad endpoint', { body: { endpoint: 'https://evil.example.com/x' } }, 400, 'invalid-unsubscribe'],
  ]
  for (const [label, options, statusCode, code] of invalidUnsubscribes) {
    const res = await callApi(harness.ctx, '/push/unsubscribe', { method: 'POST', ...options })
    assert.equal(res.status, statusCode, label)
    assert.equal(res.data.code, code, label)
  }
  const badTestId = await callApi(harness.ctx, '/push/test', { method: 'POST', body: { id: 'bad' } })
  assert.equal(badTestId.status, 400)
  assert.equal(badTestId.data.code, 'invalid-subscription-id')
  const badTestJson = await callApi(harness.ctx, '/push/test', { method: 'POST', body: '{bad' })
  assert.equal(badTestJson.status, 400)
  assert.equal(badTestJson.data.code, 'invalid-json')

  const byId = await callApi(harness.ctx, '/push/unsubscribe', { method: 'POST', body: { id: subscribed.data.id } })
  assert.equal(byId.status, 200)
  assert.equal(byId.data.removed, 1)
  assert.equal(byId.data.subscriptionCount, 0)

  // Subscription cap at the HTTP boundary.
  for (let index = 0; index < MAX_SUBSCRIPTIONS; index += 1) {
    const res = await callApi(harness.ctx, '/push/subscribe', {
      method: 'POST',
      body: { subscription: { endpoint: `https://web.push.apple.com/cap-${index}`, keys: makeKeys() }, locale: 'zh' },
    })
    assert.equal(res.status, 200, `subscribe ${index}`)
  }
  const overflow = await callApi(harness.ctx, '/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: 'https://web.push.apple.com/cap-overflow', keys: makeKeys() }, locale: 'zh' },
  })
  assert.equal(overflow.status, 409)
  assert.equal(overflow.data.code, 'subscription-limit-reached')
  const unsubscribeByEndpoint = await callApi(harness.ctx, '/push/unsubscribe', {
    method: 'POST',
    body: { endpoint: 'https://web.push.apple.com/cap-0' },
  })
  assert.equal(unsubscribeByEndpoint.status, 200)
  assert.equal(unsubscribeByEndpoint.data.removed, 1)
  const unsubscribeAll = await callApi(harness.ctx, '/push/unsubscribe', { method: 'POST', body: { all: true } })
  assert.equal(unsubscribeAll.status, 200)
  assert.equal(unsubscribeAll.data.removed, MAX_SUBSCRIPTIONS - 1)
  assert.equal(unsubscribeAll.data.subscriptionCount, 0)
})

test('push test endpoint delivers to a local fake push server, prunes 410 and rate-limits repeats', async () => {
  const hits = []
  await withPushServer((req, res) => {
    req.resume()
    req.on('end', () => {
      hits.push(req.url)
      if (req.url === '/gone') {
        res.writeHead(410)
        res.end()
        return
      }
      res.writeHead(201)
      res.end()
    })
  }, async (origin) => {
    const credentials = createFakeCredentials()
    const harness = createAdminHarness({ credentials })
    const apiOptions = { allowLoopbackEndpointsForTest: true }
    const ok = await callApi(harness.ctx, '/push/subscribe', {
      method: 'POST',
      body: { subscription: { endpoint: `${origin}/ok`, keys: makeKeys() }, locale: 'zh' },
      apiOptions,
    })
    assert.equal(ok.status, 200)
    const gone = await callApi(harness.ctx, '/push/subscribe', {
      method: 'POST',
      body: { subscription: { endpoint: `${origin}/gone`, keys: makeKeys() }, locale: 'en' },
      apiOptions,
    })
    assert.equal(gone.status, 200)

    const sent = await callApi(harness.ctx, '/push/test', { method: 'POST', apiOptions })
    assert.equal(sent.status, 200)
    assert.equal(sent.data.ok, true)
    assert.equal(sent.data.attempted, 2)
    assert.equal(sent.data.delivered, 1)
    assert.equal(sent.data.pruned, 1)
    assert.equal(sent.data.failed, 0)
    assert.equal(sent.data.lastErrorCode, 'subscription-gone')
    assert.deepEqual(hits.sort(), ['/gone', '/ok'])
    const status = await callApi(harness.ctx, '/push/status', { apiOptions })
    assert.equal(status.data.subscriptionCount, 1)
    assert.equal(status.data.diagnostics.lastSuccessAt !== null, true)

    const limited = await callApi(harness.ctx, '/push/test', { method: 'POST', apiOptions })
    assert.equal(limited.status, 429)
    assert.equal(limited.data.code, 'rate-limited')

    // Removing the last subscription makes /push/test return 404 no-subscriptions.
    await callApi(harness.ctx, '/push/unsubscribe', { method: 'POST', body: { all: true }, apiOptions })
    const noSubs = await callApi(harness.ctx, '/push/test', { method: 'POST', apiOptions })
    assert.equal(noSubs.status, 404)
    assert.equal(noSubs.data.code, 'no-subscriptions')
  })
})

test('push-store serializes an empty write (modifyRecord + deleteRecord) ahead of a concurrent subscribe and still deletes empty records', async () => {
  let deleteCalls = 0
  let deleteStartedResolve
  const deleteStarted = new Promise((resolve) => { deleteStartedResolve = resolve })
  let releaseDeleteResolve
  const releaseDelete = new Promise((resolve) => { releaseDeleteResolve = resolve })
  const records = new Map()
  const initial = makeSubscription('https://web.push.apple.com/initial')
  records.set(PUSH_SUBSCRIPTIONS_RECORD_KEY, subscriptionRecord([initial]))
  const api = {
    async resolve() { return undefined },
    async describe() { return { configured: false, writable: true } },
    async set() {},
    async unset() {},
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, mutate) {
      const current = records.get(key)
      const next = await mutate(current)
      if (next === undefined) return current
      records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      deleteCalls += 1
      deleteStartedResolve()
      await releaseDelete
      records.delete(key)
    },
  }
  const store = createPushStore({ credentials: api })

  // Start the empty transition; its deleteRecord is gated mid-flight.
  const unsubscribing = store.unsubscribe({ all: true })
  await deleteStarted
  const nextSubscription = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/new-after-empty', keys: makeKeys() },
    locale: 'en',
  })
  // A concurrent subscribe must queue behind the whole modifyRecord +
  // deleteRecord critical section instead of writing before the delete lands.
  const subscribing = store.subscribe(nextSubscription)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    records.get(PUSH_SUBSCRIPTIONS_RECORD_KEY).payload.subscriptions.length,
    1,
    'the concurrent subscribe has not written while the empty-write delete is pending',
  )
  releaseDeleteResolve()
  const [unsubscribeResult, subscribeResult] = await Promise.all([unsubscribing, subscribing])
  assert.equal(unsubscribeResult.removed, 1)
  assert.equal(unsubscribeResult.subscriptionCount, 0)
  assert.equal(subscribeResult.created, true)
  assert.equal(subscribeResult.subscriptionCount, 1)
  assert.equal(deleteCalls, 1, 'clearing to zero still calls deleteRecord')
  const finalSubscriptions = await store.listSubscriptions()
  assert.deepEqual(finalSubscriptions.map((entry) => entry.id), [nextSubscription.id])
  assert.equal(finalSubscriptions[0].endpoint, 'https://web.push.apple.com/new-after-empty')

  // An empty-state write also still calls deleteRecord.
  const emptyResult = await store.unsubscribe({ all: true })
  assert.equal(emptyResult.removed, 1)
  assert.equal(deleteCalls, 2, 'the second empty transition calls deleteRecord again')
  assert.equal(records.has(PUSH_SUBSCRIPTIONS_RECORD_KEY), false)

  // Concurrent subscribes on an empty store serialize and retain both devices.
  const first = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/concurrent-a', keys: makeKeys() },
    locale: 'zh',
  })
  const second = parseSubscribePayload({
    subscription: { endpoint: 'https://web.push.apple.com/concurrent-b', keys: makeKeys() },
    locale: 'zh',
  })
  const [firstResult, secondResult] = await Promise.all([store.subscribe(first), store.subscribe(second)])
  assert.equal(firstResult.subscriptionCount, 1)
  assert.equal(secondResult.subscriptionCount, 2)
  assert.deepEqual(
    (await store.listSubscriptions()).map((entry) => entry.id).sort(),
    [first.id, second.id].sort(),
  )
})

