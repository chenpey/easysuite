import test from 'node:test'
import assert from 'node:assert/strict'
import {
  jsonResponse,
  loadClient,
  nonJsonResponse,
  stubReact,
} from '../test-support/client-harness.mjs'

const DELETE_SESSION_URL = 'easydsh/api/sessions/delete'
const DELETE_DICTIONARY_KEYS = [
  'deleteSession',
  'deleteSessionConfirm',
  'deleteSessionSuccess',
  'deleteSessionRefreshFailed',
  'deleteSessionFailed',
  'deleteSessionInUse',
  'deleteSessionNotFound',
  'deleteSessionSubagent',
  'deleteSessionUnsupported',
  'deleteSessionTimeout',
  'deleteSessionPartialFailed',
  'deleteSessionOwnerOnly',
  'deleteSessionUnavailable',
  'deleteSessionRequestTimeout',
]
function observableSnapshot(value) {
  return { getSnapshot: () => value, subscribe: () => () => {} }
}
function sessionMenuSummary(overrides = {}) {
  return { id: 'session-1', title: 'My session', blank: false, origin: 'user', running: false, ...overrides }
}
async function mountSessionMenu(options = {}) {
  const language = options.language === 'en' ? 'en' : 'zh'
  const dictionaries = new Map()
  const locale = {
    register(namespace, value) { dictionaries.set(namespace, value); return () => {} },
    bind(namespace) { return (key) => dictionaries.get(namespace)?.[language]?.[key] ?? key },
    getSnapshot: () => language,
    subscribe: () => () => {},
  }
  const refreshCalls = []
  const sessions = {
    list: observableSnapshot({ byId: options.sessions ?? { 'session-1': sessionMenuSummary() } }),
    async refresh() {
      refreshCalls.push('refresh')
      if (options.refreshFailure === true) throw new Error('refresh offline')
    },
  }
  const workspaces = { list: observableSnapshot({ pinnedSessionIds: [], archivedSessionIds: options.archived ?? [] }) }
  const allowed = options.remoteAccess === false
    ? () => false
    : typeof options.remoteAccess === 'function' ? options.remoteAccess : () => true
  const remoteAccess = { source: (kind, sessionId, action) => observableSnapshot(allowed(kind, sessionId, action)) }
  const notifications = []
  const registrations = []
  const contextMenus = {
    register(contribution) { registrations.push(contribution); return () => {} },
    notify(text, success) { notifications.push({ text, success }) },
  }
  const services = { locale, sessions, workspaces, remoteAccess, contextMenus }
  const fetchCalls = []
  const fetchImpl = async (url, init = {}) => {
    fetchCalls.push({
      url,
      method: init.method,
      credentials: init.credentials,
      headers: init.headers === undefined ? undefined : { ...init.headers },
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init.signal,
    })
    if (typeof options.fetchResponse === 'function') return options.fetchResponse(url, init)
    return jsonResponse({ ok: true, sessionId: 'session-1', deletedSessionIds: ['session-1', 'session-1-child'] })
  }
  const confirmCalls = []
  const timers = new Map()
  let timerSeq = 0
  const window = {
    ...(options.noConfirm === true ? {} : {
      confirm(message) {
        confirmCalls.push(message)
        return options.confirm === undefined ? true : options.confirm(message)
      },
    }),
    setTimeout(fn, ms) { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq },
    clearTimeout(id) { timers.delete(id) },
  }
  const { plugin } = await loadClient(stubReact(), fetchImpl, { window })
  let childPlugin
  const registeredSlots = []
  plugin.apply({
    effect(fn) { fn() },
    locale,
    slots: {
      inject(_name, callback) { callback() },
      register(definition) { registeredSlots.push(definition); return () => {} },
    },
    plugin(definition) { childPlugin = definition; return () => {} },
  })
  assert.ok(childPlugin, 'the client plugin mounts the session delete child plugin')
  assert.equal(typeof childPlugin.apply, 'function')
  childPlugin.apply({
    effect(fn) { fn() },
    get(name) { return services[name] },
    ...services,
  })
  const contribution = registrations.find((item) => item.target === 'session' && item.id === 'easydsh.session.delete')
  assert.ok(contribution, 'the child plugin registers the session delete menu contribution')
  return {
    childPlugin,
    contribution,
    dictionaries: dictionaries.get('easydsh'),
    registeredSlots,
    fetchCalls,
    confirmCalls,
    notifications,
    refreshCalls,
    pendingTimers: () => [...timers.entries()].map(([id, timer]) => ({ id, ms: timer.ms })),
    fireTimer(id) {
      const timer = timers.get(id)
      assert.ok(timer, `missing timer ${id}`)
      timer.fn()
    },
  }
}

