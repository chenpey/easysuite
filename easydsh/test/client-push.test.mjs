import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  CONFIG_URL,
  PUSH_STATUS_URL,
  PUSH_SUBSCRIBE_URL,
  PUSH_TEST_URL,
  PUSH_UNSUBSCRIBE_URL,
  createFakeDom,
  findAllElements,
  findElement,
  hostnameInput,
  jsonResponse,
  loadClient,
  mountSettings,
  noticeOf,
  noticesOf,
  serverState,
  stubReact,
} from '../test-support/client-harness.mjs'

// ---- push notifications settings section (case 7) ---------------------------

const PUSH_KEY_BYTES = Buffer.from(Array.from({ length: 65 }, (_, index) => (index + 1) % 256))
const PUSH_KEY_B64 = PUSH_KEY_BYTES.toString('base64url')

function pushReadyStatus(overrides = {}) {
  return {
    ok: true,
    remoteEnabled: true,
    publicHostname: 'dsh.example.com',
    storageSupported: true,
    ready: true,
    reason: 'ok',
    vapidPublicKey: PUSH_KEY_B64,
    subscriptionCount: 0,
    maxSubscriptions: 20,
    subscriptions: [],
    capabilities: { canConfirmCompletion: true },
    diagnostics: { lastAttemptAt: null, lastSuccessAt: null, lastErrorCode: null, lastErrorAt: null },
    ...overrides,
  }
}

function createBrowserStubs({
  permission = 'default',
  requestResult = 'granted',
  existingSubscription = null,
  registerError = null,
  language = 'zh-CN',
  userAgent = 'Mozilla/5.0 (Macintosh)',
  standalone = undefined,
  getRegistration,
} = {}) {
  const events = []
  const storage = new Map()
  const registerCalls = []
  const subscribeCalls = []
  const unsubscribeCalls = []
  const state = { current: existingSubscription }
  const makeSubscription = (endpoint, applicationServerKey) => {
    const subscription = {
      endpoint,
      options: { applicationServerKey },
      toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'p256dh-value', auth: 'auth-value' } } },
      async unsubscribe() {
        events.push('unsubscribe')
        unsubscribeCalls.push(endpoint)
        subscription.unsubscribed = true
        return true
      },
    }
    return subscription
  }
  const registration = {
    pushManager: {
      async getSubscription() { return state.current },
      async subscribe(options) {
        events.push('subscribe')
        subscribeCalls.push(options)
        state.current = makeSubscription('https://web.push.apple.com/device-new', options.applicationServerKey)
        return state.current
      },
    },
  }
  const navigator = {
    language,
    userAgent,
    ...(standalone === undefined ? {} : { standalone }),
    serviceWorker: {
      async register(url, options) {
        events.push('register')
        registerCalls.push({ url, options })
        if (registerError !== null) throw registerError
        return registration
      },
      async getRegistration() {
        if (typeof getRegistration === 'function') return getRegistration()
        return registration
      },
    },
  }
  const Notification = {
    permission,
    async requestPermission() {
      events.push('permission')
      return requestResult
    },
  }
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: (key) => { storage.delete(key) },
  }
  const document = createFakeDom()
  return {
    events,
    storage,
    registerCalls,
    subscribeCalls,
    unsubscribeCalls,
    navigator,
    Notification,
    localStorage,
    document,
    registration,
    makeSubscription,
    get current() { return state.current },
    set current(value) { state.current = value },
  }
}

function pushButton(page, id) {
  return findElement(page.tree, (node) => node.type === 'button' && node.props?.id === id)
}

function pushHint(page, id) {
  return findElement(page.tree, (node) => node.props?.id === id)
}

