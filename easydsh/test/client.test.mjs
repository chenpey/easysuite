import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
const SOURCE = new URL('../src/client.js', import.meta.url)
const CONFIG_URL = 'easydsh/api/config'
const PROVISION_URL = 'easydsh/api/provision'
const CLEANUP_URL = 'easydsh/api/cleanup'
const MAINTENANCE_URL = 'easydsh/api/maintenance'
const RESTART_URL = 'easydsh/api/restart'
const UPDATE_URL = 'easydsh/api/update'
const PACKAGE_UPDATES_URL = 'easydsh/api/package-updates'
function createElement(type, props, ...children) {
  const nextProps = { ...(props ?? {}) }
  if (children.length === 1) nextProps.children = children[0]
  else if (children.length > 1) nextProps.children = children
  return { type, props: nextProps }
}
function stubReact() {
  return { Fragment: 'Fragment', createElement, useCallback: (fn) => fn, useEffect() {}, useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}] }
}
async function loadClient(React = stubReact(), fetch, globals = {}) {
  const source = await readFile(SOURCE, 'utf8')
  let definition
  const context = {
    window: { __ModuleLoader__: { load(input) { definition = input } }, ...(globals.window ?? {}) },
    console,
    URL,
    AbortController: globals.AbortController ?? AbortController,
    ...(globals.Date === undefined ? {} : { Date: globals.Date }),
    ...(fetch === undefined ? {} : { fetch }),
  }
  vm.runInNewContext(source, context, { filename: 'src/client.js' })
  assert.ok(definition, 'client registers through window.__ModuleLoader__'); assert.equal(definition.id, 'easydsh')
  const plugin = definition.factory((name) => { assert.equal(name, 'react') ; return React })
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
  return { plugin, source, context }
}
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  if (typeof node.type === 'function') return findElement(node.type(node.props), predicate)
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) { const found = findElement(child, predicate) ; if (found !== undefined) return found }
  } else {
    return findElement(children, predicate)
  }
  return undefined
}
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function jsonResponse(data, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return data } } }
function nonJsonResponse(status = 502) { return { ok: false, status, async json() { throw new SyntaxError('not json') } } }
function serverState({ enabled = false, publicHostname = 'dsh.example.com', teamDomain = '', audience = '', apiTokenConfigured = false, hostTrusted = false, tokenSource = null, tunnelMode = 'token', canSave = true, bootId = 'boot-1', canRestart = true, platformCanRestart = canRestart, restart = null } = {}) {
  return {
    ok: true,
    config: {
      enabled,
      publicHostname,
      teamDomain,
      audience,
      allowedIdentities: [],
      tunnelMode,
      tunnelId: '',
      credentialsFile: '',
      cloudflaredPath: '',
      clockSkewSeconds: 30,
    },
    canSave,
    tokenConfigured: false,
    tokenSource,
    hostTrusted,
    viaCloudflare: false,
    apiTokenConfigured,
    apiTokenSource: apiTokenConfigured ? 'stored' : null,
    localOrigin: 'http://127.0.0.1:3080',
    bootId,
    canRestart,
    platformCanRestart,
    restart,
  }
}
function maintenancePackage({ name = 'easydsh', version = '0.11.13', spec = 'github:chenpey/easysuite#main&path:/easydsh', updatable = true } = {}) {
  return { name, version, spec, updatable }
}
function maintenanceState({ platformCanRestart = true, bootId = 'boot-1', restart = null, lastRestart = null, packages = [maintenancePackage()] } = {}) {
  return { ok: true, platformCanRestart, bootId, restart, lastRestart, packages }
}
function tokenInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-api-token') }
function hostnameInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-public-hostname') }
function noticeOf(page) {
  return findElement(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}
function buttonsOf(page) {
  const buttons = []
  const collect = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.type === 'function') return collect(node.type(node.props))
    if (node.type === 'button') buttons.push(node)
    const children = node.props?.children
    for (const child of Array.isArray(children) ? children : [children]) collect(child)
  }
  collect(page.tree)
  return buttons
}
function buttonByLabel(page, label) {
  return findElement(page.tree, (node) => node.type === 'button' && node.props?.['aria-label'] === label)
}
async function clickNode(page, button) {
  assert.ok(button, 'missing button node')
  button.props.onClick()
  await page.settle()
  return page.fetchCalls.filter((call) => call.method === 'POST')
}
async function mountSettings(server, options = {}) {
  let configComponent
  let maintenanceComponent
  let latestTree
  let dictionaries
  const fetchCalls = []
  const confirmCalls = []
  const injectedSlots = []
  const registeredSlots = []
  const slots = []
  let hookIndex = 0
  let dirty = false
  let pendingEffects = []
  let currentView = 'view' in options ? options.view : 'page'
  let unmounted = false
  const timers = new Map()
  let timerSeq = 0
  let clock = 1_000_000
  const clockDate = { now: () => clock }
  const React = {
    createElement,
    useCallback(fn, deps = []) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'callback' && sameDeps(slot.deps, deps)) return slot.fn
      slots[index] = { kind: 'callback', fn, deps }
      return fn
    },
    useEffect(effect, deps) {
      const index = hookIndex++
      const slot = slots[index]
      if (slot?.kind === 'effect' && sameDeps(slot.deps, deps)) return
      const previousCleanup = slot?.kind === 'effect' ? slot.cleanup : undefined
      const nextSlot = { kind: 'effect', deps, cleanup: undefined }
      slots[index] = nextSlot
      pendingEffects.push({ slot: nextSlot, effect, previousCleanup })
    },
    useRef(initial) {
      const index = hookIndex++
      if (slots[index] === undefined) slots[index] = { kind: 'ref', current: initial }
      return slots[index]
    },
    useState(initial) {
      const index = hookIndex++
      if (slots[index] === undefined) slots[index] = { kind: 'state', value: initial }
      const slot = slots[index]
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) { slot.value = value ; dirty = true }
      }]
    },
  }
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    fetchCalls.push({ url, method, body, signal: init.signal, credentials: init.credentials, cache: init.cache })
    if (method === 'GET' && url === CONFIG_URL) {
      if (options.getResponse !== undefined) return options.getResponse(url, init)
      return jsonResponse(options.getServer?.() ?? options.server ?? server)
    }
    if (method === 'GET' && url === MAINTENANCE_URL) {
      if (options.maintenanceResponse !== undefined) return options.maintenanceResponse(url, init)
      const value = typeof options.maintenance === 'function' ? options.maintenance() : options.maintenance
      return jsonResponse(value ?? maintenanceState())
    }
    if (method === 'GET' && url === UPDATE_URL) {
      if (options.updateResponse !== undefined) return options.updateResponse(url, init)
      return jsonResponse({ ok: false, error: 'test stop' }, 400)
    }
    if (method === 'GET' && url === PACKAGE_UPDATES_URL) {
      if (options.packageUpdatesResponse !== undefined) return options.packageUpdatesResponse(url, init)
      const value = typeof options.packageUpdates === 'function' ? options.packageUpdates() : options.packageUpdates
      return jsonResponse(value ?? { ok: true, checkedAt: 1_000, packages: [] })
    }
    if (options.postResponse !== undefined) return options.postResponse(url, init)
    return jsonResponse({ ok: false, error: 'test stop' }, 400)
  }
  const { plugin } = await loadClient(React, fetchImpl, {
    window: {
      ...(options.noConfirm === true ? {} : {
        confirm: (message) => { confirmCalls.push(message); return options.confirm === undefined ? true : options.confirm(message) },
      }),
      ...(options.location === undefined ? {} : { location: options.location }),
      setTimeout: (fn, ms) => {
        timerSeq += 1
        timers.set(timerSeq, { fn, ms })
        return timerSeq
      },
      clearTimeout: (id) => { timers.delete(id) },
    },
    AbortController: options.AbortController,
    Date: clockDate,
  })
  const translateKey = (key) => {
    if (options.useDictionary) {
      const language = options.locale === 'en' ? 'en' : 'zh'
      return dictionaries?.[language]?.[key] ?? key
    }
    return options.t === undefined ? key : options.t(key)
  }
  plugin.apply({
    effect(callback) { callback() },
    locale: {
      register(namespace, value) {
        assert.equal(namespace, 'easydsh')
        dictionaries = value
      },
      bind(namespace) {
        assert.equal(namespace, 'easydsh')
        return translateKey
      },
    },
    slots: {
      inject(name, callback) {
        injectedSlots.push(name)
        callback()
      },
      register(slotOptions, render) {
        registeredSlots.push({ ...slotOptions })
        if (slotOptions.name === 'plugins.bundle.config') {
          assert.deepEqual({ ...slotOptions }, {
            name: 'plugins.bundle.config',
            key: 'easydsh',
            locale: 'easydsh',
          })
          configComponent = render
          return () => {}
        }
        if (slotOptions.name === 'settings.section') {
          maintenanceComponent = render
          return () => {}
        }
        if (slotOptions.name === 'conversation.input.right') return () => {}
        assert.fail(`unexpected slot registration: ${slotOptions.name}`)
      },
    },
  })
  assert.deepEqual(injectedSlots, ['plugins.bundle.config', 'settings.section', 'conversation.input.right'], 'the bundle Settings tab, the global settings page and the composer newline slots are injected')
  assert.equal(registeredSlots.length, 3)
  assert.deepEqual(registeredSlots[0], { name: 'plugins.bundle.config', key: 'easydsh', locale: 'easydsh' })
  assert.equal(registeredSlots[1].name, 'settings.section')
  assert.equal(registeredSlots[1].id, 'easydsh-maintenance')
  assert.equal(registeredSlots[1].order, 90)
  assert.equal(registeredSlots[1].locale, 'easydsh')
  assert.equal(typeof registeredSlots[1].label, 'function')
  assert.equal(registeredSlots[2].name, 'conversation.input.right')
  assert.equal(registeredSlots[2].id, 'easydsh-newline')
  assert.equal(registeredSlots[2].order, 90)
  assert.equal(typeof registeredSlots[2].inject, 'function')
  assert.equal(injectedSlots.includes('plugins.row.config'), false, 'plugins.row.config is never injected')
  assert.equal(registeredSlots.some((slot) => slot.name === 'plugins.row.config'), false, 'plugins.row.config is never registered')
  assert.equal(typeof configComponent, 'function')
  assert.equal(typeof maintenanceComponent, 'function')
  const translate = translateKey
  const isMaintenancePage = options.page === 'maintenance'
  function runEffects() {
    const queue = pendingEffects
    pendingEffects = []
    for (const entry of queue) {
      if (typeof entry.previousCleanup === 'function') entry.previousCleanup()
      if (unmounted) continue
      const cleanup = entry.effect()
      if (typeof cleanup === 'function') entry.slot.cleanup = cleanup
    }
  }
  async function settle() {
    if (unmounted) return latestTree
    for (let pass = 0; pass < 50; pass += 1) {
      hookIndex = 0
      dirty = false
      pendingEffects = []
      latestTree = isMaintenancePage
        ? maintenanceComponent({ id: 'easydsh-maintenance', close: () => {}, t: translate })
        : configComponent({ view: currentView, t: translate })
      runEffects()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await Promise.resolve()
      if (!dirty) return latestTree
    }
    throw new Error('settings page did not settle')
  }
  const input = (id) => findElement(latestTree, (node) => node.type === 'input' && node.props.id === id)
  const changeText = async (id, value) => {
    const node = input(id)
    assert.ok(node, `missing input ${id}`)
    node.props.onChange({ target: { value } })
    await settle()
  }
  const buttonByText = (text) => findElement(latestTree, (node) => node.type === 'button' && (node.props.children === text || node.props.children === translate(text)))
  const clickButton = async (text) => {
    const button = buttonByText(text)
    assert.ok(button, `the settings page renders a ${text} button`)
    button.props.onClick()
    await settle()
    return fetchCalls.filter((call) => call.method === 'POST')
  }
  const clickProvision = () => clickButton('provision')
  const clickDisable = () => clickButton('disable')
  const clickCleanup = () => clickButton('cleanup')
  const setView = async (view) => { currentView = view ; await settle() }
  const unmount = () => {
    unmounted = true
    for (const slot of slots) {
      if (slot?.kind === 'effect' && typeof slot.cleanup === 'function') { const cleanup = slot.cleanup ; slot.cleanup = undefined ; cleanup() }
    }
  }
  const pendingTimers = () => [...timers.entries()].map(([id, timer]) => ({ id, ms: timer.ms }))
  async function fireTimer(id) {
    const timer = timers.get(id)
    assert.ok(timer, `missing timer ${id}`)
    timers.delete(id)
    timer.fn()
    await settle()
  }
  await settle()
  return { get tree() { return latestTree }, get dictionaries() { return dictionaries }, fetchCalls, confirmCalls, changeText, clickButton, clickProvision, clickDisable, clickCleanup, setView, unmount, settle, pendingTimers, fireTimer, registeredSlots, injectedSlots, advanceClock: (ms) => { clock += ms }, clockNow: () => clock }
}

async function mountMaintenance(maintenance = maintenanceState(), options = {}) {
  return mountSettings(options.server ?? serverState(), { ...options, page: 'maintenance', maintenance })
}

function sameDeps(a, b) {
  return a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

test('one-click setup is the only save and enable path: it posts the draft hostname, token and config', async () => {
  const page = await mountSettings(serverState({ enabled: false, publicHostname: '' }))
  const provision = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.equal(provision().props.disabled, true)
  assert.equal(provision().props['aria-describedby'], 'cfr-api-token-needed')
  const neededHint = findElement(page.tree, (node) => node.props?.id === 'cfr-api-token-needed')
  assert.ok(neededHint); assert.equal(neededHint.props.children, 'apiTokenNeeded')
  await page.changeText('cfr-api-token', '   ')
  assert.equal(provision().props.disabled, true)
  await page.changeText('cfr-api-token', ' ui-token ')
  assert.equal(provision().props.disabled, false)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-api-token-needed'), undefined)
  await page.changeText('cfr-public-hostname', 'dsh.example.com')
  const posts = await page.clickProvision()
  assert.equal(posts.length, 1); assert.equal(posts[0].url, PROVISION_URL); assert.equal(posts[0].body.apiToken, 'ui-token')
  assert.deepEqual(posts[0].body.config, {
    enabled: false,
    publicHostname: 'dsh.example.com',
    teamDomain: '',
    audience: '',
    allowedIdentities: [],
    clockSkewSeconds: 30,
  })
  const configured = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  }))
  const configuredProvision = findElement(configured.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.equal(configuredProvision.props.disabled, false)
  assert.equal(findElement(configured.tree, (node) => node.props?.id === 'cfr-api-token-needed'), undefined)
})