test('the session delete menu registers a session contribution and resolves visibility, disabled state and labels', async () => {
  const menu = await mountSessionMenu()
  assert.equal(menu.childPlugin.name, 'easydsh-session-delete-menu')
  assert.deepEqual([...menu.childPlugin.inject], ['contextMenus'])
  assert.deepEqual(menu.registeredSlots.map((slot) => slot.name), ['plugins.bundle.config', 'conversation.input.right'])
  assert.equal(menu.contribution.id, 'easydsh.session.delete')
  assert.equal(menu.contribution.target, 'session')
  assert.equal(menu.contribution.order, 700)
  assert.equal(typeof menu.contribution.observe, 'function')
  assert.equal(Array.isArray(menu.contribution.observe({ sessionId: 'session-1' })), true)
  const zh = menu.dictionaries.zh
  for (const key of DELETE_DICTIONARY_KEYS) {
    assert.ok(zh[key]?.length > 0, `zh.${key} is missing`)
    assert.ok(menu.dictionaries.en[key]?.length > 0, `en.${key} is missing`)
  }
  assert.equal(zh.deleteSession, '删除会话')
  assert.equal(menu.dictionaries.en.deleteSession, 'Delete session')
  const target = { sessionId: 'session-1', displayTitle: 'My session' }
  const visible = await menu.contribution.resolve(target)
  assert.equal(visible.length, 1)
  const action = visible[0]
  assert.equal(action.id, 'easydsh.delete')
  assert.equal(action.label, zh.deleteSession)
  assert.deepEqual({ ...action.icon }, { key: 'workspace.delete' })
  assert.equal(action.danger, true)
  assert.equal(action.afterContent, true)
  assert.equal(action.separatorBefore, true)
  assert.equal(action.disabled, false)
  assert.equal(action.failureLabel, zh.deleteSessionFailed)
  assert.equal(typeof action.run, 'function')

  const scenarios = [
    { label: 'archived session', options: { archived: ['session-1'] }, expect: 'visible' },
    { label: 'running session', options: { sessions: { 'session-1': sessionMenuSummary({ running: true }) } }, expect: 'disabled' },
    { label: 'blank placeholder session', options: { sessions: { 'session-1': sessionMenuSummary({ blank: true }) } }, expect: 'hidden' },
    { label: 'subagent session', options: { sessions: { 'session-1': sessionMenuSummary({ origin: 'subagent' }) } }, expect: 'hidden' },
    { label: 'side session', options: { sessions: { 'session-1': sessionMenuSummary({ origin: 'side' }) } }, expect: 'hidden' },
    { label: 'read-only archive action', options: { remoteAccess: (kind, sessionId, actionName) => actionName !== 'workspace/archiveSession' }, expect: 'hidden' },
    { label: 'read-only unarchive action on an archived row', options: { archived: ['session-1'], remoteAccess: (kind, sessionId, actionName) => actionName !== 'workspace/unarchiveSession' }, expect: 'hidden' },
    { label: 'read-only visitor for every action', options: { remoteAccess: false }, expect: 'hidden' },
  ]
  for (const scenario of scenarios) {
    const page = await mountSessionMenu(scenario.options)
    const actions = await page.contribution.resolve(target)
    if (scenario.expect === 'hidden') {
      assert.equal(actions.length, 0, scenario.label)
      continue
    }
    assert.equal(actions.length, 1, scenario.label)
    assert.equal(actions[0].id, 'easydsh.delete', scenario.label)
    assert.equal(actions[0].disabled, scenario.expect === 'disabled', scenario.label)
    assert.equal(actions[0].danger, true, scenario.label)
    assert.equal(actions[0].afterContent, true, scenario.label)
    assert.equal(actions[0].separatorBefore, true, scenario.label)
    assert.deepEqual({ ...actions[0].icon }, { key: 'workspace.delete' }, scenario.label)
  }
})