test('the push section loads after the CONFIG GET, stays usable on a Cloudflare read-only page and keeps failures inside the section', async () => {
  const stubs = createBrowserStubs()
  const page = await mountSettings(serverState({ canSave: false }), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => {
      if (url === PUSH_STATUS_URL) return jsonResponse(pushReadyStatus())
      return jsonResponse({ ok: false, error: 'unexpected' }, 400)
    },
  })
  const zh = page.dictionaries.zh
  assert.equal(page.fetchCalls[0].url, CONFIG_URL, 'CONFIG GET stays the first request')
  const statusCalls = page.fetchCalls.filter((call) => call.url === PUSH_STATUS_URL)
  assert.equal(statusCalls.length, 1)
  assert.equal(statusCalls[0].method, 'GET')
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-readonly'), 'remote page is read-only')
  const enable = pushButton(page, 'cfr-push-enable')
  assert.ok(enable, 'push section renders the enable button on a read-only remote page')
  assert.equal(enable.props.disabled, false, 'readOnly never disables push actions')
  assert.equal(enable.props.children, zh.pushEnable)
  assert.equal(pushHint(page, 'cfr-push-unready'), undefined)
  assert.match(String(pushHint(page, 'cfr-push-android')?.props.children), /Android.*Chrome/u)
  assert.match(String(pushHint(page, 'cfr-push-ios-guide')?.props.children), /iPhone \/ iPad.*添加到主屏幕/u)
  assert.match(page.dictionaries.en.pushAndroidHint, /Android.*Chrome/u)
  assert.match(page.dictionaries.en.pushIosGuide, /iPhone \/ iPad.*16\.4/u)
  assert.match(String(pushHint(page, 'cfr-push-auth')?.props.children), /需在要接收通知的本机完成授权.*不能从电脑端或其他设备远程替代开启/u)
  assert.match(page.dictionaries.en.pushAuthHint, /Authorization must be granted on the device that receives notifications.*cannot be enabled or authorized from your computer or another device/u)

  const failing = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => {
      if (url === PUSH_STATUS_URL) return jsonResponse({ ok: false, code: 'internal', error: 'server exploded' }, 500)
      return jsonResponse({ ok: false, error: 'unexpected' }, 400)
    },
  })
  assert.deepEqual(noticesOf(failing), [], 'push status failure never creates a page-level notice')
  const errorHint = pushHint(failing, 'cfr-push-error')
  assert.ok(errorHint)
  assert.match(String(errorHint.props.children), /server exploded/u)
  assert.ok(hostnameInput(failing), 'configuration form stays intact')
})

test('push section renders desktop, insecure-context, iOS non-standalone and unsupported branches', async () => {
  const base = {
    useDictionary: true,
    locale: 'zh',
    pushResponse: async (url) => (url === PUSH_STATUS_URL ? jsonResponse(pushReadyStatus()) : jsonResponse({ ok: false }, 400)),
  }
  const desktopStubs = createBrowserStubs()
  const desktop = await mountSettings(serverState(), {
    ...base,
    navigator: desktopStubs.navigator,
    Notification: desktopStubs.Notification,
    localStorage: desktopStubs.localStorage,
    document: desktopStubs.document,
    window: { dshDesktop: true, PushManager: function PushManager() {}, isSecureContext: true },
  })
  assert.match(String(pushHint(desktop, 'cfr-push-desktop')?.props.children), /浏览器/u)
  assert.ok(pushHint(desktop, 'cfr-push-auth'), 'authorization guidance stays visible on the desktop shell hint branch')
  assert.ok(pushHint(desktop, 'cfr-push-android'), 'platform guidance stays visible on the desktop shell hint branch')
  assert.ok(pushHint(desktop, 'cfr-push-ios-guide'))
  assert.equal(pushButton(desktop, 'cfr-push-enable'), undefined)

  const insecureStubs = createBrowserStubs()
  const insecure = await mountSettings(serverState({ publicHostname: 'dsh.example.com' }), {
    ...base,
    navigator: insecureStubs.navigator,
    Notification: insecureStubs.Notification,
    localStorage: insecureStubs.localStorage,
    document: insecureStubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: false },
  })
  assert.match(String(pushHint(insecure, 'cfr-push-insecure')?.props.children), /https:\/\/dsh\.example\.com/u)

  const iosStubs = createBrowserStubs({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    standalone: false,
  })
  const ios = await mountSettings(serverState(), {
    ...base,
    navigator: iosStubs.navigator,
    Notification: iosStubs.Notification,
    localStorage: iosStubs.localStorage,
    document: iosStubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
  })
  assert.match(String(pushHint(ios, 'cfr-push-ios-install')?.props.children), /添加到主屏幕/u)
  assert.equal(pushButton(ios, 'cfr-push-enable'), undefined)

  const iosStandaloneStubs = createBrowserStubs({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
    standalone: true,
  })
  const iosStandalone = await mountSettings(serverState(), {
    ...base,
    navigator: iosStandaloneStubs.navigator,
    Notification: iosStandaloneStubs.Notification,
    localStorage: iosStandaloneStubs.localStorage,
    document: iosStandaloneStubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
  })
  assert.equal(pushHint(iosStandalone, 'cfr-push-ios-install'), undefined)
  assert.ok(pushButton(iosStandalone, 'cfr-push-enable'))

  const unsupported = await mountSettings(serverState(), { useDictionary: true, locale: 'zh', pushResponse: base.pushResponse })
  assert.ok(pushHint(unsupported, 'cfr-push-unsupported'))
})