test('the hostname hint follows the edited hostname: equivalent spellings stay trusted, changed or invalid ones fall back', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    hostTrusted: true,
  }))
  const hintText = () => String(findElement(page.tree, (node) => node.props?.id === 'cfr-hostname-hint')?.props.children)
  assert.match(hintText(), /publicHostnameHint/); assert.match(hintText(), /hostTrusted/)
  for (const equivalent of ['  https://DSH.Example.com/  ', 'DSH.EXAMPLE.COM', 'dsh.example.com']) {
    await page.changeText('cfr-public-hostname', equivalent)
    assert.match(hintText(), /publicHostnameHint/, equivalent)
    assert.match(hintText(), /hostTrusted/, equivalent)
    assert.doesNotMatch(hintText(), /hostAutoTrust/, equivalent)
  }
  for (const other of ['new.dsh.example.com', 'https://dsh.example.com/foo', 'https://dsh.example.com:443', 'dsh.example.com.']) {
    await page.changeText('cfr-public-hostname', other)
    assert.match(hintText(), /hostAutoTrust/, other)
    assert.doesNotMatch(hintText(), /hostTrusted/, other)
  }
  await page.changeText('cfr-public-hostname', '')
  assert.equal(hintText(), 'publicHostnameHint')
})

test('a stored tunnel token has no standalone clear action; cleanup remains the only credential-clearing flow', async () => {
  const assertNoClearControl = (mount) => {
    const { zh, en } = mount.dictionaries
    for (const key of ['clearToken', 'clearTokenConfirm', 'clearTokenDirty', 'clearTokenEnabled', 'tokenCleared']) {
      assert.equal(Object.hasOwn(zh, key), false, `zh still ships ${key}`)
      assert.equal(Object.hasOwn(en, key), false, `en still ships ${key}`)
    }
    const labels = []
    const collect = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return
      if (typeof node.type === 'function') return collect(node.type(node.props))
      if (node.type === 'button') labels.push(node.props.children)
      const children = node.props?.children
      for (const child of Array.isArray(children) ? children : [children]) collect(child)
    }
    collect(mount.tree)
    assert.deepEqual(labels, [zh.provision, zh.disable, zh.cleanup])
    assert.equal(findElement(mount.tree, (node) => node.type === 'button' && /清除已保存|Clear saved/i.test(String(node.props.children))), undefined)
    assert.equal(findElement(mount.tree, (node) => node.props?.id === 'cfr-clear-token-hint'), undefined)
  }
  const enabled = await mountSettings(serverState({ enabled: true, tokenSource: 'stored' }), { useDictionary: true, locale: 'zh' })
  assertNoClearControl(enabled)
  const disablePosts = await enabled.clickDisable()
  assert.equal(disablePosts.length, 1); assert.equal(disablePosts[0].url, CONFIG_URL)
  assert.equal(Object.hasOwn(disablePosts[0].body, 'clearTunnelToken'), false)
  const local = await mountSettings(serverState({ enabled: false, tokenSource: 'stored' }), { useDictionary: true, locale: 'zh' })
  assertNoClearControl(local)
  assert.equal(local.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  const cleanupPosts = await local.clickCleanup()
  assert.equal(cleanupPosts.length, 1); assert.equal(cleanupPosts[0].url, CLEANUP_URL)
  assert.equal(local.fetchCalls.filter((call) => call.method === 'POST').some((call) => call.body?.clearTunnelToken === true), false)
})

test('停用 posts the saved server snapshot with enabled:false and never the draft inputs', async () => {
  const initial = serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  })
  const after = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const page = await mountSettings(initial, { useDictionary: true, locale: 'zh', postResponse: async () => jsonResponse(after) })
  await page.changeText('cfr-public-hostname', 'draft.example.com')
  await page.changeText('cfr-api-token', ' draft-token ')
  const disableButton = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === page.dictionaries.zh.disable)
  assert.equal(disableButton().props.disabled, false)
  const posts = await page.clickDisable()
  assert.equal(page.confirmCalls.length, 0, 'disabling is a reversible pause and asks nothing')
  assert.equal(posts.length, 1); assert.equal(posts[0].url, CONFIG_URL)
  assert.deepEqual(posts[0].body, {
    config: {
      enabled: false,
      publicHostname: 'dsh.example.com',
      teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'aud-1',
      allowedIdentities: [],
      clockSkewSeconds: 30,
    },
  })
  for (const absent of ['apiToken', 'clearTunnelToken', 'clearApiToken']) assert.equal(Object.hasOwn(posts[0].body, absent), false, absent)
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.disabledDone)
  assert.equal(noticeOf(page).props.role, 'status')
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com')
  assert.equal(disableButton().props.disabled, true, 'already disabled after the write succeeded')
  const idle = await mountSettings(serverState({ enabled: false, publicHostname: 'dsh.example.com' }), { useDictionary: true, locale: 'zh' })
  assert.equal(findElement(idle.tree, (node) => node.type === 'button' && node.props.children === idle.dictionaries.zh.disable).props.disabled, true)
  const idlePosts = await idle.clickDisable()
  assert.equal(idlePosts.length, 0)
  assert.equal(idle.confirmCalls.length, 0)
})

test('停用 failures reuse the shared error, partial-refresh and invalid-response handling', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const serverError = await mountSettings(initial, { postResponse: async () => jsonResponse({ ok: false, error: '禁用失败' }, 500) })
  await serverError.clickDisable()
  assert.equal(noticeOf(serverError).props.children, '禁用失败'); assert.equal(noticeOf(serverError).props.role, 'alert')
  const nonJson = await mountSettings(initial, { postResponse: async () => nonJsonResponse(502) })
  await nonJson.clickDisable()
  assert.equal(noticeOf(nonJson).props.children, 'saveFailed (HTTP 502)'); assert.equal(noticeOf(nonJson).props.role, 'alert')
  const thrown = await mountSettings(initial, { postResponse: async () => { throw new Error('network down') } })
  await thrown.clickDisable()
  assert.equal(noticeOf(thrown).props.children, 'saveFailed: Error: network down'); assert.equal(noticeOf(thrown).props.role, 'alert')
  const refreshed = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  let getCount = 0
  const partial = await mountSettings(initial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(initial) : jsonResponse(refreshed),
    postResponse: async () => jsonResponse({ ok: false, code: 'state-read-failed', error: 'partial disable failed', partial: true, partialDetails: ['state: down'] }, 500),
  })
  await partial.changeText('cfr-api-token', 'kept-token')
  await partial.clickDisable()
  assert.equal(noticeOf(partial).props.children, 'partial disable failed state: down'); assert.equal(noticeOf(partial).props.role, 'alert')
  assert.equal(tokenInput(partial).props.value, 'kept-token')
  assert.equal(partial.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
  assert.equal(hostnameInput(partial).props.value, 'dsh.example.com')
})

test('read-only pages disable the bottom actions and keep the local-origin hint', async () => {
  const page = await mountSettings(serverState({
    enabled: true,
    publicHostname: 'dsh.example.com',
    apiTokenConfigured: true,
    tokenSource: 'stored',
    canSave: false,
  }), { useDictionary: true, locale: 'zh', postResponse: async () => jsonResponse(serverState({ enabled: false })) })
  const zh = page.dictionaries.zh
  for (const label of [zh.provision, zh.disable, zh.cleanup]) {
    const button = findElement(page.tree, (node) => node.type === 'button' && node.props.children === label)
    assert.ok(button, label)
    assert.equal(button.props.disabled, true, label)
  }
  // Restart/update moved to the global DSH Settings page, so this page has no lifecycle controls left.
  for (const label of [zh.updateAndRestart, zh.restartOnly, zh.updateAllAndRestart]) {
    assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === label), undefined, label)
  }
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-lifecycle-heading'), undefined)
  const readOnlyNotice = findElement(page.tree, (node) => node.props?.className === 'cfr-readonly')
  assert.ok(readOnlyNotice)
  assert.match(readOnlyNotice.props.children.join(''), /只读/)
  const posts = await page.clickDisable()
  assert.equal(posts.length, 0)
  const cleanupPosts = await page.clickCleanup()
  assert.equal(cleanupPosts.length, 0)
  assert.equal(page.confirmCalls.length, 0)
})

test('a partial auto-provision state-read failure shows server text, refreshes, and keeps the token input', async () => {
  const initial = serverState()
  const updated = serverState({ enabled: true, teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' })
  let provisioned = false
  const page = await mountSettings(initial, {
    getServer: () => provisioned ? updated : initial,
    postResponse: async (url) => {
      if (url === PROVISION_URL) {
        provisioned = true
        return {
          ok: false,
          status: 500,
          async json() {
            return {
              ok: false,
              code: 'state-read-failed',
              error: '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。',
              partial: true,
              partialDetails: ['state: describe failed'],
            }
          },
        }
      }
      return { ok: false, status: 400, async json() { return { ok: false, error: 'test stop' } } }
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  const posts = await page.clickProvision()
  assert.equal(posts.length, 1); assert.equal(posts[0].body.apiToken, 'pasted-token')
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, '远程访问配置已保存，但读取最新状态失败。请刷新页面确认已保存状态。 state: describe failed'); assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2); assert.equal(tokenInput(page).props.value, 'pasted-token')
})

test('non-JSON config load and provision failures use fixed error prefixes', async () => {
  const load = await mountSettings(serverState(), { getResponse: async () => nonJsonResponse(502) })
  assert.equal(findElement(load.tree, (node) => node.props?.role === 'alert').props.children, 'loadFailed: HTTP 502')
  const provision = await mountSettings(serverState(), { postResponse: async () => nonJsonResponse(502) })
  await provision.clickProvision()
  assert.equal(findElement(provision.tree, (node) => node.props?.role === 'alert').props.children, 'provisionFailed: HTTP 502')
})

test('停用并清理 always deletes the saved hostname resources with the pasted token, even with unsaved hostname edits', async () => {
  const initial = serverState({
    enabled: true,
    publicHostname: 'https://DSH.Example.com/',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    apiTokenConfigured: true,
  })
  const cleaned = serverState({ enabled: false, publicHostname: 'https://DSH.Example.com/', apiTokenConfigured: false })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [] } })
    },
  })
  const cleanupButton = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === page.dictionaries.zh.cleanup)
  assert.equal(cleanupButton().props.disabled, false)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-cleanup-hostname-hint'), undefined)
  await page.changeText('cfr-public-hostname', 'unsaved.example.com')
  await page.changeText('cfr-api-token', ' new-token ')
  assert.equal(cleanupButton().props.disabled, false)
  const posts = await page.clickCleanup()
  assert.equal(page.confirmCalls.length, 1)
  assert.equal(page.confirmCalls[0], page.dictionaries.zh.cleanupDeleteConfirm.replace('{hostname}', 'dsh.example.com'))
  assert.ok(page.confirmCalls[0].includes('dsh.example.com')); assert.equal(page.confirmCalls[0].includes('unsaved.example.com'), false); assert.equal(page.confirmCalls[0].includes('https://'), false)
  const cleanupCalls = posts.filter((call) => call.url === CLEANUP_URL)
  assert.equal(cleanupCalls.length, 1)
  assert.deepEqual(cleanupCalls[0].body, { deleteCloudflareResources: true, hostname: 'dsh.example.com', apiToken: 'new-token' })
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.cleanupDeleted)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-delete-cloudflare'), undefined)
})

test('停用并清理 is disabled with an explanatory hint for an empty or invalid saved hostname, and clicking neither confirms nor posts', async () => {
  for (const bad of ['', 'bad host', 'https://dsh.example.com/path', 'localhost']) {
    const page = await mountSettings(serverState({ enabled: true, publicHostname: bad, apiTokenConfigured: true }), {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse(serverState({ enabled: false, publicHostname: 'x.example.com' })),
    })
    const cleanupButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === page.dictionaries.zh.cleanup)
    assert.ok(cleanupButton, bad)
    assert.equal(cleanupButton.props.disabled, true, bad)
    assert.equal(cleanupButton.props['aria-describedby'], 'cfr-cleanup-hostname-hint', bad)
    const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-cleanup-hostname-hint')
    assert.ok(hint, bad); assert.equal(hint.props.children, page.dictionaries.zh.cleanupNeedsHostname, bad)
    assert.match(page.dictionaries.zh.cleanupNeedsHostname, /「停用」/)
    assert.match(page.dictionaries.en.cleanupNeedsHostname, /“Disable”/)
    const posts = await page.clickCleanup()
    assert.equal(posts.length, 0, bad)
    assert.equal(page.confirmCalls.length, 0, bad)
    assert.equal(noticeOf(page), undefined, bad)
  }
})

test('partial destructive cleanup notice explains the stored API Token is kept for retry', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: true })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: ['DNS 删除失败'] } })
    },
  })
  await page.clickCleanup()
  const notice = noticeOf(page)
  assert.equal(notice.props.children, `${page.dictionaries.zh.cleanupPartialDelete} DNS 删除失败`)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /清除 Tunnel Token/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /Cloudflare API Token 由服务端保留以便重试/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /仍保留在输入框中/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /Tunnel Token is cleared/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stored Cloudflare API Token is kept by the server for retry/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stays in the input/)
})

test('停用并清理 is re-validated against the refreshed server state after a partial provision refresh', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const brokenTarget = serverState({ enabled: false, publicHostname: '', apiTokenConfigured: true })
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => jsonResponse(++getCount === 1 ? initial : brokenTarget),
    postResponse: async (url) => {
      if (url === PROVISION_URL) return jsonResponse({ ok: false, error: 'partial boom', partial: true, partialDetails: ['detail'] }, 500)
      if (url === CLEANUP_URL) return jsonResponse({ ...brokenTarget, cleanup: { cloudResourcesDeleted: true, errors: [] } })
      return jsonResponse({ ok: false, error: 'stop' }, 400)
    },
  })
  const cleanupButton = () => findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'cleanup')
  assert.equal(cleanupButton().props.disabled, false)
  await page.changeText('cfr-api-token', 'tok')
  await page.clickProvision()
  assert.equal(cleanupButton().props.disabled, true)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-cleanup-hostname-hint').props.children, 'cleanupNeedsHostname')
  const beforeConfirm = page.confirmCalls.length
  const posts = await page.clickCleanup()
  assert.equal(page.confirmCalls.length, beforeConfirm)
  assert.equal(posts.filter((call) => call.url === CLEANUP_URL).length, 0)
  assert.equal(tokenInput(page).props.value, 'tok')
  assert.equal(noticeOf(page).props.children, 'partial boom detail')
})

test('overlapping config loads only apply the latest ticket and late old success or failure is ignored', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const first = deferred()
  const second = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      if (getCount === 2) return second.promise
      throw new Error('unexpected GET')
    },
  })
  const firstSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(firstSignal.aborted, true)
  await page.setView('page')
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 2)
  second.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  first.resolve(jsonResponse({ ...serverA, config: { ...serverA.config, publicHostname: 'stale.example.com' } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token'); assert.equal(noticeOf(page), undefined)
  const failFirst = deferred()
  const failSecond = deferred()
  let failGets = 0
  const failing = await mountSettings(serverA, {
    getResponse: () => {
      failGets += 1
      if (failGets === 1) return failFirst.promise
      if (failGets === 2) return failSecond.promise
      throw new Error('unexpected GET')
    },
  })
  await failing.setView('summary')
  await failing.setView('page')
  failSecond.resolve(jsonResponse(serverB))
  await failing.settle()
  await failing.changeText('cfr-api-token', 'keep-token')
  failFirst.resolve(jsonResponse({ ok: false, error: 'old failure' }, 500))
  await failing.settle()
  assert.equal(hostnameInput(failing).props.value, 'b.example.com'); assert.equal(tokenInput(failing).props.value, 'keep-token'); assert.equal(findElement(failing.tree, (node) => node.props?.role === 'alert'), undefined)
})

test('retry after a failed load only allows the newest attempt to succeed', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const retryA = deferred()
  const retryB = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse({ ok: false, error: 'first boom' }, 500)
      if (getCount === 2) return retryA.promise
      if (getCount === 3) return retryB.promise
      throw new Error('unexpected GET')
    },
  })
  assert.equal(noticeOf(page).props.children, 'loadFailed: first boom')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  retryButton.props.onClick()
  retryButton.props.onClick()
  await page.settle()
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 3); assert.equal(gets[1].signal.aborted, true); assert.equal(gets[2].signal.aborted, false)
  retryB.resolve(jsonResponse(serverC))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  await page.changeText('cfr-api-token', 'keep-token')
  retryA.resolve(jsonResponse(serverB))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'c.example.com'); assert.equal(tokenInput(page).props.value, 'keep-token')
})