test('the session delete menu fails closed without confirm and refreshes the session list after deleting', async () => {
  const target = { sessionId: 'session-1', displayTitle: 'My session' }
  const zh = (await mountSessionMenu({ noConfirm: true })).dictionaries.zh
  const confirmText = zh.deleteSessionConfirm.replace('{title}', 'My session')
  for (const guard of [
    { label: 'window.confirm is unavailable', options: { noConfirm: true } },
    { label: 'the user cancels', options: { confirm: () => false } },
    { label: 'window.confirm returns a non-true value', options: { confirm: () => 'yes' } },
  ]) {
    const page = await mountSessionMenu(guard.options)
    const [action] = await page.contribution.resolve(target)
    assert.ok(action, guard.label)
    await action.run()
    assert.equal(page.fetchCalls.length, 0, `${guard.label}: no request is sent`)
    assert.deepEqual(page.notifications, [], `${guard.label}: no toast is shown`)
    assert.equal(page.refreshCalls.length, 0, guard.label)
    if (guard.options.noConfirm !== true) assert.deepEqual(page.confirmCalls, [confirmText], guard.label)
  }

  const success = await mountSessionMenu()
  const [successAction] = await success.contribution.resolve(target)
  assert.equal(successAction.disabled, false)
  await successAction.run()
  assert.deepEqual(success.confirmCalls, [confirmText])
  assert.equal(success.fetchCalls.length, 1)
  const [request] = success.fetchCalls
  assert.equal(request.url, DELETE_SESSION_URL)
  assert.equal(request.method, 'POST')
  assert.equal(request.credentials, 'same-origin')
  assert.deepEqual(request.headers, { 'content-type': 'application/json', accept: 'application/json' })
  assert.deepEqual(request.body, { sessionId: 'session-1' })
  assert.ok(request.signal, 'the delete request carries an abort signal')
  assert.equal(success.refreshCalls.length, 1)
  assert.deepEqual(success.notifications, [{ text: zh.deleteSessionSuccess, success: true }])
  assert.deepEqual(success.pendingTimers(), [])

  const refreshFailure = await mountSessionMenu({ refreshFailure: true })
  const [refreshAction] = await refreshFailure.contribution.resolve(target)
  await refreshAction.run()
  assert.equal(refreshFailure.refreshCalls.length, 1)
  assert.deepEqual(refreshFailure.notifications, [{ text: zh.deleteSessionRefreshFailed, success: false }])
  assert.deepEqual(refreshFailure.pendingTimers(), [])

  const responses = []
  const inFlight = await mountSessionMenu({
    fetchResponse: () => new Promise((resolve) => { responses.push(resolve) }),
  })
  const [first] = await inFlight.contribution.resolve(target)
  assert.equal(first.disabled, false)
  const running = first.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(inFlight.fetchCalls.length, 1)
  const during = await inFlight.contribution.resolve(target)
  assert.equal(during.length, 1)
  assert.equal(during[0].disabled, true, 'the action is disabled while the deletion is in flight')
  const reentry = during[0].run()
  const reentrySettled = await Promise.race([
    Promise.resolve(reentry).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ])
  assert.equal(reentrySettled, true, 'a re-entrant run returns without waiting for the request')
  assert.equal(inFlight.fetchCalls.length, 1, 'a re-entrant run sends no second request')
  assert.equal(inFlight.confirmCalls.length, 1, 'a re-entrant run asks for no second confirmation')
  for (const resolve of responses.splice(0)) resolve(jsonResponse({ ok: true, sessionId: 'session-1', deletedSessionIds: ['session-1'] }))
  const finished = await Promise.race([
    Promise.resolve(running).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ])
  assert.equal(finished, true, 'the in-flight deletion settles once the response arrives')
  assert.equal(inFlight.refreshCalls.length, 1)
  assert.deepEqual(inFlight.notifications, [{ text: zh.deleteSessionSuccess, success: true }])
  const after = await inFlight.contribution.resolve(target)
  assert.equal(after[0].disabled, false, 'the action is enabled again after completion')
  assert.deepEqual(inFlight.pendingTimers(), [])
})