test('enabling push requests permission before any fetch, registers /sw.js, reconciles the key and posts the subscription', async () => {
  const stubs = createBrowserStubs()
  const page = await mountSettings(serverState({ canSave: false }), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url, method, body) => {
      if (url === PUSH_STATUS_URL) return jsonResponse(pushReadyStatus())
      if (url === PUSH_SUBSCRIBE_URL) {
        stubs.events.push('fetch-subscribe')
        return jsonResponse({ ok: true, id: '0123456789abcdef', created: true, subscriptionCount: 1 })
      }
      return jsonResponse({ ok: false, error: 'unexpected' }, 400)
    },
  })
  const fetchCountBeforeClick = page.fetchCalls.length
  pushButton(page, 'cfr-push-enable').props.onClick()
  await page.settle()
  assert.deepEqual(stubs.events, ['permission', 'register', 'subscribe', 'fetch-subscribe'], 'user gesture order is preserved')
  assert.equal(stubs.registerCalls[0].url, '/sw.js')
  assert.equal(stubs.registerCalls[0].options.scope, '/')
  const subscribeOptions = stubs.subscribeCalls[0]
  assert.equal(subscribeOptions.userVisibleOnly, true)
  assert.deepEqual(Array.from(subscribeOptions.applicationServerKey), Array.from(PUSH_KEY_BYTES))
  const subscribePosts = page.fetchCalls.filter((call) => call.url === PUSH_SUBSCRIBE_URL)
  assert.equal(subscribePosts.length, 1)
  assert.equal(subscribePosts[0].method, 'POST')
  assert.equal(subscribePosts[0].credentials, 'same-origin')
  assert.deepEqual(subscribePosts[0].body, {
    subscription: { endpoint: 'https://web.push.apple.com/device-new', keys: { p256dh: 'p256dh-value', auth: 'auth-value' } },
    locale: 'zh',
  })
  assert.ok(page.fetchCalls.length > fetchCountBeforeClick)
  // Permission happened before the subscribe POST: no POST precedes the permission event.
  assert.equal(page.fetchCalls.slice(fetchCountBeforeClick).filter((call) => call.method === 'POST')[0].url, PUSH_SUBSCRIBE_URL)
  assert.equal(stubs.localStorage.getItem('easydsh.push.lastEndpoint'), 'https://web.push.apple.com/device-new')
  const notice = noticeOf(page)
  assert.equal(notice.props.children, page.dictionaries.zh.pushEnabledDone)
  assert.ok(pushHint(page, 'cfr-push-local'))
  assert.ok(pushButton(page, 'cfr-push-test'))
  assert.ok(pushButton(page, 'cfr-push-disable'))
})