test('partial provision refresh aborts the older GET, applies server state, and keeps the typed token', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const refreshed = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const oldLoad = deferred()
  const refresh = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(initial)
      if (getCount === 2) return oldLoad.promise
      if (getCount === 3) return refresh.promise
      throw new Error('unexpected GET')
    },
    postResponse: async () => jsonResponse({
      ok: false,
      code: 'state-read-failed',
      error: 'partial save failed',
      partial: true,
      partialDetails: ['state: failed'],
    }, 500),
  })
  await page.changeText('cfr-api-token', 'kept-token')
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  await page.setView('summary')
  await page.setView('page')
  const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1].signal
  await provisionButton.props.onClick()
  await page.settle()
  assert.equal(oldSignal.aborted, true)
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)
  assert.equal(gets.length, 3); assert.notEqual(gets[2].signal, oldSignal)
  oldLoad.resolve(jsonResponse(stale))
  await page.settle()
  refresh.resolve(jsonResponse(refreshed))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token'); assert.equal(noticeOf(page).props.children, 'partial save failed state: failed')
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.equal(page.pendingTimers().length, 0)
})

test('partial refresh failure or non-JSON keeps the partial error notice, inputs and previous view', async () => {
  for (const makeRefresh of [
    () => jsonResponse({ ok: false, error: 'refresh failed' }, 500),
    () => nonJsonResponse(502),
    () => { const d = deferred(); d.reject(new Error('network down')); return d.promise },
  ]) {
    const initial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
    let getCount = 0
    const page = await mountSettings(initial, {
      getResponse: () => ++getCount === 1 ? jsonResponse(initial) : makeRefresh(),
      postResponse: async () => jsonResponse({ ok: false, code: 'state-read-failed', error: 'partial save failed', partial: true, partialDetails: ['state: down'] }, 500),
    })
    await page.changeText('cfr-api-token', 'kept-token')
    await page.clickProvision()
    assert.equal(noticeOf(page).props.children, 'partial save failed state: down'); assert.equal(hostnameInput(page).props.value, 'dsh.example.com'); assert.equal(tokenInput(page).props.value, 'kept-token')
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'), undefined)
  }
})

for (const scenario of [
  {
    name: 'disable',
    button: 'disable',
    initial: serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    url: CONFIG_URL,
    notice: 'disabledDone',
    host: 'a.example.com',
  },
  {
    name: 'provision',
    button: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'new.example.com' }),
    response: { ...serverState({ enabled: true, publicHostname: 'new.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } },
    url: PROVISION_URL,
    notice: 'provisioned',
    host: 'new.example.com',
  },
  {
    name: 'cleanup',
    button: 'cleanup',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    response: { ...serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    url: CLEANUP_URL,
    notice: 'cleanupDeleted',
    host: 'a.example.com',
  },
]) {
  test(`a successful ${scenario.name} aborts an older GET and its late response cannot roll back state`, async () => {
    const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
    const oldLoad = deferred()
    let getCount = 0
    const page = await mountSettings(scenario.initial, {
      getResponse: () => {
        getCount += 1
        if (getCount === 1) return jsonResponse(scenario.initial)
        if (getCount === 2) return oldLoad.promise
        throw new Error('unexpected GET')
      },
      postResponse: async (url) => { assert.equal(url, scenario.url) ; return jsonResponse(scenario.response) },
    })
    await page.changeText('cfr-api-token', 'posted-token')
    const button = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.button)
    await page.setView('summary')
    await page.setView('page')
    const oldSignal = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1].signal
    assert.equal(oldSignal.aborted, false)
    await button.props.onClick()
    await page.settle()
    assert.equal(oldSignal.aborted, true); assert.equal(hostnameInput(page).props.value, scenario.host); assert.equal(tokenInput(page).props.value, '')
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
    oldLoad.resolve(jsonResponse(stale))
    await page.settle()
    assert.equal(hostnameInput(page).props.value, scenario.host); assert.ok(String(noticeOf(page).props.children).startsWith(scenario.notice))
  })
}

test('leaving the page and unmounting abort in-flight loads; late responses are ignored and remount starts fresh', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverC = serverState({ enabled: false, publicHostname: 'c.example.com' })
  const pending = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return jsonResponse(serverA)
      if (getCount === 2) return pending.promise
      return jsonResponse(serverC)
    },
  })
  const initialSignal = page.fetchCalls[0].signal
  await page.setView('summary')
  assert.equal(initialSignal.aborted, true)
  await page.setView('page')
  const second = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[1]
  await page.setView('summary')
  assert.equal(second.signal.aborted, true); assert.equal(page.tree, 'summary')
  assert.equal(page.pendingTimers().length, 0)
  pending.resolve(jsonResponse(serverState({ enabled: false, publicHostname: 'stale.example.com' })))
  await page.settle()
  assert.equal(page.tree, 'summary')
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'c.example.com')
  let abortSeen = 0
  const mounted = await mountSettings(serverA, {
    getResponse: (url, init) => {
      const attempt = deferred()
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted')
        error.name = 'AbortError'
        attempt.reject(error)
      })
      return attempt.promise
    },
  })
  const signal = mounted.fetchCalls[0].signal
  mounted.unmount()
  assert.equal(signal.aborted, true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(abortSeen, 1)
  assert.equal(mounted.pendingTimers().length, 0)
  const remounted = await mountSettings(serverA, {
    getResponse: () => jsonResponse(serverState({ enabled: false, publicHostname: 'fresh.example.com' })),
  })
  assert.equal(hostnameInput(remounted).props.value, 'fresh.example.com')
})

test('ok:true responses without a plain-object config are protocol errors and never success', async () => {
  for (const badConfig of [undefined, null, 'nope', [], 7]) {
    const payload = { ok: true }
    if (badConfig !== undefined) payload.config = badConfig
    const page = await mountSettings(serverState(), { getResponse: async () => jsonResponse(payload) })
    assert.equal(noticeOf(page).props.children, 'loadFailed: invalidResponse', String(badConfig)); assert.ok(findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')); assert.equal(hostnameInput(page), undefined)
  }
  const initial = serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const page = await mountSettings(initial, { postResponse: async () => jsonResponse({ ok: true, config: null }) })
  await page.changeText('cfr-api-token', 'keep-token')
  const posts = await page.clickDisable()
  assert.equal(posts.filter((call) => call.url === CONFIG_URL).length, 1); assert.equal(noticeOf(page).props.children, 'invalidResponse'); assert.equal(noticeOf(page).props.role, 'alert'); assert.equal(tokenInput(page).props.value, 'keep-token')
  assert.equal(hostnameInput(page).props.value, 'a.example.com')
  const provision = await mountSettings(serverState({ enabled: false, publicHostname: 'a.example.com' }), {
    postResponse: async () => jsonResponse({ ok: true, config: 'nope', provision: { accessAppReused: false, apiTokenSaved: true } }),
  })
  await provision.changeText('cfr-api-token', 'keep-token')
  await provision.clickProvision()
  assert.equal(noticeOf(provision).props.children, 'invalidResponse'); assert.equal(tokenInput(provision).props.value, 'keep-token')
  const cleanup = await mountSettings(initial, {
    postResponse: async () => jsonResponse({ ok: true, cleanup: { cloudResourcesDeleted: true, errors: [] } }),
  })
  await cleanup.changeText('cfr-api-token', 'keep-token')
  await cleanup.clickCleanup()
  assert.equal(noticeOf(cleanup).props.children, 'invalidResponse'); assert.equal(tokenInput(cleanup).props.value, 'keep-token')
  const partialInitial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  let getCount = 0
  const partial = await mountSettings(partialInitial, {
    getResponse: () => ++getCount === 1
      ? jsonResponse(partialInitial)
      : jsonResponse({ ok: true, config: 'not-an-object' }),
    postResponse: async () => jsonResponse({ ok: false, error: 'partial save failed', partial: true, partialDetails: ['state: failed'] }, 500),
  })
  await partial.changeText('cfr-api-token', 'kept-token')
  await partial.clickProvision()
  assert.equal(noticeOf(partial).props.children, 'partial save failed state: failed'); assert.equal(tokenInput(partial).props.value, 'kept-token'); assert.equal(hostnameInput(partial).props.value, 'dsh.example.com')
})

test('reused Access application notices follow policy facts and never claim policies were kept when updated or unknown', async () => {
  const probe = await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })
  for (const key of ['provisionedReusedUpdated', 'provisionedReusedUnknown']) {
    assert.equal(typeof probe.dictionaries.zh[key], 'string'); assert.ok(probe.dictionaries.zh[key].length > 0)
    assert.equal(typeof probe.dictionaries.en[key], 'string'); assert.ok(probe.dictionaries.en[key].length > 0)
  }
  assert.doesNotMatch(probe.dictionaries.zh.provisionedReusedUpdated, /保留其现有策略/)
  assert.doesNotMatch(probe.dictionaries.zh.provisionedReusedUnknown, /保留其现有策略/)
  assert.doesNotMatch(probe.dictionaries.en.provisionedReusedUpdated, /keeps its current policies/i)
  assert.doesNotMatch(probe.dictionaries.en.provisionedReusedUnknown, /keeps its current policies/i)
  const run = async (provision, locale = 'zh') => {
    const payload = { ...serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' }), provision }
    const page = await mountSettings(serverState({ enabled: false, publicHostname: 'dsh.example.com' }), {
      useDictionary: true,
      locale,
      postResponse: async (url) => { assert.equal(url, PROVISION_URL); return jsonResponse(payload) },
    })
    await page.changeText('cfr-api-token', 'pasted-token')
    await page.clickProvision()
    return { page, notice: noticeOf(page), dict: page.dictionaries[locale] }
  }
  const updated = await run({ accessAppReused: true, accessPoliciesUnchanged: false, accessPoliciesUpdated: true, apiTokenSaved: true })
  assert.equal(updated.notice.props.children, updated.dict.provisionedReusedUpdated)
  assert.equal(updated.notice.props.role, 'status')
  assert.doesNotMatch(updated.notice.props.children, /保留其现有策略/)
  assert.equal(tokenInput(updated.page).props.value, '')
  const unchanged = await run({ accessAppReused: true, accessPoliciesUnchanged: true, accessPoliciesUpdated: false, apiTokenSaved: true })
  assert.equal(unchanged.notice.props.children, unchanged.dict.provisionedReused)
  assert.match(unchanged.notice.props.children, /保留其现有策略/)
  const unknown = await run({ accessAppReused: true, apiTokenSaved: true })
  assert.equal(unknown.notice.props.children, unknown.dict.provisionedReusedUnknown)
  assert.doesNotMatch(unknown.notice.props.children, /保留其现有策略/)
  const strict = await run({ accessAppReused: true, accessPoliciesUnchanged: 'true', accessPoliciesUpdated: 1, apiTokenSaved: true })
  assert.equal(strict.notice.props.children, strict.dict.provisionedReusedUnknown)
  assert.doesNotMatch(strict.notice.props.children, /保留其现有策略/)
  const created = await run({ accessAppReused: false, accessPoliciesUnchanged: true, accessPoliciesUpdated: false, apiTokenSaved: true })
  assert.equal(created.notice.props.children, created.dict.provisioned)
  const updatedEn = await run({ accessAppReused: true, accessPoliciesUnchanged: false, accessPoliciesUpdated: true, apiTokenSaved: false, ownerEmail: 'owner@example.com' }, 'en')
  assert.equal(updatedEn.notice.props.role, 'alert')
  assert.equal(updatedEn.notice.props.children, `${updatedEn.dict.provisionTokenFailed} ${updatedEn.dict.provisionedReusedUpdated} ${updatedEn.dict.provisionedOwnerEmail} owner@example.com`)
  assert.doesNotMatch(updatedEn.notice.props.children, /keeps its current policies/i)
  assert.equal(tokenInput(updatedEn.page).props.value, 'pasted-token')
})

test('partial destructive cleanup without a stored token keeps the pasted token and retries with it', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false })
  let cleanupCalls = 0
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url) => {
      assert.equal(url, CLEANUP_URL)
      cleanupCalls += 1
      if (cleanupCalls === 1) return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: ['DNS 删除失败', 42, '', 'ingress 删除失败'] } })
      return jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [] } })
    },
  })
  await page.changeText('cfr-api-token', 'pasted-unsaved-token')
  const firstPosts = await page.clickCleanup()
  assert.equal(firstPosts[0].body.apiToken, 'pasted-unsaved-token', 'first cleanup carries the pasted token')
  assert.equal(tokenInput(page).props.value, 'pasted-unsaved-token')
  const notice = noticeOf(page)
  assert.equal(notice.props.role, 'alert')
  assert.equal(notice.props.children, `${page.dictionaries.zh.cleanupPartialDelete} DNS 删除失败; ingress 删除失败`)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /Cloudflare API Token 由服务端保留以便重试/)
  assert.match(page.dictionaries.zh.cleanupPartialDelete, /本次粘贴但尚未保存的 Token 仍保留在输入框中/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stored Cloudflare API Token is kept by the server for retry/)
  assert.match(page.dictionaries.en.cleanupPartialDelete, /stays in the input/)
  const retryPosts = await page.clickCleanup()
  assert.equal(retryPosts.length, 2)
  assert.equal(retryPosts[1].body.apiToken, 'pasted-unsaved-token', 'retry carries the retained input token')
  assert.equal(retryPosts[1].body.deleteCloudflareResources, true)
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.cleanupDeleted)
})

test('cleanup with only an Access application skipped clears inputs and warns with the reason', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false })
  const page = await mountSettings(initial, {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: false, errors: [], accessAppSkipped: 'multi-destination' } }),
  })
  await page.changeText('cfr-api-token', 'new-token')
  await page.clickCleanup()
  const notice = noticeOf(page)
  assert.equal(notice.props.role, 'alert')
  assert.equal(notice.props.children, page.dictionaries.zh.cleanupAccessSkipped.replace('{reason}', 'multi-destination'))
  assert.match(notice.props.children, /multi-destination/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /Access 应用未自动删除/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /人工核对/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /\{reason\}/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /Tunnel Token/)
  assert.match(page.dictionaries.zh.cleanupAccessSkipped, /API Token/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /Tunnel Token/)
  assert.match(page.dictionaries.en.cleanupAccessSkipped, /API Token/)
  assert.doesNotMatch(page.dictionaries.zh.cleanupAccessSkipped, /已删除云端资源/)
  assert.doesNotMatch(page.dictionaries.en.cleanupAccessSkipped, /cloud resources were deleted/)
  assert.equal(notice.props.children.includes(page.dictionaries.zh.cleanupDeleted), false)
  assert.equal(tokenInput(page).props.value, '')
  for (const nonSkip of [42, null, '', ['multi-destination']]) {
    const other = await mountSettings(initial, {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse({ ...cleaned, cleanup: { cloudResourcesDeleted: true, errors: [], accessAppSkipped: nonSkip } }),
    })
    await other.clickCleanup()
    assert.equal(noticeOf(other).props.children, other.dictionaries.zh.cleanupDeleted, String(nonSkip))
  }
})