async function runDeleteTimeoutScenario(language, target) {
  let attempts = 0
  const page = await mountSessionMenu({
    language,
    fetchResponse: (url, init) => {
      attempts += 1
      if (attempts > 1) return Promise.resolve(jsonResponse({ ok: true, sessionId: 'session-1', deletedSessionIds: ['session-1'] }))
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
      })
    },
  })
  const dict = page.dictionaries[language]
  const [action] = await page.contribution.resolve(target)
  assert.ok(action, 'the delete action is available before the timeout')
  const running = action.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(page.fetchCalls.length, 1, 'the delete request starts once')
  const timers = page.pendingTimers()
  assert.deepEqual(timers.map((timer) => timer.ms), [15000], 'the delete request timeout budget is 15 seconds')
  page.fireTimer(timers[0].id)
  const settled = await Promise.race([
    Promise.resolve(running).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
  ])
  assert.equal(settled, true, 'the timeout aborts the pending request and settles the delete run')
  assert.ok(page.fetchCalls[0].signal, 'the delete request carries an abort signal')
  assert.equal(page.fetchCalls[0].signal.aborted, true, 'the request signal is aborted on timeout')
  assert.deepEqual(page.notifications, [{ text: dict.deleteSessionRequestTimeout, success: false }])
  assert.equal(page.refreshCalls.length, 0)
  assert.deepEqual(page.pendingTimers(), [], 'the timeout timer is cleared after it fires')
  await action.run()
  assert.equal(page.fetchCalls.length, 2, 'the delete action can be retried after a timeout')
  assert.deepEqual(page.notifications, [
    { text: dict.deleteSessionRequestTimeout, success: false },
    { text: dict.deleteSessionSuccess, success: true },
  ])
  assert.equal(page.refreshCalls.length, 1)
  assert.deepEqual(page.pendingTimers(), [])
}

test('the session delete menu maps server failure codes, timeouts and dictionaries to localized notices', async () => {
  const target = { sessionId: 'session-1', displayTitle: 'My session' }
  const zh = (await mountSessionMenu()).dictionaries.zh
  const codeCases = [
    { code: 'session-in-use', status: 409, key: 'deleteSessionInUse' },
    { code: 'session-not-found', status: 404, key: 'deleteSessionNotFound', refreshes: true },
    { code: 'session-delete-subagent', status: 409, key: 'deleteSessionSubagent' },
    { code: 'delete-unsupported', status: 501, key: 'deleteSessionUnsupported' },
    { code: 'session-release-timeout', status: 504, key: 'deleteSessionTimeout' },
    { code: 'session-delete-failed', status: 500, key: 'deleteSessionPartialFailed', refreshes: true },
    { code: 'owner-only', status: 403, key: 'deleteSessionOwnerOnly' },
    { code: 'workspace-unavailable', status: 503, key: 'deleteSessionUnavailable' },
  ]
  for (const scenario of codeCases) {
    const page = await mountSessionMenu({
      fetchResponse: async () => jsonResponse({ ok: false, code: scenario.code, error: 'server raw detail' }, scenario.status),
    })
    const [action] = await page.contribution.resolve(target)
    assert.ok(action, scenario.code)
    await action.run()
    assert.equal(page.fetchCalls.length, 1, scenario.code)
    assert.deepEqual(page.fetchCalls[0].body, { sessionId: 'session-1' }, scenario.code)
    assert.deepEqual(page.notifications, [{ text: zh[scenario.key], success: false }], scenario.code)
    assert.equal(page.notifications[0].text.includes('server raw detail'), false, scenario.code)
    assert.equal(page.refreshCalls.length, scenario.refreshes === true ? 1 : 0, scenario.code)
    assert.deepEqual(page.pendingTimers(), [], scenario.code)
  }

  const unknownCode = await mountSessionMenu({
    fetchResponse: async () => jsonResponse({ ok: false, code: 'unexpected-code', error: '  server says no  ' }, 500),
  })
  const [unknownAction] = await unknownCode.contribution.resolve(target)
  await unknownAction.run()
  assert.deepEqual(unknownCode.notifications, [{ text: `${zh.deleteSessionFailed}: server says no`, success: false }])
  assert.equal(unknownCode.refreshCalls.length, 0)

  const nonJson = await mountSessionMenu({ fetchResponse: async () => nonJsonResponse(502) })
  const [nonJsonAction] = await nonJson.contribution.resolve(target)
  await nonJsonAction.run()
  assert.deepEqual(nonJson.notifications, [{ text: `${zh.deleteSessionFailed} (HTTP 502)`, success: false }])
  assert.equal(nonJson.refreshCalls.length, 0)
  assert.deepEqual(nonJson.pendingTimers(), [])

  const en = (await mountSessionMenu({ language: 'en' })).dictionaries.en
  const enInUse = await mountSessionMenu({
    language: 'en',
    fetchResponse: async () => jsonResponse({ ok: false, code: 'session-in-use', error: 'busy' }, 409),
  })
  const [enInUseAction] = await enInUse.contribution.resolve(target)
  await enInUseAction.run()
  assert.deepEqual(enInUse.notifications, [{ text: en.deleteSessionInUse, success: false }])
  assert.notEqual(en.deleteSessionInUse, zh.deleteSessionInUse)

  await runDeleteTimeoutScenario('zh', target)
  await runDeleteTimeoutScenario('en', target)
})