test('enabling push handles matching/mismatched existing keys, denied permission and Cloudflare Access SecurityError', async () => {
  // Matching existing key: reuse the subscription without unsubscribe/subscribe.
  const matching = createBrowserStubs()
  matching.current = matching.makeSubscription('https://web.push.apple.com/existing', new Uint8Array(PUSH_KEY_BYTES))
  const matchingPage = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: matching.navigator,
    Notification: matching.Notification,
    localStorage: matching.localStorage,
    document: matching.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => {
      if (url === PUSH_STATUS_URL) return jsonResponse(pushReadyStatus())
      if (url === PUSH_SUBSCRIBE_URL) return jsonResponse({ ok: true, id: '0123456789abcdef', created: false, subscriptionCount: 1 })
      return jsonResponse({ ok: false }, 400)
    },
  })
  pushButton(matchingPage, 'cfr-push-enable').props.onClick()
  await matchingPage.settle()
  assert.equal(matching.unsubscribeCalls.length, 0)
  assert.equal(matching.subscribeCalls.length, 0)
  assert.deepEqual(matching.events, ['permission', 'register'])
  assert.equal(matchingPage.fetchCalls.filter((call) => call.url === PUSH_SUBSCRIBE_URL).length, 1)

  // Mismatched key: unsubscribe the stale subscription, then subscribe with the server key.
  const mismatch = createBrowserStubs()
  const otherKey = new Uint8Array(PUSH_KEY_BYTES)
  otherKey[64] ^= 0xff
  mismatch.current = mismatch.makeSubscription('https://web.push.apple.com/old-key', otherKey)
  const mismatchPage = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: mismatch.navigator,
    Notification: mismatch.Notification,
    localStorage: mismatch.localStorage,
    document: mismatch.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => {
      if (url === PUSH_STATUS_URL) return jsonResponse(pushReadyStatus())
      if (url === PUSH_SUBSCRIBE_URL) return jsonResponse({ ok: true, id: '0123456789abcdef', created: true, subscriptionCount: 1 })
      return jsonResponse({ ok: false }, 400)
    },
  })
  pushButton(mismatchPage, 'cfr-push-enable').props.onClick()
  await mismatchPage.settle()
  assert.deepEqual(mismatch.unsubscribeCalls, ['https://web.push.apple.com/old-key'])
  assert.equal(mismatch.subscribeCalls.length, 1)
  assert.deepEqual(mismatch.events, ['permission', 'register', 'unsubscribe', 'subscribe'])

  // Denied permission: no SW registration, no subscribe POST.
  const denied = createBrowserStubs({ requestResult: 'denied' })
  const deniedPage = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: denied.navigator,
    Notification: denied.Notification,
    localStorage: denied.localStorage,
    document: denied.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => (url === PUSH_STATUS_URL ? jsonResponse(pushReadyStatus()) : jsonResponse({ ok: false }, 400)),
  })
  pushButton(deniedPage, 'cfr-push-enable').props.onClick()
  await deniedPage.settle()
  assert.deepEqual(denied.events, ['permission'])
  assert.equal(noticeOf(deniedPage).props.children, deniedPage.dictionaries.zh.pushPermissionDeniedResult)
  assert.equal(deniedPage.fetchCalls.filter((call) => call.url === PUSH_SUBSCRIBE_URL).length, 0)

  // SecurityError from register('/sw.js') (expired Access session redirect) shows the reload hint.
  const securityError = Object.assign(new Error('redirect'), { name: 'SecurityError' })
  const blocked = createBrowserStubs({ registerError: securityError })
  const blockedPage = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: blocked.navigator,
    Notification: blocked.Notification,
    localStorage: blocked.localStorage,
    document: blocked.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => (url === PUSH_STATUS_URL ? jsonResponse(pushReadyStatus()) : jsonResponse({ ok: false }, 400)),
  })
  pushButton(blockedPage, 'cfr-push-enable').props.onClick()
  await blockedPage.settle()
  assert.equal(noticeOf(blockedPage).props.children, blockedPage.dictionaries.zh.pushSwSecurityError)
  assert.equal(blockedPage.fetchCalls.filter((call) => call.url === PUSH_SUBSCRIBE_URL).length, 0)

  // Denied permission hides the enable button and explains how to restore it.
  const permissionDenied = createBrowserStubs({ permission: 'denied' })
  const deniedSection = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: permissionDenied.navigator,
    Notification: permissionDenied.Notification,
    localStorage: permissionDenied.localStorage,
    document: permissionDenied.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => (url === PUSH_STATUS_URL ? jsonResponse(pushReadyStatus()) : jsonResponse({ ok: false }, 400)),
  })
  assert.ok(pushHint(deniedSection, 'cfr-push-denied'))
  assert.equal(pushButton(deniedSection, 'cfr-push-enable'), undefined)
})