test('cleanup never claims success when the server did not confirm the deletion', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const cleaned = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false })
  for (const cleanup of [undefined, {}, { cloudResourcesDeleted: false, errors: [] }, { cloudResourcesDeleted: 'true', errors: [] }]) {
    const page = await mountSettings(initial, {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse(cleanup === undefined ? cleaned : { ...cleaned, cleanup }),
    })
    await page.changeText('cfr-api-token', 'pasted-token')
    await page.clickCleanup()
    const notice = noticeOf(page)
    assert.equal(notice.props.role, 'alert', JSON.stringify(cleanup))
    assert.equal(notice.props.children, page.dictionaries.zh.cleanupFailed, JSON.stringify(cleanup))
    assert.equal(notice.props.children.includes(page.dictionaries.zh.cleanupDeleted), false, JSON.stringify(cleanup))
    assert.equal(tokenInput(page).props.value, 'pasted-token', JSON.stringify(cleanup))
  }
})

for (const scenario of [
  {
    name: 'disable',
    initial: serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'disable',
    timeoutMs: 30000,
    busyLabel: 'disabling',
    success: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    expected: 'disabledDone',
  },
  {
    name: 'provision',
    initial: serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }),
    button: 'provision',
    timeoutMs: 310000,
    busyLabel: 'provisioning',
    success: { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true } },
    expected: 'provisioned',
  },
  {
    name: 'cleanup',
    initial: serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }),
    button: 'cleanup',
    timeoutMs: 190000,
    busyLabel: 'cleaning',
    success: { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } },
    expected: 'cleanupDeleted',
  },
]) {
  test(`a hanging ${scenario.name} write times out after its budget, releases the lock, and can be retried`, async () => {
    const first = deferred()
    let postCount = 0
    const page = await mountSettings(scenario.initial, {
      postResponse: async () => {
        postCount += 1
        if (postCount === 1) return first.promise
        return jsonResponse(scenario.success)
      },
    })
    if (scenario.before !== undefined) await scenario.before(page)
    const click = () => scenario.button === 'disable' ? page.clickDisable() : scenario.button === 'provision' ? page.clickProvision() : page.clickCleanup()
    await click()
    assert.equal(postCount, 1)
    const firstSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
    let aborted = 0
    firstSignal.addEventListener('abort', () => { aborted += 1 })
    const timers = page.pendingTimers()
    assert.equal(timers.length, 1); assert.equal(timers[0].ms, scenario.timeoutMs)
    const busyButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel)
    assert.ok(busyButton); assert.equal(busyButton.props.disabled, true)
    await page.fireTimer(timers[0].id)
    assert.equal(firstSignal.aborted, true); assert.equal(aborted, 1)
    assert.equal(page.pendingTimers().length, 0)
    const timeoutNotice = noticeOf(page)
    assert.equal(timeoutNotice.props.role, 'alert'); assert.equal(timeoutNotice.props.children, 'requestTimeout')
    assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === scenario.busyLabel), undefined)
    const postsAfterTimeout = await click()
    assert.equal(postsAfterTimeout.length, 2)
    assert.equal(page.pendingTimers().length, 0)
    assert.ok(String(noticeOf(page).props.children).startsWith(scenario.expected))
  })
}

test('a late timed-out provision response cannot touch the UI and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }
  const fresh = { ...serverState({ enabled: true, publicHostname: 'b.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true, tokenSource: 'stored' }), provision: { accessAppReused: false, accessPoliciesUnchanged: false, accessPoliciesUpdated: false, apiTokenSaved: true, ownerEmail: 'owner@example.com' } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.clickProvision()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 310000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  await page.clickProvision()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'a.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 1)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provisioning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 310000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.ok(String(noticeOf(page).props.children).startsWith('provisioned'))
  assert.ok(String(noticeOf(page).props.children).includes('owner@example.com'))
  assert.equal(page.pendingTimers().length, 0)
  const idle = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.ok(idle); assert.equal(idle.props.disabled, false)
})

test('a late timed-out cleanup response cannot clear new input and its finally cannot release the newer write lock', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const stale = { ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const fresh = { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }
  const first = deferred()
  const second = deferred()
  let postCount = 0
  const page = await mountSettings(initial, {
    postResponse: async () => {
      postCount += 1
      return postCount === 1 ? first.promise : second.promise
    },
  })
  await page.changeText('cfr-api-token', 'pasted-token')
  await page.clickCleanup()
  const firstTimer = page.pendingTimers()[0]
  assert.equal(firstTimer.ms, 190000)
  await page.fireTimer(firstTimer.id)
  assert.equal(noticeOf(page).props.children, 'requestTimeout')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  await page.clickCleanup()
  assert.equal(postCount, 2)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'dsh.example.com')
  assert.equal(tokenInput(page).props.value, 'pasted-token')
  assert.equal(noticeOf(page), undefined)
  const busy = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'cleaning')
  assert.ok(busy); assert.equal(busy.props.disabled, true)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 190000)
  second.resolve(jsonResponse(fresh))
  await page.settle()
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(noticeOf(page).props.children, 'cleanupDeleted')
  assert.equal(page.pendingTimers().length, 0)
})

test('leaving the page aborts in-flight provision and cleanup writes; late responses cannot overwrite fresh inputs', async () => {
  const initial = serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const fresh = serverState({ enabled: false, publicHostname: 'fresh.example.com', apiTokenConfigured: true })
  const pendingProvision = deferred()
  let getCount = 0
  const page = await mountSettings(initial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(initial) : jsonResponse(fresh),
    postResponse: async (url) => { assert.equal(url, PROVISION_URL); return pendingProvision.promise },
  })
  await page.changeText('cfr-api-token', 'old-token')
  await page.clickProvision()
  const provisionSignal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(provisionSignal.aborted, false)
  assert.equal(page.pendingTimers().length, 1)
  await page.setView('summary')
  assert.equal(page.tree, 'summary')
  assert.equal(provisionSignal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  await page.setView('page')
  assert.equal(hostnameInput(page).props.value, 'fresh.example.com')
  assert.equal(tokenInput(page).props.value, '')
  const provisionButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'provision')
  assert.equal(provisionButton.props.disabled, false)
  await page.changeText('cfr-public-hostname', 'new.example.com')
  await page.changeText('cfr-api-token', 'new-token')
  pendingProvision.resolve(jsonResponse({ ...serverState({ enabled: true, publicHostname: 'stale.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: false }), provision: { accessAppReused: false, apiTokenSaved: true } }))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'new.example.com')
  assert.equal(tokenInput(page).props.value, 'new-token')
  assert.equal(noticeOf(page), undefined)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
  const initialClean = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  const pendingCleanup = deferred()
  let cleanGets = 0
  const cleaning = await mountSettings(initialClean, {
    getResponse: () => { cleanGets += 1; return jsonResponse(initialClean) },
    postResponse: async (url) => { assert.equal(url, CLEANUP_URL); return pendingCleanup.promise },
  })
  await cleaning.clickCleanup()
  const cleanupSignal = cleaning.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(cleaning.pendingTimers().length, 1)
  await cleaning.setView('summary')
  assert.equal(cleanupSignal.aborted, true)
  assert.equal(cleaning.pendingTimers().length, 0)
  await cleaning.setView('page')
  assert.equal(cleanGets, 2)
  await cleaning.changeText('cfr-api-token', 'new-token')
  pendingCleanup.resolve(jsonResponse({ ...serverState({ enabled: false, publicHostname: 'stale.example.com', apiTokenConfigured: false }), cleanup: { cloudResourcesDeleted: true, errors: [] } }))
  await cleaning.settle()
  assert.equal(hostnameInput(cleaning).props.value, 'dsh.example.com')
  assert.equal(tokenInput(cleaning).props.value, 'new-token')
  assert.equal(noticeOf(cleaning), undefined)
  assert.equal(cleaning.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
})

test('unmounting aborts an in-flight disable write and clears its timer without a cancel notice', async () => {
  let abortSeen = 0
  const page = await mountSettings(serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true }), {
    postResponse: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        abortSeen += 1
        const error = new Error('aborted'); error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  await page.clickDisable()
  const signal = page.fetchCalls.filter((call) => call.method === 'POST')[0].signal
  assert.equal(signal.aborted, false)
  assert.equal(page.pendingTimers().length, 1); assert.equal(page.pendingTimers()[0].ms, 30000)
  page.unmount()
  assert.equal(signal.aborted, true)
  assert.equal(abortSeen, 1)
  assert.equal(page.pendingTimers().length, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
})

test('protocol defense rejects non-array allowedIdentities and filters non-string partial details', async () => {
  for (const badIdentities of ['all', {}, 7, null]) {
    const payload = { ...serverState(), config: { ...serverState().config, allowedIdentities: badIdentities } }
    const load = await mountSettings(serverState(), { getResponse: async () => jsonResponse(payload) })
    assert.equal(noticeOf(load).props.children, 'loadFailed: invalidResponse', String(badIdentities))
    assert.equal(hostnameInput(load), undefined)
  }
  const initial = serverState({ enabled: true, publicHostname: 'a.example.com', apiTokenConfigured: true })
  const badPayload = { ...serverState({ enabled: true, publicHostname: 'bad.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true }), config: { ...serverState().config, allowedIdentities: 'all' } }
  for (const kind of ['disable', 'provision', 'cleanup']) {
    const page = await mountSettings(initial, { postResponse: async () => jsonResponse(badPayload) })
    await page.changeText('cfr-api-token', 'keep-token')
    if (kind === 'disable') await page.clickDisable()
    else if (kind === 'provision') await page.clickProvision()
    else await page.clickCleanup()
    assert.equal(noticeOf(page).props.children, 'invalidResponse', kind)
    assert.equal(noticeOf(page).props.role, 'alert')
    assert.equal(tokenInput(page).props.value, 'keep-token', kind)
    assert.equal(hostnameInput(page).props.value, 'a.example.com', kind)
  }
  const partialInitial = serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1', apiTokenConfigured: true })
  let getCount = 0
  const partial = await mountSettings(partialInitial, {
    getResponse: () => ++getCount === 1 ? jsonResponse(partialInitial) : jsonResponse({ ok: false, error: 'refresh failed' }, 500),
    postResponse: async () => jsonResponse({ ok: false, error: 'partial save failed', partial: true, partialDetails: ['state: failed', 42, { detail: 'x' }, '', null, Symbol('x')] }, 500),
  })
  await partial.changeText('cfr-api-token', 'kept-token')
  await partial.clickProvision()
  assert.equal(noticeOf(partial).props.children, 'partial save failed state: failed')
  assert.equal(tokenInput(partial).props.value, 'kept-token')
})

test('disable notice warns manually about expression-preserved trustedHosts', async () => {
  const initial = serverState({ enabled: true, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' })
  const saved = { ...serverState({ enabled: false, publicHostname: 'dsh.example.com', teamDomain: 'https://team.cloudflareaccess.com', audience: 'aud-1' }), trustedHostsCleanup: 'expression-preserved' }
  const page = await mountSettings(initial, { useDictionary: true, locale: 'zh', postResponse: async () => jsonResponse(saved) })
  await page.clickDisable()
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.ok(noticeOf(page).props.children.includes(page.dictionaries.zh.trustedHostsExpressionPreserved))
  assert.ok(page.dictionaries.en.trustedHostsExpressionPreserved.length > 0)
})

test('the saved API token has no clear action; rotating it means pasting a new token and running Configure and enable', async () => {
  const page = await mountSettings(serverState({ enabled: false, publicHostname: 'a.example.com', apiTokenConfigured: true }), { useDictionary: true, locale: 'zh' })
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === '清除已保存的 API Token'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-clear-api-token-hint'), undefined)
  const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-api-token-hint')
  assert.ok(hint)
  assert.equal(hint.props.children, page.dictionaries.zh.apiTokenHint)
  assert.match(page.dictionaries.zh.apiTokenHint, /轮换或更换 Token 时直接填写新的 Token/)
  assert.match(page.dictionaries.zh.apiTokenHint, /「自动配置并启用」/)
  assert.match(page.dictionaries.en.apiTokenHint, /rotate or replace the token/i)
  assert.match(page.dictionaries.en.apiTokenHint, /“Configure and enable”/)
  assert.match(page.dictionaries.zh.apiTokenHint, /DSH Credentials/)
  assert.match(page.dictionaries.en.apiTokenHint, /DSH Credentials/)
  await page.changeText('cfr-api-token', ' rotated-token ')
  const posts = await page.clickProvision()
  assert.equal(posts.length, 1); assert.equal(posts[0].url, PROVISION_URL)
  assert.equal(posts[0].body.apiToken, 'rotated-token')
  assert.equal(Object.hasOwn(posts[0].body, 'clearApiToken'), false)
  assert.equal(page.confirmCalls.length, 0)
})

test('a config load that never resolves times out after 30s, aborts the GET, and can be retried', async () => {
  const serverA = serverState({ enabled: false, publicHostname: 'a.example.com' })
  const serverB = serverState({ enabled: false, publicHostname: 'b.example.com', apiTokenConfigured: true })
  const stale = serverState({ enabled: false, publicHostname: 'stale.example.com' })
  const first = deferred()
  let getCount = 0
  const page = await mountSettings(serverA, {
    getResponse: () => {
      getCount += 1
      if (getCount === 1) return first.promise
      return jsonResponse(serverB)
    },
  })
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-loading'))
  const firstCall = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL)[0]
  assert.equal(firstCall.signal.aborted, false)
  const pending = page.pendingTimers()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].ms, 30000)
  await page.fireTimer(pending[0].id)
  assert.equal(firstCall.signal.aborted, true)
  assert.equal(page.pendingTimers().length, 0)
  const alert = findElement(page.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, 'loadFailed: requestTimeout')
  const retryButton = findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'retry')
  assert.ok(retryButton)
  retryButton.props.onClick()
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, '')
  assert.equal(page.pendingTimers().length, 0)
  // A late response from the timed-out GET cannot overwrite the retried state.
  await page.changeText('cfr-api-token', 'keep-token')
  first.resolve(jsonResponse(stale))
  await page.settle()
  assert.equal(hostnameInput(page).props.value, 'b.example.com')
  assert.equal(tokenInput(page).props.value, 'keep-token')
  assert.equal(noticeOf(page), undefined)
})

test('destructive actions fail closed when window.confirm is unavailable or does not return true', async () => {
  const stored = serverState({ enabled: false, publicHostname: 'dsh.example.com', apiTokenConfigured: true, tokenSource: 'stored' })
  const page = await mountSettings(stored, { noConfirm: true })
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === '清除已保存的 API Token'), undefined)
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === 'clearToken'), undefined)
  await page.clickCleanup()
  assert.equal(page.confirmCalls.length, 0)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  const truthy = await mountSettings(stored, { confirm: () => 'yes' })
  await truthy.clickCleanup()
  assert.equal(truthy.fetchCalls.filter((call) => call.method === 'POST').length, 0)
})

test('the single bundle Settings registration renders the update banner with the full style and one check', async () => {
  const page = await mountSettings(serverState({ enabled: true, publicHostname: 'dsh.example.com' }), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }),
    postResponse: async () => jsonResponse(serverState({ enabled: false, publicHostname: 'dsh.example.com' })),
  })
  const banner = findElement(page.tree, (node) => node.type === 'p' && node.props?.className === 'cfr-update')
  assert.ok(banner, 'the update banner is rendered inside the bundle Settings tab')
  assert.equal(banner.props.role, 'status')
  assert.match(banner.props.children, /0\.11\.0/)
  assert.match(banner.props.children, /0\.10\.8/)
  assert.match(banner.props.children, /easydsh-update/)
  const [bannerIntro, bannerCommand] = banner.props.children.split('\n')
  assert.equal(bannerIntro, 'EasyDSH 有新版本 0.11.0（当前 0.10.8），在终端运行下面命令获取更新：')
  assert.equal(bannerCommand, 'dsh plugin --profile desktop exec easydsh-update')
  assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
  const style = findElement(page.tree, (node) => node.type === 'style')
  assert.ok(style, 'the settings view injects the style that carries the banner rule')
  assert.match(String(style.props.children), /\.cfr-update \{/)
  assert.match(String(style.props.children), /white-space: pre-line/)
  // The banner is pinned under DSH's sticky page bar while the Settings tab scrolls,
  // stays below that bar (z-index 5), and falls back to normal flow on compact widths.
  const bannerRule = String(style.props.children).match(/\.cfr-update \{[^}]*\}/)?.[0] ?? ''
  assert.match(bannerRule, /position: sticky/)
  assert.match(bannerRule, /top: var\(--plugin-header-compact-height, 52px\)/)
  assert.match(bannerRule, /z-index: 4/)
  assert.match(String(style.props.children), /@media \(max-width: 767px\) \{ \.cfr-update \{ position: static; \} \}/)
  assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
  const posts = await page.clickDisable()
  assert.equal(posts.length, 1); assert.equal(posts[0].url, CONFIG_URL)
})

test('update reminder failures stay silent and leave the configuration form intact', async () => {
  for (const updateResponse of [
    async () => jsonResponse({ ok: true, current: '0.10.8', latest: '0.11.0', hasUpdate: false, checkedAt: 1 }),
    async () => jsonResponse({ ok: true, current: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }, 500),
    async () => nonJsonResponse(502),
    async () => { throw new Error('offline') },
  ]) {
    const page = await mountSettings(serverState(), { useDictionary: true, locale: 'zh', updateResponse })
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined)
    assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
    assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  }
})

test('the update reminder is checked once per mount across view switches', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }),
  })
  const updateGets = () => page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length
  assert.equal(updateGets(), 1)
  await page.setView('summary')
  assert.equal(page.tree, page.dictionaries.zh.summary)
  await page.setView('page')
  assert.equal(updateGets(), 1)
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-update'))
})

test('the update reminder never checks outside the full page view', async () => {
  for (const view of ['summary', undefined]) {
    const page = await mountSettings(serverState(), {
      view,
      useDictionary: true,
      locale: 'zh',
      updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }),
    })
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 0, String(view))
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined, String(view))
  }
})

test('the single registration renders the simplified settings form in the bundle Settings tab and the summary view stays short', async () => {
  const page = await mountSettings(serverState({ enabled: false, publicHostname: 'dsh.example.com' }), { useDictionary: true, locale: 'zh' })
  const zh = page.dictionaries.zh
  assert.ok(hostnameInput(page), 'the public hostname input is rendered')
  assert.ok(tokenInput(page), 'the Cloudflare API token input is rendered')
  assert.equal(findElement(page.tree, (node) => node.type === 'input' && node.props.type === 'checkbox'), undefined, 'no checkbox survives')
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-enabled'), undefined, 'the enable checkbox is gone')
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-delete-cloudflare'), undefined, 'the cloud delete checkbox is gone')
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-save-block'), undefined, 'the save block is gone')
  const rendered = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.type === 'function') return walk(node.type(node.props))
    if (node.type === 'h4' && node.props?.className === 'cfr-section-title') rendered.push(node.props.children)
    const children = node.props?.children
    for (const child of Array.isArray(children) ? children : [children]) walk(child)
  }
  walk(page.tree)
  assert.deepEqual(rendered, [zh.sectionGuide, zh.sectionAuto, zh.sectionCleanup])
  const buttons = []
  const collectButtons = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.type === 'function') return collectButtons(node.type(node.props))
    if (node.type === 'button') buttons.push(node.props.children)
    const children = node.props?.children
    for (const child of Array.isArray(children) ? children : [children]) collectButtons(child)
  }
  collectButtons(page.tree)
  assert.deepEqual(buttons, [zh.provision, zh.disable, zh.cleanup])
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === zh.save), undefined)
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === zh.resetForm), undefined)
  await page.setView('summary')
  assert.equal(page.tree, zh.summary)
})

test('the dictionaries drop the removed controls and never reference them again', async () => {
  const page = await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })
  const { zh, en } = page.dictionaries
  for (const key of ['save', 'saving', 'saved', 'saveHint', 'resetForm', 'sectionAccess', 'enabled', 'enabledHint', 'deleteCloudflare', 'deleteCloudflareHint', 'deleteCloudflareDirty', 'cleanupConfirm', 'cleanupDone', 'clearApiToken', 'clearApiTokenConfirm', 'clearApiTokenDirty', 'apiTokenCleared', 'sectionLifecycle', 'lifecycleHint', 'restartMacOnly']) {
    assert.equal(Object.hasOwn(zh, key), false, `zh still ships ${key}`)
    assert.equal(Object.hasOwn(en, key), false, `en still ships ${key}`)
  }
  for (const key of ['disable', 'disabling', 'disabledDone', 'cleanupNeedsHostname']) {
    assert.ok(zh[key]?.length > 0, `zh is missing ${key}`)
    assert.ok(en[key]?.length > 0, `en is missing ${key}`)
  }
  assert.equal(zh.disable, '停用')
  assert.equal(en.disable, 'Disable')
  assert.equal(zh.disabledDone, '已停用远程访问；已保存的凭据与 Cloudflare 云端资源保持不变。')
  assert.equal(en.disabledDone, 'Remote access is disabled; saved credentials and Cloudflare resources are unchanged.')
  for (const [key, text] of Object.entries(zh)) {
    if (key === 'saveFailed') continue
    assert.doesNotMatch(text, /「保存」|放弃修改|启用远程访问|取消勾选|同时删除 Cloudflare 资源|删除云端资源？/, `zh.${key} still references a removed control`)
  }
  for (const [key, text] of Object.entries(en)) {
    if (key === 'saveFailed') continue
    assert.doesNotMatch(text, /“Save”|\bSave\b|Discard|Enable remote access|Uncheck|Also delete Cloudflare/, `en.${key} still references a removed control`)
  }
  assert.match(zh.cleanupHint, /停用/)
  assert.match(zh.cleanupHint, /已保存的凭据/)
  assert.match(zh.cleanupHint, /共享 Tunnel 保留/)
  assert.match(zh.cleanupHint, /不可恢复/)
  assert.match(en.cleanupHint, /Disable/)
  assert.match(en.cleanupHint, /shared Tunnel is kept/)
  assert.match(en.cleanupHint, /cannot be undone/)
  assert.match(zh.cleanupDeleteConfirm, /\{hostname\}/)
  assert.match(zh.cleanupDeleteConfirm, /清除本地保存的凭据/)
  assert.match(zh.cleanupDeleteConfirm, /不可恢复/)
  assert.match(en.cleanupDeleteConfirm, /\{hostname\}/)
  assert.match(en.cleanupDeleteConfirm, /clear locally stored credentials/)
  assert.match(en.cleanupDeleteConfirm, /cannot be undone/)
  assert.match(zh.autoIntro, /自动保存、启用/)
  assert.match(en.autoIntro, /saves and enables/)
  assert.match(zh.provisionTokenFailed, /自动配置并启用/)
  assert.doesNotMatch(zh.provisionTokenFailed, /「保存」/)
  assert.match(en.provisionTokenFailed, /Configure and enable/)
  assert.doesNotMatch(en.provisionTokenFailed, /Save/)
  assert.match(zh.apiTokenHint, /自动配置时存入 DSH Credentials/)
  assert.match(en.apiTokenHint, /configure and enable remote access/)
  assert.match(zh.updateAvailable, /（当前 \{current\}），在终端运行下面命令获取更新：\ndsh plugin --profile desktop exec easydsh-update$/)
  assert.match(en.updateAvailable, /Run the command below in a terminal to get the update:\ndsh plugin --profile desktop exec easydsh-update$/)
  for (const key of [
    'sectionMaintenance', 'sectionPackages', 'restartOnly', 'updateAndRestart', 'updateAllAndRestart',
    'maintenanceHint', 'maintenancePlatformUnavailable', 'maintenanceLoading', 'maintenanceEmpty', 'maintenanceLoadFailed',
    'packageUpdateTo', 'packageUpToDate', 'packagesUpdateSummary',
    'restartConfirm', 'updateConfirm', 'updateAllConfirm',
    'restartWorking', 'restartUpdating', 'restartRestarting', 'restartReconnecting',
    'restartSameBootTimeout', 'restartTotalTimeout', 'restartAuthRequired', 'restartFailed', 'restartSubmitFailed',
    'restartFailedAutomation', 'restartErrorInvalidMode', 'restartErrorInvalidPackage', 'restartErrorPlatform',
    'restartErrorInProgress', 'restartErrorDshBusy', 'restartErrorBusyUnknown',
    'restartErrorUpdateUnavailable', 'restartErrorSpawnFailed', 'restartLastFailed', 'restartLastIncomplete',
  ]) {
    assert.ok(zh[key]?.length > 0, `zh is missing ${key}`)
    assert.ok(en[key]?.length > 0, `en is missing ${key}`)
  }
  assert.match(zh.packageUpdateTo, /^可更新到 \{latest\}$/)
  assert.match(en.packageUpdateTo, /^Update to \{latest\}$/)
  assert.match(zh.packageUpToDate, /^已是最新 \{latest\}$/)
  assert.match(en.packageUpToDate, /^Up to date \(\{latest\}\)$/)
  assert.match(zh.packagesUpdateSummary, /^\{count\} 个自写插件可更新：\{list\}$/)
  assert.match(en.packagesUpdateSummary, /^\{count\} self-authored plugin\(s\) can be updated: \{list\}$/)
  assert.equal(zh.sectionMaintenance, '重启与更新')
  assert.match(en.sectionMaintenance, /Restart/)
  assert.match(zh.maintenanceHint, /支持 macOS \/ Windows \/ Linux/)
  assert.match(zh.maintenanceHint, /macOS 请求 DSH 优雅退出/)
  assert.match(zh.maintenanceHint, /Windows 与 Linux 先请求退出、超时后强制结束 DSH 主进程再重新打开/)
  assert.match(zh.maintenanceHint, /强杀前会复查是否又有任务在运行/)
  assert.match(zh.maintenanceHint, /macOS 在请求退出前也会先复查/)
  assert.match(zh.maintenanceHint, /Cloudflare Access/)
  assert.match(zh.maintenanceHint, /有运行中任务或定时提醒时保持当前状态并提示/)
  assert.match(zh.maintenanceHint, /更新失败时不会重启/)
  assert.match(zh.maintenanceHint, /easydsh-restart\.log/)
  assert.match(en.maintenanceHint, /macOS, Windows and Linux are supported/)
  assert.match(en.maintenanceHint, /asked to quit gracefully/)
  assert.match(en.maintenanceHint, /main process is ended if it does not exit within the grace period/)
  assert.match(en.maintenanceHint, /re-checks whether tasks are running again right before it ends the main process/)
  assert.match(en.maintenanceHint, /Cloudflare Access/)
  assert.match(en.maintenanceHint, /running tasks or scheduled reminders keep the current state/)
  assert.match(en.maintenanceHint, /easydsh-restart\.log/)
  assert.match(zh.maintenancePlatformUnavailable, /暂无法一键重启 DSH/)
  assert.match(zh.maintenancePlatformUnavailable, /手动退出 DSH 并重新打开/)
  assert.doesNotMatch(zh.maintenancePlatformUnavailable, /仅支持 macOS|不支持/)
  assert.match(en.maintenancePlatformUnavailable, /One-click restart is not available on this platform/)
  assert.match(en.maintenancePlatformUnavailable, /quit DSH on the machine/)
  assert.match(zh.restartErrorPlatform, /暂无法一键重启 DSH/)
  assert.match(zh.restartErrorPlatform, /手动退出 DSH 并重新打开/)
  assert.doesNotMatch(zh.restartErrorPlatform, /仅支持 macOS|不支持/)
  assert.match(en.restartErrorPlatform, /not available on this platform/)
  assert.match(en.restartErrorPlatform, /quit DSH on the machine/)
  assert.equal(Object.hasOwn(zh, 'maintenanceMacOnly'), false)
  assert.equal(Object.hasOwn(en, 'maintenanceMacOnly'), false)
  assert.match(zh.updateConfirm, /\{name\}/)
  assert.match(en.updateConfirm, /\{name\}/)
  assert.match(zh.updateAllConfirm, /\{packages\}/)
  assert.match(en.updateAllConfirm, /\{packages\}/)
  assert.match(zh.restartConfirm, /仅重启/)
  assert.match(en.restartConfirm, /Restart DSH now/)
  assert.match(zh.restartLastFailed, /^上一次重启未完成（\{reason\}）/)
  assert.match(zh.restartLastFailed, /可重试/)
  assert.match(zh.restartLastFailed, /easydsh-restart\.log/)
  assert.match(en.restartLastFailed, /^The last restart did not finish \(\{reason\}\)/)
  assert.match(en.restartLastFailed, /easydsh-restart\.log/)
})