test('test push, device removal and disabling push update the section and post the right payloads', async () => {
  const stubs = createBrowserStubs({ permission: 'granted' })
  stubs.current = stubs.makeSubscription('https://web.push.apple.com/local-device', new Uint8Array(PUSH_KEY_BYTES))
  stubs.localStorage.setItem('easydsh.push.lastEndpoint', 'https://web.push.apple.com/local-device')
  let testStatus = 200
  const status = pushReadyStatus({
    subscriptionCount: 1,
    subscriptions: [{ id: '0123456789abcdef', host: 'web.push.apple.com', label: 'iPhone', locale: 'zh', createdAt: 1, updatedAt: 1 }],
  })
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url, method, body) => {
      if (url === PUSH_STATUS_URL) return jsonResponse(status)
      if (url === PUSH_TEST_URL) {
        if (testStatus === 429) return jsonResponse({ ok: false, code: 'rate-limited', error: 'slow down' }, 429)
        if (testStatus === 404) return jsonResponse({ ok: false, code: 'no-subscriptions', error: 'none' }, 404)
        return jsonResponse({ ok: true, attempted: 1, delivered: 1, pruned: 0, failed: 0, lastErrorCode: null })
      }
      if (url === PUSH_UNSUBSCRIBE_URL) return jsonResponse({ ok: true, removed: 1, subscriptionCount: 0 })
      return jsonResponse({ ok: false }, 400)
    },
  })
  const zh = page.dictionaries.zh
  assert.ok(pushHint(page, 'cfr-push-local'))
  assert.ok(pushButton(page, 'cfr-push-test'))
  assert.ok(pushButton(page, 'cfr-push-disable'))
  const deviceRow = findElement(page.tree, (node) => node.props?.className === 'cfr-push-device')
  assert.ok(deviceRow)
  assert.match(String(findElement(deviceRow, (node) => node.props?.className === 'cfr-push-device-label').props.children), /iPhone/u)

  // Send a test notification.
  pushButton(page, 'cfr-push-test').props.onClick()
  await page.settle()
  const testPosts = page.fetchCalls.filter((call) => call.url === PUSH_TEST_URL)
  assert.equal(testPosts.length, 1)
  assert.equal(testPosts[0].method, 'POST')
  assert.deepEqual(testPosts[0].body, {})
  assert.match(String(noticeOf(page).props.children), /成功 1/u)
  // Rate-limited and no-subscriptions answers map to localized notices.
  testStatus = 429
  pushButton(page, 'cfr-push-test').props.onClick()
  await page.settle()
  assert.equal(noticeOf(page).props.children, zh.pushRateLimited)
  testStatus = 404
  pushButton(page, 'cfr-push-test').props.onClick()
  await page.settle()
  assert.equal(noticeOf(page).props.children, zh.pushTestNone)
  testStatus = 200

  // Remove one device from the list.
  const removeButton = findElement(deviceRow, (node) => node.type === 'button')
  removeButton.props.onClick()
  await page.settle()
  const removePosts = page.fetchCalls.filter((call) => call.url === PUSH_UNSUBSCRIBE_URL)
  assert.equal(removePosts.length, 1)
  assert.deepEqual(removePosts[0].body, { id: '0123456789abcdef' })
  assert.equal(noticeOf(page).props.children, zh.pushDeviceRemoved)

  // Disable this device: unsubscribe locally then post the endpoint.
  pushButton(page, 'cfr-push-disable').props.onClick()
  await page.settle()
  assert.deepEqual(stubs.unsubscribeCalls, ['https://web.push.apple.com/local-device'])
  const disablePosts = page.fetchCalls.filter((call) => call.url === PUSH_UNSUBSCRIBE_URL)
  assert.equal(disablePosts.length, 2)
  assert.deepEqual(disablePosts[1].body, { endpoint: 'https://web.push.apple.com/local-device' })
  assert.equal(noticeOf(page).props.children, zh.pushDisabledDone)
})

test('the settings page guides a lost local subscription and shows the degraded completion hint', async () => {
  const stubs = createBrowserStubs({ permission: 'granted' })
  stubs.localStorage.setItem('easydsh.push.subscriptionLost', '1')
  stubs.localStorage.setItem('easydsh.push.lastEndpoint', 'https://web.push.apple.com/lost')
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url) => (url === PUSH_STATUS_URL
      ? jsonResponse(pushReadyStatus({ capabilities: { canConfirmCompletion: false } }))
      : jsonResponse({ ok: false }, 400)),
  })
  assert.ok(pushHint(page, 'cfr-push-lost'))
  assert.equal(pushHint(page, 'cfr-push-lost').props.children, page.dictionaries.zh.pushSubscriptionLost)
  assert.ok(pushHint(page, 'cfr-push-degraded'))
  assert.ok(pushButton(page, 'cfr-push-enable'))
})