test('the global settings page registers on settings.section and lists restart plus owned plugin updates', async () => {
  const packages = [
    maintenancePackage({ name: 'easydsh', version: '0.11.13', spec: 'github:chenpey/easysuite#main&path:/easydsh' }),
    maintenancePackage({ name: 'my-notes', version: '0.2.0', spec: 'github:chenpey/easysuite#main&path:/my-notes' }),
  ]
  const page = await mountMaintenance(maintenanceState({ packages }), { useDictionary: true, locale: 'zh' })
  const zh = page.dictionaries.zh
  const section = page.registeredSlots[1]
  assert.equal(section.name, 'settings.section')
  assert.equal(section.id, 'easydsh-maintenance')
  assert.equal(section.order, 90)
  assert.equal(section.locale, 'easydsh')
  assert.equal(typeof section.label, 'function')
  assert.equal(section.label(), zh.sectionMaintenance)
  assert.equal(zh.sectionMaintenance, '重启与更新')
  const pageTitle = findElement(page.tree, (node) => node.type === 'h2' && node.props?.className === 'cfr-page-title')
  assert.equal(pageTitle.props.children, zh.sectionMaintenance)
  const english = await mountMaintenance(maintenanceState(), { useDictionary: true, locale: 'en' })
  assert.equal(english.registeredSlots[1].label(), english.dictionaries.en.sectionMaintenance)
  assert.match(english.dictionaries.en.sectionMaintenance, /Restart/)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 1)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  // Action buttons: restart only, one update button per installed owned plugin, update all.
  const buttons = buttonsOf(page)
  assert.deepEqual(buttons.map((button) => button.props.children), [
    zh.restartOnly, zh.updateAndRestart, zh.updateAndRestart, zh.updateAllAndRestart,
  ])
  assert.deepEqual(buttons.map((button) => button.props.disabled), [false, false, false, false])
  assert.equal(buttons[0].props['aria-describedby'], 'cfr-maintenance-hint')
  assert.equal(buttons[1].props['aria-label'], `${zh.updateAndRestart} easydsh`)
  assert.equal(buttons[2].props['aria-label'], `${zh.updateAndRestart} my-notes`)
  const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint')
  assert.equal(hint.props.children, zh.maintenanceHint)
  assert.match(zh.maintenanceHint, /支持 macOS \/ Windows \/ Linux/)
  assert.match(zh.maintenanceHint, /Cloudflare Access/)
  assert.match(zh.maintenanceHint, /有运行中任务或定时提醒时保持当前状态并提示/)
  assert.match(zh.maintenanceHint, /更新失败时不会重启/)
  assert.match(zh.maintenanceHint, /easydsh-restart\.log/)
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === '0.11.13 · github:chenpey/easysuite#main&path:/easydsh'))
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === '0.2.0 · github:chenpey/easysuite#main&path:/my-notes'))
  // The old bundle Settings tab section is gone from the page and the dictionaries.
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-lifecycle-heading'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-lifecycle-hint'), undefined)
  assert.equal(Object.hasOwn(zh, 'sectionLifecycle'), false)
})

test('the maintenance page disables every action when the host reports platformCanRestart: false', async () => {
  const page = await mountMaintenance(maintenanceState({ platformCanRestart: false }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => {
      throw new Error('must not post when platformCanRestart is false')
    },
  })
  const zh = page.dictionaries.zh
  const buttons = buttonsOf(page)
  assert.deepEqual(buttons.map((button) => button.props.children), [
    zh.restartOnly, zh.updateAndRestart, zh.updateAllAndRestart,
  ])
  for (const button of buttons) assert.equal(button.props.disabled, true, String(button.props.children))
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint').props.children, zh.maintenancePlatformUnavailable)
  assert.match(zh.maintenancePlatformUnavailable, /暂无法一键重启 DSH/)
  assert.match(zh.maintenancePlatformUnavailable, /手动退出 DSH 并重新打开/)
  for (const button of buttons) button.props.onClick()
  await page.settle()
  assert.equal(page.confirmCalls.length, 0)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  assert.deepEqual(page.pendingTimers(), [])
  const english = await mountMaintenance(maintenanceState({ platformCanRestart: false }), {
    useDictionary: true,
    locale: 'en',
    postResponse: async () => {
      throw new Error('must not post when platformCanRestart is false')
    },
  })
  const en = english.dictionaries.en
  const enButtons = buttonsOf(english)
  assert.deepEqual(enButtons.map((button) => button.props.children), [
    en.restartOnly, en.updateAndRestart, en.updateAllAndRestart,
  ])
  for (const button of enButtons) assert.equal(button.props.disabled, true, String(button.props.children))
  assert.equal(findElement(english.tree, (node) => node.props?.id === 'cfr-maintenance-hint').props.children, en.maintenancePlatformUnavailable)
  assert.match(en.maintenancePlatformUnavailable, /One-click restart is not available on this platform/)
  for (const button of enButtons) button.props.onClick()
  await english.settle()
  assert.equal(english.confirmCalls.length, 0)
  assert.equal(english.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  assert.deepEqual(english.pendingTimers(), [])
})

test('maintenance actions stay available to the remote read-only owner through Cloudflare Access', async () => {
  let bootId = 'boot-1'
  const page = await mountMaintenance(maintenanceState({ platformCanRestart: true }), {
    server: serverState({ canSave: false, bootId: 'boot-1' }),
    useDictionary: true,
    locale: 'zh',
    location: { reload: () => {} },
    postResponse: async () => jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
    getResponse: async () => jsonResponse(serverState({ canSave: false, bootId })),
  })
  const zh = page.dictionaries.zh
  const buttons = buttonsOf(page)
  assert.deepEqual(buttons.map((button) => button.props.disabled), [false, false, false])
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-readonly'), undefined)
  await page.clickButton(zh.restartOnly)
  const posts = page.fetchCalls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, RESTART_URL)
  assert.deepEqual(posts[0].body, { mode: 'restart' })
  // The poll uses the same read-only config endpoint and still sees the new bootId.
  bootId = 'boot-2'
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(noticeOf(page).props.children, zh.restartReconnecting)
})

test('maintenance list loading reports failures, retries, and shows an empty owned-plugin list', async () => {
  let attempts = 0
  const flaky = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: async () => {
      attempts += 1
      if (attempts === 1) return jsonResponse({ ok: false, code: 'internal', error: '维护信息暂时不可用' }, 500)
      return jsonResponse(maintenanceState({ packages: [] }))
    },
  })
  const zh = flaky.dictionaries.zh
  assert.equal(flaky.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 1)
  let alert = findElement(flaky.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, `${zh.maintenanceLoadFailed}: 维护信息暂时不可用`)
  assert.deepEqual(buttonsOf(flaky).map((button) => button.props.children), [zh.retry], 'a failed load offers only retry')
  await flaky.clickButton(zh.retry)
  assert.equal(flaky.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 2)
  assert.equal(findElement(flaky.tree, (node) => node.props?.role === 'alert'), undefined)
  assert.equal(findElement(flaky.tree, (node) => node.props?.className === 'cfr-hint' && node.props.children === zh.maintenanceEmpty)?.props.children, zh.maintenanceEmpty)
  const buttons = buttonsOf(flaky)
  assert.deepEqual(buttons.map((button) => button.props.children), [zh.restartOnly, zh.updateAllAndRestart])
  assert.equal(buttons[0].props.disabled, false, 'restart only stays available without owned plugins')
  assert.equal(buttons[1].props.disabled, true, 'nothing to update when the owned-plugin list is empty')
  buttons[1].props.onClick()
  await flaky.settle()
  assert.equal(flaky.confirmCalls.length, 0)
  assert.equal(flaky.fetchCalls.filter((call) => call.method === 'POST').length, 0)

  const nonJson = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: async () => nonJsonResponse(502),
  })
  alert = findElement(nonJson.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, `${nonJson.dictionaries.zh.maintenanceLoadFailed}: HTTP 502`)
  const malformed = await mountMaintenance({ ...maintenanceState(), packages: 'bad' }, { useDictionary: true, locale: 'zh' })
  alert = findElement(malformed.tree, (node) => node.props?.role === 'alert')
  assert.equal(alert.props.children, `${malformed.dictionaries.zh.maintenanceLoadFailed}: ${malformed.dictionaries.zh.invalidResponse}`)
  const empty = await mountMaintenance(maintenanceState({ packages: [] }), { useDictionary: true, locale: 'zh' })
  assert.equal(findElement(empty.tree, (node) => node.props?.className === 'cfr-hint' && node.props.children === empty.dictionaries.zh.maintenanceEmpty)?.props.children, empty.dictionaries.zh.maintenanceEmpty)
})

test('the maintenance list shows loading while pending and never acts before it resolves', async () => {
  const pending = deferred()
  const page = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: () => pending.promise,
  })
  const zh = page.dictionaries.zh
  const hint = findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint')
  assert.equal(hint.props.children, zh.maintenanceLoading)
  assert.equal(hint.props.role, 'status')
  const loadingButtons = buttonsOf(page)
  assert.deepEqual(loadingButtons.map((button) => button.props.children), [zh.restartOnly, zh.updateAllAndRestart])
  for (const button of loadingButtons) {
    assert.equal(button.props.disabled, true, String(button.props.children))
    button.props.onClick()
  }
  await page.settle()
  assert.equal(page.confirmCalls.length, 0)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  pending.resolve(jsonResponse(maintenanceState()))
  await page.settle()
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint').props.children, zh.maintenanceHint)
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false])
})

test('the plugin list shows each package upstream latest version and a section reminder for pending updates', async () => {
  const packages = [
    maintenancePackage({ name: 'easydsh', version: '0.12.2', spec: 'github:chenpey/easysuite#main&path:/easydsh' }),
    maintenancePackage({ name: 'easydev', version: '0.43.0', spec: 'github:chenpey/easydev' }),
  ]
  const updatePayload = {
    ok: true,
    checkedAt: 1,
    packages: [
      { name: 'easydsh', latest: '0.13.0', hasUpdate: true },
      { name: 'easydev', latest: '0.44.0', hasUpdate: true },
    ],
  }
  const page = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'zh',
    packageUpdates: updatePayload,
  })
  const zh = page.dictionaries.zh
  const summary = findElement(page.tree, (node) => node.props?.className === 'cfr-update cfr-packages-summary')
  assert.ok(summary, 'the section reminder is rendered above the plugin list')
  assert.equal(summary.props.role, 'status')
  assert.equal(summary.props.children, '2 个自写插件可更新：easydsh 0.13.0、easydev 0.44.0')
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update' && node.props.children === zh.packageUpdateTo.replace('{latest}', '0.13.0'))?.props.children, '可更新到 0.13.0')
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update' && node.props.children === '可更新到 0.44.0')?.props.children, '可更新到 0.44.0')
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-current'), undefined, 'no up-to-date line while an update is pending')
  // The installed version and spec line stay exactly as before, and the action
  // buttons (behaviour, disabled state, order) are untouched by the reminder.
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === '0.43.0 · github:chenpey/easydev'))
  assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === '0.12.2 · github:chenpey/easysuite#main&path:/easydsh'))
  assert.deepEqual(buttonsOf(page).map((button) => button.props.children), [
    zh.restartOnly, zh.updateAndRestart, zh.updateAndRestart, zh.updateAllAndRestart,
  ])
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false, false])
  assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
  const gets = page.fetchCalls.filter((call) => call.method === 'GET' && call.url === PACKAGE_UPDATES_URL)
  assert.equal(gets.length, 1)
  assert.equal(gets[0].credentials, 'same-origin')
  assert.equal(gets[0].cache, 'no-store')
  assert.ok(gets[0].signal, 'the background check carries an abort signal')

  const english = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'en',
    packageUpdates: updatePayload,
  })
  const englishSummary = findElement(english.tree, (node) => node.props?.className === 'cfr-update cfr-packages-summary')
  assert.equal(englishSummary.props.children, '2 self-authored plugin(s) can be updated: easydsh 0.13.0, easydev 0.44.0')
  assert.ok(findElement(english.tree, (node) => node.props?.className === 'cfr-package-update' && node.props.children === 'Update to 0.44.0'))
})

test('an up-to-date plugin shows its latest version muted and renders no section reminder', async () => {
  const packages = [maintenancePackage({ name: 'easydsh', version: '0.12.2' })]
  const page = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'zh',
    packageUpdates: { ok: true, checkedAt: 1, packages: [{ name: 'easydsh', latest: '0.12.2', hasUpdate: false }] },
  })
  const zh = page.dictionaries.zh
  const row = findElement(page.tree, (node) => node.props?.className === 'cfr-package-current')
  assert.ok(row, 'the up-to-date line is rendered on the package row')
  assert.equal(row.props.children, zh.packageUpToDate.replace('{latest}', '0.12.2'))
  assert.equal(row.props.children, '已是最新 0.12.2')
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
})

test('a mixed latest-version payload renders only the known versions and lists only pending updates in the reminder', async () => {
  const packages = [
    maintenancePackage({ name: 'easydsh', version: '0.12.2' }),
    maintenancePackage({ name: 'easydev', version: '0.43.0', spec: 'github:chenpey/easydev' }),
    maintenancePackage({ name: 'broken', version: null, spec: 'github:chenpey/broken#main', updatable: false }),
  ]
  const page = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'zh',
    packageUpdates: {
      ok: true,
      checkedAt: 1,
      packages: [
        { name: 'easydsh', latest: '0.12.2', hasUpdate: false },
        { name: 'easydev', latest: '0.44.0', hasUpdate: true },
        // An unreadable installed version still reaches a latest version from
        // GitHub, so the entry carries a comparison error: it must stay silent
        // instead of claiming 「已是最新 0.5.0」.
        { name: 'broken', latest: '0.5.0', hasUpdate: false, error: 'installed version is missing or not a valid x.y.z version' },
      ],
    },
  })
  const summary = findElement(page.tree, (node) => node.props?.className === 'cfr-update cfr-packages-summary')
  assert.equal(summary.props.children, '1 个自写插件可更新：easydev 0.44.0')
  const rendered = []
  const collect = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (typeof node.type === 'function') return collect(node.type(node.props))
    if (node.props?.className === 'cfr-package-update' || node.props?.className === 'cfr-package-current') rendered.push(node.props.children)
    for (const child of Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]) collect(child)
  }
  collect(page.tree)
  assert.deepEqual(rendered, ['已是最新 0.12.2', '可更新到 0.44.0'], 'the failed package renders no latest-version line')
})

test('a failing or malformed latest-version check renders nothing new and stays silent', async () => {
  for (const [label, packageUpdatesResponse] of [
    ['HTTP 500', async () => jsonResponse({ ok: false, error: 'boom' }, 500)],
    ['non-JSON body', async () => nonJsonResponse(502)],
    ['offline fetch', async () => { throw new Error('offline') }],
    ['ok is not true', async () => jsonResponse({ ok: false, packages: [] })],
    ['packages is not a list', async () => jsonResponse({ ok: true, packages: 'bad' })],
    ['malformed entry', async () => jsonResponse({ ok: true, packages: [{ name: 'easydsh', latest: 7, hasUpdate: 'yes' }] })],
    ['update without latest', async () => jsonResponse({ ok: true, packages: [{ name: 'easydsh', latest: null, hasUpdate: true }] })],
    ['failed check entry', async () => jsonResponse({ ok: true, packages: [{ name: 'easydsh', latest: null, hasUpdate: false, error: 'offline' }] })],
  ]) {
    const page = await mountMaintenance(maintenanceState(), {
      useDictionary: true,
      locale: 'zh',
      packageUpdatesResponse,
    })
    const zh = page.dictionaries.zh
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update'), undefined, label)
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-current'), undefined, label)
    assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined, label)
    assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined, label)
    assert.equal(findElement(page.tree, (node) => String(node.props?.className ?? '').includes('cfr-notice')), undefined, label)
    assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === '0.11.13 · github:chenpey/easysuite#main&path:/easydsh'), label)
    assert.deepEqual(buttonsOf(page).map((button) => button.props.children), [zh.restartOnly, zh.updateAndRestart, zh.updateAllAndRestart], label)
    assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false], label)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === PACKAGE_UPDATES_URL).length, 1, label)
  }
})