test('foreground reconciliation silently re-posts a changed endpoint, throttles visibility checks and flags a lost subscription', async () => {
  const stubs = createBrowserStubs({ permission: 'granted' })
  stubs.current = stubs.makeSubscription('https://web.push.apple.com/new-endpoint', new Uint8Array(PUSH_KEY_BYTES))
  stubs.localStorage.setItem('easydsh.push.lastEndpoint', 'https://web.push.apple.com/old-endpoint')
  const calls = []
  let clock = 1_000_000
  const clockDate = { now: () => clock }
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    return jsonResponse({ ok: true, id: '0123456789abcdef', created: false, subscriptionCount: 1 })
  }
  const { plugin } = await loadClient(stubReact(), fetchImpl, {
    window: { isSecureContext: true, PushManager: function PushManager() {} },
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    Date: clockDate,
  })
  plugin.apply({
    effect(callback) { callback() },
    locale: { register() {} },
    slots: { inject() {}, register() { return () => {} } },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, PUSH_SUBSCRIBE_URL)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].body.subscription.endpoint, 'https://web.push.apple.com/new-endpoint')
  assert.equal(calls[0].body.locale, 'zh')
  assert.equal(stubs.localStorage.getItem('easydsh.push.lastEndpoint'), 'https://web.push.apple.com/new-endpoint')

  // Visibility changes within ten minutes are throttled.
  stubs.current = stubs.makeSubscription('https://web.push.apple.com/third-endpoint', new Uint8Array(PUSH_KEY_BYTES))
  stubs.document.dispatch('visibilitychange')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1, 'reconciliation is throttled to ten minutes')
  clock += 10 * 60 * 1000 + 1
  stubs.document.dispatch('visibilitychange')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.subscription.endpoint, 'https://web.push.apple.com/third-endpoint')

  // A missing subscription with a recorded endpoint sets the lost marker.
  const lost = createBrowserStubs({ permission: 'granted', existingSubscription: null })
  lost.localStorage.setItem('easydsh.push.lastEndpoint', 'https://web.push.apple.com/lost')
  const lostFetch = async () => jsonResponse({ ok: true })
  const lostClient = await loadClient(stubReact(), lostFetch, {
    window: { isSecureContext: true, PushManager: function PushManager() {} },
    navigator: lost.navigator,
    Notification: lost.Notification,
    localStorage: lost.localStorage,
    document: lost.document,
  })
  lostClient.plugin.apply({
    effect(callback) { callback() },
    locale: { register() {} },
    slots: { inject() {}, register() { return () => {} } },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(lost.localStorage.getItem('easydsh.push.subscriptionLost'), '1')
})

function deviceIdOf(endpoint) {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 16)
}

function fakeSubtleCrypto() {
  return {
    subtle: {
      async digest(algorithm, data) {
        assert.equal(algorithm, 'SHA-256')
        return createHash('sha256').update(Buffer.from(data)).digest()
      },
    },
  }
}

class FakeTextEncoder {
  encode(value) {
    return Buffer.from(String(value), 'utf8')
  }
}

function pushDeviceRows(page) {
  return findAllElements(page.tree, (node) => node.props?.className === 'cfr-push-device').map((row) => ({
    label: String(findElement(row, (node) => node.props?.className === 'cfr-push-device-label')?.props.children ?? ''),
    button: findElement(row, (node) => node.type === 'button'),
  }))
}