test('the latest-version check runs once per mount after the panel renders and renders nothing while pending', async () => {
  const pending = deferred()
  const page = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    packageUpdatesResponse: () => pending.promise,
  })
  const updatesGets = () => page.fetchCalls.filter((call) => call.method === 'GET' && call.url === PACKAGE_UPDATES_URL)
  assert.equal(updatesGets().length, 1)
  // The panel is already rendered and interactive; nothing latest-version-shaped
  // shows while the background answer is pending (no placeholder, no flicker).
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false])
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-current'), undefined)
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-update'), undefined)
  const signal = updatesGets()[0].signal
  pending.resolve(jsonResponse({ ok: true, checkedAt: 1, packages: [{ name: 'easydsh', latest: '0.13.0', hasUpdate: true }] }))
  await page.settle()
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update').props.children, '可更新到 0.13.0')
  await page.settle()
  await page.settle()
  assert.equal(updatesGets().length, 1, 're-renders never re-check the latest versions')
  assert.equal(signal.aborted, false)
  page.unmount()
  assert.equal(signal.aborted, true, 'unmount aborts the background check')
})

test('the latest-version check waits for the maintenance panel and never runs when the panel fails', async () => {
  const pending = deferred()
  const page = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: () => pending.promise,
    packageUpdates: { ok: true, checkedAt: 1, packages: [{ name: 'easydsh', latest: '0.13.0', hasUpdate: true }] },
  })
  assert.equal(page.fetchCalls.filter((call) => call.url === PACKAGE_UPDATES_URL).length, 0)
  pending.resolve(jsonResponse(maintenanceState()))
  await page.settle()
  assert.equal(page.fetchCalls.filter((call) => call.url === PACKAGE_UPDATES_URL).length, 1)
  assert.equal(findElement(page.tree, (node) => node.props?.className === 'cfr-package-update').props.children, '可更新到 0.13.0')

  const failed = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: async () => jsonResponse({ ok: false, error: '维护信息暂时不可用' }, 500),
    packageUpdates: { ok: true, checkedAt: 1, packages: [{ name: 'easydsh', latest: '0.13.0', hasUpdate: true }] },
  })
  assert.equal(failed.fetchCalls.filter((call) => call.url === PACKAGE_UPDATES_URL).length, 0, 'no latest-version check without panel data')
})

test('maintenance actions ask for confirmation with the affected packages and cancelling sends no request', async () => {
  const packages = [
    maintenancePackage({ name: 'easydsh', version: '0.11.13', spec: 'github:chenpey/easysuite#main&path:/easydsh' }),
    maintenancePackage({ name: 'my-notes', version: '0.2.0', spec: 'github:chenpey/easysuite#main&path:/my-notes' }),
  ]
  const page = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'zh',
    confirm: () => false,
    postResponse: async () => jsonResponse({ ok: false, error: 'must not post' }, 500),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.restartOnly)
  assert.equal(page.confirmCalls[0], zh.restartConfirm)
  assert.match(zh.restartConfirm, /仅重启/)
  await clickNode(page, buttonByLabel(page, `${zh.updateAndRestart} easydsh`))
  assert.equal(page.confirmCalls[1], zh.updateConfirm.replace('{name}', 'easydsh'))
  assert.match(zh.updateConfirm, /更新失败时不会重启/)
  await clickNode(page, buttonByLabel(page, `${zh.updateAndRestart} my-notes`))
  assert.equal(page.confirmCalls[2], zh.updateConfirm.replace('{name}', 'my-notes'))
  await page.clickButton(zh.updateAllAndRestart)
  assert.equal(page.confirmCalls[3], zh.updateAllConfirm.replace('{packages}', 'easydsh, my-notes'))
  assert.match(page.confirmCalls[3], /easydsh, my-notes/)
  assert.equal(page.confirmCalls.length, 4)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(noticeOf(page), undefined)

  const noConfirm = await mountMaintenance(maintenanceState({ packages }), {
    useDictionary: true,
    locale: 'zh',
    noConfirm: true,
    postResponse: async () => jsonResponse({ ok: false, error: 'must not post' }, 500),
  })
  for (const button of buttonsOf(noConfirm)) button.props.onClick()
  await noConfirm.settle()
  assert.equal(noConfirm.fetchCalls.filter((call) => call.method === 'POST').length, 0)
  assert.equal(noConfirm.confirmCalls.length, 0)
  assert.deepEqual(noConfirm.pendingTimers(), [])
  // A package listed as not updatable keeps its row but its button is disabled.
  const notUpdatable = await mountMaintenance(maintenanceState({
    packages: [maintenancePackage({ name: 'easy-broken', version: null, spec: 'github:chenpey/easysuite#main&path:/broken', updatable: false })],
  }), { useDictionary: true, locale: 'zh' })
  const zh2 = notUpdatable.dictionaries.zh
  const broken = buttonsOf(notUpdatable)
  assert.deepEqual(broken.map((button) => button.props.children), [zh2.restartOnly, zh2.updateAndRestart, zh2.updateAllAndRestart])
  assert.equal(broken[1].props.disabled, true)
  assert.equal(broken[2].props.disabled, true)
  assert.ok(findElement(notUpdatable.tree, (node) => node.props?.className === 'cfr-package-spec' && node.props.children === 'github:chenpey/easysuite#main&path:/broken'))
})

test('a dropped restart POST never claims DSH kept running or echoes the raw error', async () => {
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => {
      throw new TypeError('Failed to fetch')
    },
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateAllAndRestart)
  const notice = noticeOf(page)
  assert.equal(notice.props.children, zh.restartSubmitFailed)
  assert.equal(notice.props.role, 'alert')
  assert.doesNotMatch(String(notice.props.children), /Failed to fetch|保持运行|restart\.log/)
  assert.deepEqual(page.pendingTimers(), [])
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false], 'buttons recover after a dropped request')
})

test('a 202 restart-only polls /config every 2.5s and reloads the page once when the bootId changes', async () => {
  let bootId = 'boot-1'
  let reloads = 0
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    location: { reload: () => { reloads += 1 } },
    postResponse: async (url) => {
      assert.equal(url, RESTART_URL)
      return jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202)
    },
    getResponse: async () => jsonResponse(serverState({ bootId })),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.restartOnly)
  const posts = page.fetchCalls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, RESTART_URL)
  assert.deepEqual(posts[0].body, { mode: 'restart' })
  assert.equal(noticeOf(page).props.children, zh.restartRestarting)
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [true, true, true], 'every action stays disabled while polling')
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 2500)
  // Same boot still answering: keep polling.
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(reloads, 0)
  assert.equal(page.pendingTimers().length, 1)
  // The host restarted: a new bootId ends polling and reloads exactly once.
  bootId = 'boot-2'
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(reloads, 1)
  assert.equal(noticeOf(page).props.children, zh.restartReconnecting)
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 2)
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 1)
})

test('update-and-restart sends the package name or all:true and polls with the update timeout', async () => {
  let bootId = 'boot-1'
  let reloads = 0
  const posts = []
  const packages = [
    maintenancePackage({ name: 'easydsh', version: '0.11.13', spec: 'github:chenpey/easysuite#main&path:/easydsh' }),
    maintenancePackage({ name: 'my-notes', version: '0.2.0', spec: 'github:chenpey/easysuite#main&path:/my-notes' }),
  ]
  const page = await mountMaintenance(maintenanceState({ packages, bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    location: { reload: () => { reloads += 1 } },
    postResponse: async (url, init) => {
      assert.equal(url, RESTART_URL)
      posts.push(JSON.parse(init.body))
      return jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202)
    },
    getResponse: async () => jsonResponse(serverState({ bootId })),
  })
  const zh = page.dictionaries.zh
  await clickNode(page, buttonByLabel(page, `${zh.updateAndRestart} easydsh`))
  assert.deepEqual(posts, [{ mode: 'update-and-restart', name: 'easydsh' }])
  assert.equal(noticeOf(page).props.children, zh.restartUpdating)
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 2500)
  bootId = 'boot-2'
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(reloads, 1)
  assert.equal(noticeOf(page).props.children, zh.restartReconnecting)
  assert.deepEqual(page.pendingTimers(), [])

  // A package whose version is unreadable never appears in the 「全部更新」 confirm text.
  const mixedPage = await mountMaintenance(maintenanceState({
    bootId: 'boot-1',
    packages: [
      maintenancePackage({ name: 'easydsh' }),
      maintenancePackage({ name: 'easy-broken', version: null, spec: 'github:chenpey/easysuite#main&path:/broken', updatable: false }),
    ],
  }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
    getResponse: async () => jsonResponse(serverState({ bootId: 'boot-1' })),
  })
  await mixedPage.clickButton(zh.updateAllAndRestart)
  assert.equal(mixedPage.confirmCalls[0], zh.updateAllConfirm.replace('{packages}', 'easydsh'))
  assert.doesNotMatch(mixedPage.confirmCalls[0], /easy-broken/)

  // 「全部更新并重启」 sends { mode, all: true } and confirms the package list.
  const allPage = await mountMaintenance(maintenanceState({ packages, bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async (url, init) => {
      posts.push(JSON.parse(init.body))
      return jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh', 'my-notes'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202)
    },
    getResponse: async () => jsonResponse(serverState({ bootId: 'boot-1' })),
  })
  await allPage.clickButton(zh.updateAllAndRestart)
  assert.equal(allPage.confirmCalls[0], zh.updateAllConfirm.replace('{packages}', 'easydsh, my-notes'))
  assert.deepEqual(posts[1], { mode: 'update-and-restart', all: true })
  assert.equal(noticeOf(allPage).props.children, zh.restartUpdating)
  assert.equal(allPage.pendingTimers().length, 1)
  // While polling, re-entrant clicks neither confirm nor post again.
  const postsBefore = allPage.fetchCalls.filter((call) => call.method === 'POST').length
  const confirmsBefore = allPage.confirmCalls.length
  for (const button of buttonsOf(allPage)) button.props.onClick()
  await allPage.settle()
  assert.equal(allPage.fetchCalls.filter((call) => call.method === 'POST').length, postsBefore)
  assert.equal(allPage.confirmCalls.length, confirmsBefore)
  assert.equal(allPage.pendingTimers().length, 1)
  // Same boot: update polling keeps waiting well past the restart-only budget.
  for (let index = 0; index < 20; index += 1) {
    allPage.advanceClock(2500)
    await allPage.fireTimer(allPage.pendingTimers()[0].id)
  }
  assert.equal(allPage.pendingTimers().length, 1, 'update-and-restart polling is still waiting at 50s')
})

test('a failed helper phase stops polling at once and shows the localized reason', async () => {
  for (const [code, expectedKey] of [
    ['update-failed', 'restartFailed'],
    ['pnpm-missing', 'restartFailed'],
    ['automation-denied', 'restartFailedAutomation'],
    ['quit-timeout', 'restartFailed'],
    ['open-failed', 'restartFailed'],
    ['busy-again', 'restartErrorDshBusy'],
    ['unknown', 'restartFailed'],
  ]) {
    const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
      getResponse: () => jsonResponse({ ...serverState({ bootId: 'boot-1' }), restart: { phase: 'failed', code } }),
    })
    const zh = page.dictionaries.zh
    await page.clickButton(zh.updateAllAndRestart)
    assert.equal(page.pendingTimers().length, 1, code)
    page.advanceClock(2500)
    await page.fireTimer(page.pendingTimers()[0].id)
    assert.equal(page.pendingTimers().length, 0, code)
    const expected = expectedKey === 'restartFailed' ? zh.restartFailed.replace('{code}', code) : zh[expectedKey]
    assert.equal(noticeOf(page).props.children, expected, code)
    if (code === 'busy-again') {
      assert.match(String(noticeOf(page).props.children), /有正在运行的任务或定时提醒/)
      assert.equal(String(noticeOf(page).props.children).includes('busy-again'), false, 'busy-again reuses the busy wording, never the raw code')
    }
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 1, code)
    assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false], code)
  }
})

test('a persisted failed last restart is announced above the plugin list with the mapped reason', async () => {
  for (const [code, reasonKey] of [
    ['update-failed', 'update-failed'],
    ['pnpm-missing', 'pnpm-missing'],
    ['quit-timeout', 'quit-timeout'],
    ['open-failed', 'open-failed'],
    ['unknown', 'unknown'],
    ['automation-denied', 'restartFailedAutomation'],
    ['busy-again', 'restartErrorDshBusy'],
    // An unrecognized host code stays a failure and collapses to `unknown`.
    ['mystery-code', 'unknown'],
  ]) {
    const page = await mountMaintenance(maintenanceState({
      lastRestart: { phase: 'failed', code, startedAt: 1_000, finishedAt: 2_000 },
    }), { useDictionary: true, locale: 'zh' })
    const zh = page.dictionaries.zh
    const reason = Object.hasOwn(zh, reasonKey) ? zh[reasonKey] : reasonKey
    const banner = findElement(page.tree, (node) => node.props?.id === 'cfr-last-restart')
    assert.ok(banner, `${code} must show the persisted failure`)
    assert.equal(banner.props.role, 'alert', code)
    assert.equal(banner.props.className, 'cfr-notice cfr-notice-error', code)
    assert.equal(banner.props.children, zh.restartLastFailed.replace('{reason}', reason), code)
    assert.match(String(banner.props.children), /^上一次重启未完成（/, code)
    assert.match(String(banner.props.children), /可重试，详情见 easydsh-restart\.log。$/, code)
    if (code === 'busy-again') {
      assert.match(String(banner.props.children), /有正在运行的任务或定时提醒/, 'busy-again reuses the busy wording')
      assert.equal(String(banner.props.children).includes('busy-again'), false, 'busy-again never shows the raw code')
    }
    if (code === 'automation-denied') assert.match(String(banner.props.children), /系统设置 → 隐私与安全性 → 自动化/)
    // The banner sits above the owned-plugin list and leaves the page usable.
    const order = []
    const collect = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return
      if (typeof node.type === 'function') return collect(node.type(node.props))
      if (node.props?.id === 'cfr-last-restart') order.push('banner')
      if (node.props?.className === 'cfr-packages') order.push('packages')
      const children = node.props?.children
      for (const child of Array.isArray(children) ? children : [children]) collect(child)
    }
    collect(page.tree)
    assert.deepEqual(order, ['banner', 'packages'], code)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 1, code)
    const buttons = buttonsOf(page)
    assert.deepEqual(buttons.map((button) => button.props.children), [
      zh.restartOnly, zh.updateAndRestart, zh.updateAllAndRestart,
    ], code)
    assert.deepEqual(buttons.map((button) => button.props.disabled), [false, false, false], code)
    assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint').props.children, zh.maintenanceHint, code)
  }
  const english = await mountMaintenance(maintenanceState({
    lastRestart: { phase: 'failed', code: 'open-failed', startedAt: 1_000, finishedAt: 2_000 },
  }), { useDictionary: true, locale: 'en' })
  const en = english.dictionaries.en
  const enBanner = findElement(english.tree, (node) => node.props?.id === 'cfr-last-restart')
  assert.ok(enBanner, 'the English page shows the persisted failure too')
  assert.equal(enBanner.props.children, en.restartLastFailed.replace('{reason}', 'open-failed'))
  assert.match(String(enBanner.props.children), /^The last restart did not finish \(open-failed\)/)
  assert.match(String(enBanner.props.children), /easydsh-restart\.log/)
  assert.equal(findElement(english.tree, (node) => node.props?.role === 'alert'), enBanner)
})