test('removing the local device from the list unsubscribes locally, clears markers and returns to the unsubscribed state', async () => {
  const localEndpoint = 'https://web.push.apple.com/local-device'
  const localId = deviceIdOf(localEndpoint)
  const otherId = localId === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef'
  const stubs = createBrowserStubs({ permission: 'granted' })
  stubs.current = stubs.makeSubscription(localEndpoint, new Uint8Array(PUSH_KEY_BYTES))
  stubs.localStorage.setItem('easydsh.push.lastEndpoint', localEndpoint)
  stubs.localStorage.setItem('easydsh.push.subscriptionLost', '1')
  let statusSubscriptions = [
    { id: localId, host: 'web.push.apple.com', label: 'This iPhone', locale: 'zh', createdAt: 1, updatedAt: 1 },
    { id: otherId, host: 'fcm.googleapis.com', label: 'Other Android', locale: 'en', createdAt: 1, updatedAt: 1 },
  ]
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    crypto: fakeSubtleCrypto(),
    TextEncoder: FakeTextEncoder,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url, method, body) => {
      if (url === PUSH_STATUS_URL) {
        return jsonResponse(pushReadyStatus({
          subscriptionCount: statusSubscriptions.length,
          subscriptions: statusSubscriptions,
        }))
      }
      if (url === PUSH_UNSUBSCRIBE_URL) {
        statusSubscriptions = statusSubscriptions.filter((entry) => entry.id !== body.id)
        return jsonResponse({ ok: true, removed: 1, subscriptionCount: statusSubscriptions.length })
      }
      return jsonResponse({ ok: false }, 400)
    },
  })
  const zh = page.dictionaries.zh
  assert.ok(pushHint(page, 'cfr-push-local'), 'local subscription starts subscribed')
  assert.equal(pushDeviceRows(page).length, 2)

  const localRow = pushDeviceRows(page).find((row) => row.label.includes('This iPhone'))
  assert.ok(localRow, 'local device row is rendered')
  localRow.button.props.onClick()
  await page.settle()

  const posts = page.fetchCalls.filter((call) => call.url === PUSH_UNSUBSCRIBE_URL)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { id: localId })
  assert.deepEqual(stubs.unsubscribeCalls, [localEndpoint], 'the matching local subscription is unsubscribed')
  assert.equal(stubs.localStorage.getItem('easydsh.push.lastEndpoint'), null)
  assert.equal(stubs.localStorage.getItem('easydsh.push.subscriptionLost'), null)
  assert.equal(pushHint(page, 'cfr-push-local'), undefined, 'local status returns to unsubscribed')
  assert.ok(pushButton(page, 'cfr-push-enable'), 'the enable button is back')
  assert.equal(noticeOf(page).props.children, zh.pushDeviceRemoved)
  const remaining = pushDeviceRows(page)
  assert.equal(remaining.length, 1)
  assert.match(remaining[0].label, /Other Android/u)
})

test('removing another device only refreshes the list and never touches the local subscription', async () => {
  const localEndpoint = 'https://web.push.apple.com/local-device'
  const localId = deviceIdOf(localEndpoint)
  const otherId = localId === '0123456789abcdef' ? 'fedcba9876543210' : '0123456789abcdef'
  const stubs = createBrowserStubs({ permission: 'granted' })
  stubs.current = stubs.makeSubscription(localEndpoint, new Uint8Array(PUSH_KEY_BYTES))
  stubs.localStorage.setItem('easydsh.push.lastEndpoint', localEndpoint)
  let statusSubscriptions = [
    { id: localId, host: 'web.push.apple.com', label: 'This iPhone', locale: 'zh', createdAt: 1, updatedAt: 1 },
    { id: otherId, host: 'fcm.googleapis.com', label: 'Other Android', locale: 'en', createdAt: 1, updatedAt: 1 },
  ]
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    navigator: stubs.navigator,
    Notification: stubs.Notification,
    localStorage: stubs.localStorage,
    document: stubs.document,
    crypto: fakeSubtleCrypto(),
    TextEncoder: FakeTextEncoder,
    window: { PushManager: function PushManager() {}, isSecureContext: true },
    pushResponse: async (url, method, body) => {
      if (url === PUSH_STATUS_URL) {
        return jsonResponse(pushReadyStatus({
          subscriptionCount: statusSubscriptions.length,
          subscriptions: statusSubscriptions,
        }))
      }
      if (url === PUSH_UNSUBSCRIBE_URL) {
        statusSubscriptions = statusSubscriptions.filter((entry) => entry.id !== body.id)
        return jsonResponse({ ok: true, removed: 1, subscriptionCount: statusSubscriptions.length })
      }
      return jsonResponse({ ok: false }, 400)
    },
  })
  const otherRow = pushDeviceRows(page).find((row) => row.label.includes('Other Android'))
  assert.ok(otherRow, 'other device row is rendered')
  otherRow.button.props.onClick()
  await page.settle()

  const posts = page.fetchCalls.filter((call) => call.url === PUSH_UNSUBSCRIBE_URL)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, { id: otherId })
  assert.deepEqual(stubs.unsubscribeCalls, [], 'removing another device never unsubscribes locally')
  assert.equal(stubs.localStorage.getItem('easydsh.push.lastEndpoint'), localEndpoint)
  assert.ok(pushHint(page, 'cfr-push-local'), 'this device stays subscribed')
  assert.ok(pushButton(page, 'cfr-push-disable'))
  assert.equal(pushButton(page, 'cfr-push-enable'), undefined)
  const remaining = pushDeviceRows(page)
  assert.equal(remaining.length, 1)
  assert.match(remaining[0].label, /This iPhone/u)
})