test('a finished, absent or malformed last restart shows no banner and keeps the page working', async () => {
  const quiet = [
    null,
    { phase: 'done', code: 'unknown', startedAt: 1, finishedAt: 2 },
    // Malformed history is treated as "no history" instead of failing the page.
    'failed',
    [],
    {},
    { phase: 'failed' },
    { phase: 'failed', startedAt: '1' },
    { phase: 'exploded', code: 'open-failed', startedAt: 1, finishedAt: 2 },
    { phase: 2, code: 'open-failed', startedAt: 1, finishedAt: 2 },
  ]
  for (const lastRestart of quiet) {
    const label = JSON.stringify(lastRestart) ?? String(lastRestart)
    const page = await mountMaintenance({ ...maintenanceState(), lastRestart }, { useDictionary: true, locale: 'zh' })
    const zh = page.dictionaries.zh
    assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-last-restart'), undefined, label)
    assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined, label)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === MAINTENANCE_URL).length, 1, label)
    const buttons = buttonsOf(page)
    assert.deepEqual(buttons.map((button) => button.props.children), [
      zh.restartOnly, zh.updateAndRestart, zh.updateAllAndRestart,
    ], label)
    assert.deepEqual(buttons.map((button) => button.props.disabled), [false, false, false], label)
    assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-maintenance-hint').props.children, zh.maintenanceHint, label)
    assert.ok(findElement(page.tree, (node) => node.props?.className === 'cfr-packages'), label)
  }
  // A host that predates the field omits `lastRestart` entirely.
  const withoutField = maintenanceState()
  delete withoutField.lastRestart
  const bare = await mountMaintenance(withoutField, { useDictionary: true, locale: 'zh' })
  assert.equal(findElement(bare.tree, (node) => node.props?.id === 'cfr-last-restart'), undefined)

  // A missing finish time means the previous restart never ended.
  const interrupted = await mountMaintenance({
    ...maintenanceState(),
    lastRestart: { phase: 'updating', startedAt: 1 },
  }, { useDictionary: true, locale: 'zh' })
  const zh = interrupted.dictionaries.zh
  const banner = findElement(interrupted.tree, (node) => node.props?.id === 'cfr-last-restart')
  assert.match(String(banner.props.children), /^上一次重启未完成（可能被中断）；可重试，详情见 easydsh-restart\.log。$/)
  assert.equal(banner.props.role, 'alert')

  // While a restart is already running here, its own notice is the only one.
  const inFlight = await mountMaintenance({
    ...maintenanceState({ restart: { phase: 'updating' } }),
    lastRestart: { phase: 'restarting', startedAt: 1 },
  }, { useDictionary: true, locale: 'zh' })
  assert.equal(findElement(inFlight.tree, (node) => node.props?.id === 'cfr-last-restart'), undefined)
})

test('polling distinguishes the same-boot timeout from the total timeout', async () => {
  const same = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
  })
  await same.clickButton(same.dictionaries.zh.restartOnly)
  let polls = 0
  while (same.pendingTimers().length > 0) {
    same.advanceClock(2500)
    await same.fireTimer(same.pendingTimers()[0].id)
    polls += 1
    assert.ok(polls <= 120, 'same-boot polling must stop on its own')
  }
  assert.equal(polls, 64, '160s / 2.5s polls while the same boot keeps answering')
  assert.equal(noticeOf(same).props.children, same.dictionaries.zh.restartSameBootTimeout)

  const offline = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    getResponse: () => {
      throw new Error('connection refused')
    },
    postResponse: async () => jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
  })
  await offline.clickButton(offline.dictionaries.zh.updateAllAndRestart)
  polls = 0
  while (offline.pendingTimers().length > 0) {
    offline.advanceClock(2500)
    await offline.fireTimer(offline.pendingTimers()[0].id)
    polls += 1
    assert.ok(polls <= 200, 'total polling must stop on its own')
  }
  assert.equal(polls, 168, '420s / 2.5s polls when the host cannot be reached')
  assert.equal(noticeOf(offline).props.children, offline.dictionaries.zh.restartTotalTimeout)
})

test('a single poll carries a 5s timeout and a timed-out poll keeps polling', async () => {
  let polls = 0
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
    getResponse: (url, init) => {
      polls += 1
      if (polls === 1) {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
        })
      }
      return jsonResponse(serverState({ bootId: 'boot-2' }))
    },
  })
  await page.clickButton(page.dictionaries.zh.restartOnly)
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 2500)
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  // The poll request is in flight: its own timeout timer is 5s.
  assert.equal(polls, 1)
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 5000)
  page.advanceClock(5000)
  await page.fireTimer(page.pendingTimers()[0].id)
  // The aborted poll is a hiccup: polling reschedules and the next poll sees the new boot.
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 2500)
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.restartRestarting)
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(polls, 2)
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.restartReconnecting)
  assert.deepEqual(page.pendingTimers(), [])
})

test('restart rejections map fixed server codes to localized notices and never poll', async () => {
  const cases = [
    ['invalid-mode', 400, 'restartErrorInvalidMode'],
    ['invalid-package', 400, 'restartErrorInvalidPackage'],
    ['unsupported-platform', 501, 'restartErrorPlatform'],
    ['restart-in-progress', 409, 'restartErrorInProgress'],
    ['dsh-busy', 409, 'restartErrorDshBusy'],
    ['busy-unknown', 409, 'restartErrorBusyUnknown'],
    ['update-unavailable', 503, 'restartErrorUpdateUnavailable'],
    ['restart-spawn-failed', 500, 'restartErrorSpawnFailed'],
  ]
  for (const [code, status, key] of cases) {
    const page = await mountMaintenance(maintenanceState(), {
      useDictionary: true,
      locale: 'zh',
      postResponse: async () => jsonResponse({ ok: false, code, error: 'server raw detail' }, status),
    })
    const zh = page.dictionaries.zh
    await page.clickButton(zh.updateAllAndRestart)
    const notice = noticeOf(page)
    assert.equal(notice.props.children, zh[key], code)
    assert.equal(notice.props.role, 'alert', code)
    assert.equal(String(notice.props.children).includes('server raw detail'), false, code)
    assert.equal(page.pendingTimers().length, 0, code)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === CONFIG_URL).length, 0, code)
    assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false], code)
    const en = (await mountMaintenance(maintenanceState(), {
      useDictionary: true,
      locale: 'en',
      postResponse: async () => jsonResponse({ ok: false, code, error: 'server raw detail' }, status),
    }))
    await en.clickButton(en.dictionaries.en.updateAllAndRestart)
    assert.equal(noticeOf(en).props.children, en.dictionaries.en[key], code)
  }
  // Unknown codes fall back to the server message, then to the HTTP status.
  const unknown = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: false, code: 'unexpected-code', error: '  保留的说明  ' }, 500),
  })
  await unknown.clickButton(unknown.dictionaries.zh.updateAllAndRestart)
  assert.equal(noticeOf(unknown).props.children, '保留的说明')
  assert.equal(unknown.pendingTimers().length, 0)
  const nonJson = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => nonJsonResponse(502),
  })
  await nonJson.clickButton(nonJson.dictionaries.zh.updateAllAndRestart)
  assert.equal(noticeOf(nonJson).props.children, 'HTTP 502')
  assert.equal(nonJson.pendingTimers().length, 0)
})

test('a 401 while polling or posting a restart stops and asks to sign in again', async () => {
  let gets = 0
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    getResponse: () => {
      gets += 1
      return jsonResponse({ ok: false, code: 'unauthorized', error: '登录已过期' }, 401)
    },
    postResponse: async () => jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
  })
  await page.clickButton(page.dictionaries.zh.restartOnly)
  page.advanceClock(2500)
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(gets, 1)
  assert.equal(page.pendingTimers().length, 0)
  assert.equal(noticeOf(page).props.children, page.dictionaries.zh.restartAuthRequired)
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false])

  const postUnauthorized = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: false, code: 'unauthorized', error: '登录已过期' }, 401),
  })
  await postUnauthorized.clickButton(postUnauthorized.dictionaries.zh.restartOnly)
  assert.equal(noticeOf(postUnauthorized).props.children, postUnauthorized.dictionaries.zh.restartAuthRequired)
  assert.equal(postUnauthorized.pendingTimers().length, 0)
})

test('the restart POST carries a 15s timeout and a timed-out request recovers', async () => {
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
    }),
  })
  const zh = page.dictionaries.zh
  const restart = findElement(page.tree, (node) => node.type === 'button' && node.props.children === zh.restartOnly)
  restart.props.onClick()
  await page.settle()
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 15000)
  const post = page.fetchCalls.filter((call) => call.method === 'POST')[0]
  assert.ok(post.signal, 'the restart POST carries an abort signal')
  await page.fireTimer(page.pendingTimers()[0].id)
  assert.equal(post.signal.aborted, true, 'the request signal is aborted on timeout')
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(noticeOf(page).props.children, zh.requestTimeout)
  assert.equal(noticeOf(page).props.role, 'alert')
  assert.deepEqual(buttonsOf(page).map((button) => button.props.disabled), [false, false, false])
})

test('unmounting cancels restart polling, pending requests and their timers', async () => {
  const page = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    postResponse: async () => jsonResponse({ ok: true, status: 'restarting', mode: 'restart', packages: [], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.restartOnly)
  assert.equal(page.pendingTimers().length, 1)
  assert.equal(page.pendingTimers()[0].ms, 2500)
  const postsBefore = page.fetchCalls.filter((call) => call.method === 'POST').length
  page.unmount()
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, postsBefore)

  // A pending POST response arriving after unmount must not start polling or reload.
  const pending = deferred()
  const late = await mountMaintenance(maintenanceState({ bootId: 'boot-1' }), {
    useDictionary: true,
    locale: 'zh',
    location: { reload: () => { throw new Error('must not reload after unmount') } },
    postResponse: () => pending.promise,
  })
  const lateRestart = findElement(late.tree, (node) => node.type === 'button' && node.props.children === late.dictionaries.zh.restartOnly)
  lateRestart.props.onClick()
  await late.settle()
  assert.equal(late.pendingTimers().length, 1)
  assert.equal(late.pendingTimers()[0].ms, 15000)
  late.unmount()
  assert.deepEqual(late.pendingTimers(), [])
  pending.resolve(jsonResponse({ ok: true, status: 'updating', mode: 'update-and-restart', packages: ['easydsh'], bootId: 'boot-1', logFile: 'easydsh-restart.log' }, 202))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(late.pendingTimers(), [])

  // Leaving while the maintenance list is still loading clears its timeout too.
  const loadPending = deferred()
  const loading = await mountMaintenance(maintenanceState(), {
    useDictionary: true,
    locale: 'zh',
    maintenanceResponse: () => loadPending.promise,
  })
  assert.equal(loading.pendingTimers().length, 1)
  assert.equal(loading.pendingTimers()[0].ms, 15000)
  loading.unmount()
  assert.deepEqual(loading.pendingTimers(), [])
  loadPending.resolve(jsonResponse(maintenanceState()))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(loading.pendingTimers(), [])
})

test('composer newline button inserts one newline through the composer shell and stays Web-only', async () => {
  const { plugin, context } = await loadClient()
  const calls = { paste: [], focus: 0, notify: [], submit: 0 }
  const state = { blocked: false, accepts: true }
  const shell = {
    paste(text) { calls.paste.push(text) },
    focus() { calls.focus += 1 },
    submit() { calls.submit += 1 },
    notify(level, text) { calls.notify.push([level, text]) },
    draftInitializationBlocked: () => state.blocked,
    sessionAcceptsInsertion: () => state.accepts,
  }
  const actx = {
    get: (name) => (name === 'conversation' ? { input: { for: (target) => (target === actx ? shell : undefined) } } : undefined),
  }
  const registrations = []
  const ctx = {
    effect(fn) { fn() },
    locale: { register: () => () => {} },
    sessions: { scope: (id) => (id === 'session-A' ? actx : undefined) },
    slots: {
      inject(_name, callback) { return callback() },
      register(definition, component) { registrations.push({ definition, component }); return () => {} },
    },
  }
  plugin.apply(ctx)

  const reg = registrations.find((item) => item.definition.name === 'conversation.input.right')
  assert.equal(reg?.definition.id, 'easydsh-newline')
  assert.equal(reg?.definition.order, 90)
  assert.equal(registrations.filter((item) => item.definition.name === 'conversation.input.right').length, 1)
  const injected = reg.definition.inject('session-A')
  assert.equal(injected.insertNewline(), true)
  assert.deepEqual(calls.paste, ['\n'], 'one newline at the caret')
  assert.equal(calls.focus, 1, 'the composer is refocused so typing can continue')
  assert.deepEqual(calls.notify, [])
  assert.equal(calls.submit, 0)

  // Unknown session, blocked composer and non-insertable session never paste.
  assert.equal(reg.definition.inject('session-missing').insertNewline(), false)
  state.blocked = true
  assert.equal(injected.insertNewline(), false)
  assert.deepEqual(calls.paste, ['\n'])
  assert.deepEqual(calls.notify.at(-1), ['error', '当前无法插入换行：输入框只读或正在发送'])
  state.blocked = false
  state.accepts = false
  assert.equal(injected.insertNewline(), false)
  assert.deepEqual(calls.notify.at(-1), ['error', '当前无法插入换行：会话不可编辑'])
  state.accepts = true

  // Host shell without `paste`: tell the user instead of doing nothing.
  delete shell.paste
  assert.equal(injected.insertNewline(), false)
  assert.deepEqual(calls.notify.at(-1), ['error', '当前无法插入换行：宿主版本不支持'])
  shell.paste = (text) => { calls.paste.push(text) }

  // Web button: 32px round control labelled 插入换行 that inserts without submitting.
  let inserted = 0
  const tree = reg.component({ insertNewline: () => { inserted += 1; return true } })
  const button = findElement(tree, (node) => node.type === 'button')
  assert.equal(button?.props.type, 'button')
  assert.equal(button?.props['aria-label'], '插入换行')
  assert.equal(button?.props.title, '插入换行')
  assert.equal(button?.props.className, 'easydsh-composer-newline')
  let prevented = 0
  button.props.onMouseDown({ preventDefault() { prevented += 1 } })
  assert.equal(prevented, 1, 'mousedown keeps the editor focus')
  button.props.onClick({ preventDefault() { prevented += 1 } })
  assert.equal(inserted, 1, 'click inserts one newline')
  assert.equal(calls.submit, 0, 'click never submits the draft')

  // DSH Desktop (Electron) exposes globalThis.dshDesktop: the button renders nothing.
  context.dshDesktop = {}
  assert.equal(reg.component({ insertNewline: () => true }), null, 'desktop client must not render the Web-only newline button')
  delete context.dshDesktop
  assert.ok(findElement(reg.component({ insertNewline: () => true }), (node) => node.type === 'button'))
})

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
  assert.deepEqual(menu.registeredSlots.map((slot) => slot.name), ['plugins.bundle.config', 'settings.section', 'conversation.input.right'])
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
