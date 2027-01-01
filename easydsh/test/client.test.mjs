import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
const SOURCE = new URL('../src/client.js', import.meta.url)
const CONFIG_URL = 'easydsh/api/config'
const PROVISION_URL = 'easydsh/api/provision'
const CLEANUP_URL = 'easydsh/api/cleanup'
const UPDATE_URL = 'easydsh/api/update'
const UPDATE_REFRESH_URL = 'easydsh/api/update?refresh=1'
const PLUGINS_URL = 'easydsh/api/plugins'
const PUSH_STATUS_URL = 'easydsh/api/push/status'
const PUSH_SUBSCRIBE_URL = 'easydsh/api/push/subscribe'
const PUSH_UNSUBSCRIBE_URL = 'easydsh/api/push/unsubscribe'
const PUSH_TEST_URL = 'easydsh/api/push/test'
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
    ...(globals.navigator === undefined ? {} : { navigator: globals.navigator }),
    ...(globals.Notification === undefined ? {} : { Notification: globals.Notification }),
    ...(globals.localStorage === undefined ? {} : { localStorage: globals.localStorage }),
    ...(globals.document === undefined ? {} : { document: globals.document }),
    ...(globals.crypto === undefined ? {} : { crypto: globals.crypto }),
    ...(globals.TextEncoder === undefined ? {} : { TextEncoder: globals.TextEncoder }),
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
function findAllElements(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) findAllElements(child, predicate, found)
    return found
  }
  if (typeof node.type === 'function') return findAllElements(node.type(node.props), predicate, found)
  if (predicate(node)) found.push(node)
  const children = node.props?.children
  if (Array.isArray(children)) {
    for (const child of children) findAllElements(child, predicate, found)
  } else {
    findAllElements(children, predicate, found)
  }
  return found
}
function pluginEntry(name, version, latest) {
  return { name, version, spec: `github:chenpey/${name}`, latest, hasUpdate: typeof latest === 'string' && latest !== version }
}
function pluginList(plugins) {
  return async () => jsonResponse({ ok: true, checkedAt: 0, plugins })
}
function pluginRows(page) {
  return findAllElements(page.tree, (node) => node.props?.className === 'cfr-plugin-row').map((row) => ({
    name: findElement(row, (node) => node.props?.className === 'cfr-plugin-name')?.props.children,
    versions: findElement(row, (node) => node.props?.className === 'cfr-plugin-versions')?.props.children,
    button: findElement(row, (node) => node.type === 'button'),
    notice: findElement(row, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice')),
  }))
}
function pluginRow(page, name) {
  const row = pluginRows(page).find((item) => item.name === name)
  assert.ok(row, `the settings page renders the ${name} plugin row`)
  return row
}
async function clickPluginRow(page, name) {
  const row = pluginRow(page, name)
  assert.ok(row.button, `the ${name} row renders its update button`)
  row.button.props.onClick()
  await page.settle()
}
function noticesOf(page) {
  return findAllElements(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}
function sectionTitles(page) {
  return findAllElements(page.tree, (node) => node.type === 'h4' && node.props?.className === 'cfr-section-title').map((node) => node.props.children)
}
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function jsonResponse(data, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return data } } }
function nonJsonResponse(status = 502) { return { ok: false, status, async json() { throw new SyntaxError('not json') } } }
// `updateResponse` for a page whose update succeeds: the mount-time check
// serves the pre-update frame and the post-update `?refresh=1` re-check serves
// the live frame derived from the profile on disk.
function updateFrames(mount, refresh) {
  return async (url) => jsonResponse(url === UPDATE_REFRESH_URL ? refresh : mount)
}
function updateAvailableFrame(current, installed, latest) {
  return { ok: true, current, installed, latest, hasUpdate: true, restartRequired: false, checkedAt: 1 }
}
function updateRefreshGets(page) {
  return page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_REFRESH_URL)
}
function serverState({ enabled = false, publicHostname = 'dsh.example.com', teamDomain = '', audience = '', apiTokenConfigured = false, hostTrusted = false, tokenSource = null, tunnelMode = 'token', canSave = true } = {}) {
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
  }
}
function tokenInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-api-token') }
function hostnameInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-public-hostname') }
function noticeOf(page) {
  return findElement(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}
function updateBannerOf(page) {
  return findElement(page.tree, (node) => node.type === 'div' && String(node.props?.className ?? '').split(' ').includes('cfr-update'))
}
function updateBannerLines(page) {
  const banner = updateBannerOf(page)
  if (banner === undefined) return []
  return findAllElements(banner, (node) => node.type === 'p' && node.props?.className === 'cfr-update-text').map((node) => node.props.children)
}
function updateButtonOf(page) {
  return findElement(page.tree, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
}
function bannerComesFirst(page) {
  const root = findElement(page.tree, (node) => node.type === 'div' && node.props?.className === 'cfr-root')
  const children = root?.props?.children
  const visible = (Array.isArray(children) ? children : [children])
    .filter((node) => node !== null && node !== undefined && node.type !== 'style' && node.props?.className !== 'cfr-readonly')
  return visible[0] === updateBannerOf(page)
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
    if (method === 'GET' && (url === UPDATE_URL || url === UPDATE_REFRESH_URL)) {
      if (options.updateResponse !== undefined) return options.updateResponse(url, init)
      return jsonResponse({ ok: false, error: 'test stop' }, 400)
    }
    if (method === 'GET' && url === PLUGINS_URL) {
      if (options.pluginsResponse !== undefined) return options.pluginsResponse(url, init)
      return jsonResponse({ ok: true, checkedAt: 0, plugins: [] })
    }
    if (url === PUSH_STATUS_URL || url === PUSH_SUBSCRIBE_URL || url === PUSH_UNSUBSCRIBE_URL || url === PUSH_TEST_URL) {
      if (options.pushResponse !== undefined) return options.pushResponse(url, method, body, init)
      return jsonResponse({ ok: false, error: 'test stop' }, 400)
    }
    if (options.postResponse !== undefined) return options.postResponse(url, init)
    return jsonResponse({ ok: false, error: 'test stop' }, 400)
  }
  const { plugin } = await loadClient(React, fetchImpl, {
    window: {
      ...(options.window ?? {}),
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
    navigator: options.navigator,
    Notification: options.Notification,
    localStorage: options.localStorage,
    document: options.document,
    crypto: options.crypto,
    TextEncoder: options.TextEncoder,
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
        if (slotOptions.name === 'conversation.input.right') return () => {}
        assert.fail(`unexpected slot registration: ${slotOptions.name}`)
      },
    },
  })
  assert.deepEqual(injectedSlots, ['plugins.bundle.config', 'conversation.input.right'], 'only the bundle Settings tab and composer newline slots are injected')
  assert.equal(registeredSlots.length, 2)
  assert.deepEqual(registeredSlots[0], { name: 'plugins.bundle.config', key: 'easydsh', locale: 'easydsh' })
  assert.equal(registeredSlots[1].name, 'conversation.input.right')
  assert.equal(registeredSlots[1].id, 'easydsh-newline')
  assert.equal(registeredSlots[1].order, 90)
  assert.equal(typeof registeredSlots[1].inject, 'function')
  assert.equal(injectedSlots.includes('settings.section'), false, 'settings.section is never injected')
  assert.equal(registeredSlots.some((slot) => slot.name === 'settings.section'), false, 'settings.section is never registered')
  assert.equal(injectedSlots.includes('plugins.row.config'), false, 'plugins.row.config is never injected')
  assert.equal(registeredSlots.some((slot) => slot.name === 'plugins.row.config'), false, 'plugins.row.config is never registered')
  assert.equal(typeof configComponent, 'function')
  const translate = translateKey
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
      latestTree = configComponent({ view: currentView, t: translate })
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
  // No update is available here, so no update-now button is rendered.
  assert.equal(findElement(page.tree, (node) => node.type === 'button' && node.props.children === zh.updateNow), undefined)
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

test('provision notices surface the Access PWA public override status for skipped and failed results', async () => {
  const probe = await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })
  for (const key of ['provisionedPwaOverridesFailed', 'provisionedPwaOverridesSkipped']) {
    assert.equal(typeof probe.dictionaries.zh[key], 'string'); assert.ok(probe.dictionaries.zh[key].length > 0)
    assert.equal(typeof probe.dictionaries.en[key], 'string'); assert.ok(probe.dictionaries.en[key].length > 0)
  }
  const run = async (provision, locale) => {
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
  for (const locale of ['zh', 'en']) {
    const reused = { accessAppReused: true, accessPoliciesUnchanged: true, accessPoliciesUpdated: false, apiTokenSaved: true }
    const updated = await run({ ...reused, accessPublicOverridesStatus: 'updated' }, locale)
    assert.equal(updated.notice.props.children, updated.dict.provisionedReused)
    assert.equal(updated.notice.props.role, 'status')
    const unchanged = await run({ ...reused, accessPublicOverridesStatus: 'unchanged' }, locale)
    assert.equal(unchanged.notice.props.children, unchanged.dict.provisionedReused)
    assert.equal(unchanged.notice.props.role, 'status')
    const skipped = await run({ ...reused, accessPublicOverridesStatus: 'skipped' }, locale)
    assert.equal(skipped.notice.props.children, `${skipped.dict.provisionedReused} ${skipped.dict.provisionedPwaOverridesSkipped}`)
    assert.equal(skipped.notice.props.role, 'status')
    assert.equal(tokenInput(skipped.page).props.value, '')
    const failed = await run({ ...reused, accessPublicOverridesStatus: 'failed', accessPublicOverridesError: 'HTTP 400 overrides rejected' }, locale)
    assert.equal(failed.notice.props.children, `${failed.dict.provisionedReused} ${failed.dict.provisionedPwaOverridesFailed} HTTP 400 overrides rejected`)
    assert.equal(failed.notice.props.role, 'alert')
    assert.equal(tokenInput(failed.page).props.value, '')
    const failedWithoutDetail = await run({ ...reused, accessPublicOverridesStatus: 'failed' }, locale)
    assert.equal(failedWithoutDetail.notice.props.children, `${failedWithoutDetail.dict.provisionedReused} ${failedWithoutDetail.dict.provisionedPwaOverridesFailed}`)
    assert.equal(failedWithoutDetail.notice.props.role, 'alert')
    const tokenUnsaved = await run({ ...reused, apiTokenSaved: false, accessPublicOverridesStatus: 'failed', accessPublicOverridesError: 'HTTP 400 overrides rejected' }, locale)
    assert.equal(tokenUnsaved.notice.props.children, `${tokenUnsaved.dict.provisionTokenFailed} ${tokenUnsaved.dict.provisionedReused} ${tokenUnsaved.dict.provisionedPwaOverridesFailed} HTTP 400 overrides rejected`)
    assert.equal(tokenInput(tokenUnsaved.page).props.value, 'pasted-token')
  }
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
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse(serverState({ enabled: false, publicHostname: 'dsh.example.com' })),
  })
  const banner = findElement(page.tree, (node) => node.type === 'div' && node.props?.className === 'cfr-update')
  assert.ok(banner, 'the update banner is rendered inside the bundle Settings tab')
  assert.equal(banner.props.role, 'status')
  const bannerText = findElement(banner, (node) => node.type === 'p' && node.props?.className === 'cfr-update-text')
  assert.ok(bannerText, 'the update banner renders the text paragraph')
  assert.match(bannerText.props.children, /0\.11\.0/)
  assert.match(bannerText.props.children, /0\.10\.8/)
  assert.match(bannerText.props.children, /easydsh-update/)
  const [bannerIntro, bannerCommand] = bannerText.props.children.split('\n')
  assert.equal(bannerIntro, 'EasyDSH 有新版本 0.11.0（当前 0.10.8），在终端运行下面命令获取更新：')
  assert.equal(bannerCommand, 'dsh plugin --profile desktop exec easydsh-update')
  const updateButton = findElement(banner, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
  assert.ok(updateButton, 'the update banner renders the one-click update button')
  assert.equal(updateButton.props.children, '直接更新')
  assert.equal(updateButton.props.disabled, false)
  assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
  const style = findElement(page.tree, (node) => node.type === 'style')
  assert.ok(style, 'the settings view injects the style that carries the banner rule')
  assert.match(String(style.props.children), /\.cfr-update \{/)
  assert.match(String(style.props.children), /\.cfr-update-text \{[^}]*white-space: pre-line/)
  // The banner stacks its lines on the left and keeps the button on the right;
  // error and up-to-date tones recolor it without changing its position.
  assert.match(String(style.props.children), /\.cfr-update-lines \{ display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; \}/)
  assert.match(String(style.props.children), /\.cfr-update-error \{ color: var\(--dsw-alias-state-error-primary\); \}/)
  assert.match(String(style.props.children), /\.cfr-update-ok \{ color: var\(--dsw-alias-state-success-primary\); \}/)
  // The banner is pinned under DSH's sticky page bar while the Settings tab scrolls,
  // stays below that bar (z-index 5), and falls back to normal flow on compact widths.
  const bannerRule = String(style.props.children).match(/\.cfr-update \{[^}]*\}/)?.[0] ?? ''
  assert.match(bannerRule, /position: sticky/)
  assert.match(bannerRule, /top: var\(--plugin-header-compact-height, 52px\)/)
  assert.match(bannerRule, /z-index: 4/)
  assert.match(String(style.props.children), /@media \(max-width: 767px\) \{ \.cfr-update \{ position: static;/)
  assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
  const posts = await page.clickDisable()
  assert.equal(posts.length, 1); assert.equal(posts[0].url, CONFIG_URL)
})

test('update reminder failures stay silent and leave the configuration form intact', async () => {
  for (const updateResponse of [
    async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: false, restartRequired: false, checkedAt: 1 }),
    async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 1 }, 500),
    async () => nonJsonResponse(502),
    async () => { throw new Error('offline') },
    // A restart flag without the installed version, or an update flag without a
    // latest version, never renders an empty banner.
    async () => jsonResponse({ ok: true, current: '0.15.2', latest: null, hasUpdate: false, restartRequired: true, checkedAt: 1 }),
    async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: '', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
  ]) {
    const page = await mountSettings(serverState(), { useDictionary: true, locale: 'zh', updateResponse })
    assert.equal(updateBannerOf(page), undefined)
    assert.equal(findElement(page.tree, (node) => node.props?.role === 'alert'), undefined)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
    assert.ok(hostnameInput(page)); assert.ok(tokenInput(page))
  }
})

test('the update reminder is checked once per mount across view switches', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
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
      updateResponse: async () => jsonResponse({ ok: true, current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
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
  assert.deepEqual(rendered, [zh.sectionGuide, zh.sectionAuto, zh.sectionCleanup, zh.sectionPush])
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
    'updateNow', 'updatingPlugin', 'pluginUpToDate', 'pluginUpdatedRestart', 'pluginInstalledRestart',
    'pluginUpdateFailed', 'pluginUpdateInProgress', 'pluginUpdateUnavailable', 'pluginUpdateTimeout',
    'pluginUpdateAuthRequired', 'ownedPluginUpdated',
  ]) {
    assert.ok(zh[key]?.length > 0, `zh is missing ${key}`)
    assert.ok(en[key]?.length > 0, `en is missing ${key}`)
  }
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh and en ship the same key set')
  assert.equal(zh.updateNow, '直接更新')
  assert.equal(en.updateNow, 'Update now')
  assert.equal(zh.pluginInstalledRestart, '已安装版本 {version}，重启 DSH 生效。')
  assert.equal(en.pluginInstalledRestart, 'Version {version} is installed; restart DSH for it to take effect.')
  assert.equal(zh.pluginUpdatedRestart, '插件已更新，必须重启 DSH，新版本才会生效。')
  assert.equal(en.pluginUpdatedRestart, 'Plugin updated; DSH must be restarted for the new version to take effect.')
  assert.equal(zh.ownedPluginUpdated, '插件已更新，必须重启 DSH，新版本才会生效；该插件可能仍需按其说明执行同步步骤。')
  assert.equal(en.ownedPluginUpdated, 'Plugin updated; DSH must be restarted for the new version to take effect. The plugin may still need its own sync step.')
  assert.equal(zh.ownedPluginsIntro, '列出当前 profile 中的自写插件（github:chenpey/...），支持逐个更新。')
  assert.equal(en.ownedPluginsIntro, 'Self-authored plugins installed in this profile (github:chenpey/...); update one plugin at a time.')
  assert.equal(zh.ownedPluginUpdateAction, '更新')
  assert.equal(en.ownedPluginUpdateAction, 'Update')
  for (const removed of [
    'sectionMaintenance', 'sectionPackages', 'restartOnly', 'updateAndRestart', 'updateAllAndRestart',
    'maintenanceHint', 'maintenancePlatformUnavailable', 'restartConfirm', 'updateConfirm', 'updateAllConfirm',
    'updateAndReload', 'reloadingPlugin', 'pluginReloaded', 'pluginUpdateHmrUnavailable',
    'pluginRestartRequired', 'pluginRestartReasonPackageMoved', 'pluginRestartReasonModuleComparison',
    'pluginRestartReasonNoHmr', 'pluginRestartReasonUnmanagedPlugin', 'pluginRestartReasonHostModule',
    'pluginReloadFailed', 'pluginReloadTimeout', 'ownedPluginReloaded',
  ]) {
    assert.equal(Object.hasOwn(zh, removed), false, `zh should not keep ${removed}`)
    assert.equal(Object.hasOwn(en, removed), false, `en should not keep ${removed}`)
  }
})

test('clicking 直接更新 posts /easydsh/api/update and reports the installed version at the top banner', async () => {
  let reloads = 0
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: async (url) => {
      assert.equal(url, UPDATE_URL)
      return jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200)
    },
  })
  const zh = page.dictionaries.zh
  assert.equal(page.dictionaries.en.pluginInstalledRestart, 'Version {version} is installed; restart DSH for it to take effect.')
  assert.deepEqual(updateBannerLines(page), [zh.updateAvailable.replace('{latest}', '0.13.3').replace('{current}', '0.13.2')])
  const posts = await page.clickButton(zh.updateNow)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, UPDATE_URL)
  const refreshGets = updateRefreshGets(page)
  assert.equal(refreshGets.length, 1, 'a successful update forces one ?refresh=1 re-check')
  assert.equal(refreshGets[0].cache, 'no-store')
  assert.equal(refreshGets[0].credentials, 'same-origin')
  assert.ok(bannerComesFirst(page), 'the update result stays in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0], zh.pluginInstalledRestart.replace('{version}', '0.13.3'))
  assert.equal(updateButtonOf(page), undefined, 'a finished update offers no update button')
  assert.equal(noticeOf(page), undefined, 'nothing is written to the bottom notice slot')
  assert.deepEqual(noticesOf(page), [], 'no bottom notice of any kind appears')
  assert.deepEqual(page.pendingTimers(), [], 'a finished update leaves no timer behind')
  assert.equal(reloads, 0, 'an updated plugin never reloads the page')
})

test('the 直接更新 button shows updatingPlugin while the update request is in flight', async () => {
  const pendingPost = deferred()
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: () => pendingPost.promise,
  })
  const zh = page.dictionaries.zh
  updateButtonOf(page).props.onClick()
  await page.settle()
  assert.equal(updateButtonOf(page).props.children, zh.updatingPlugin)
  assert.equal(updateButtonOf(page).props.disabled, true)
  assert.equal(noticeOf(page), undefined, 'the in-progress state lives on the banner button, not in the bottom notice')
  assert.deepEqual(updateBannerLines(page), [zh.updateAvailable.replace('{latest}', '0.13.3').replace('{current}', '0.13.2')])
  assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000])
  assert.equal(updateRefreshGets(page).length, 0, 'no refresh is issued while the POST is still pending')
  pendingPost.resolve(jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200))
  await page.settle()
  assert.equal(updateRefreshGets(page).length, 1)
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('an up-to-date answer from 直接更新 shows pluginUpToDate at the top banner when disk matches the running version', async () => {
  let reloads = 0
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.3', '0.13.3', '0.13.4'),
      { ok: true, current: '0.13.3', installed: '0.13.3', latest: '0.13.4', hasUpdate: false, restartRequired: false, checkedAt: 2 },
    ),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.ok(bannerComesFirst(page), 'the up-to-date result stays in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update cfr-update-ok')
  assert.deepEqual(updateBannerLines(page), [zh.pluginUpToDate])
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.equal(reloads, 0)
  assert.deepEqual(page.pendingTimers(), [])
})

test('an up-to-date answer reports the pending restart when the disk already holds a newer version than the running DSH', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.13.2', '0.13.2', '0.13.3'),
      { ok: true, current: '0.13.2', installed: '0.13.3', latest: '0.13.3', hasUpdate: false, restartRequired: true, checkedAt: 2 },
    ),
    // The disk was already updated to 0.13.3 while this DSH still runs 0.13.2,
    // so pnpm answers up-to-date and the old defect claimed "already current".
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.13.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0].includes(zh.pluginUpToDate), false, 'never claims the plugin is current when a restart is pending')
  assert.equal(updateButtonOf(page), undefined)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('a failed post-update refresh falls back to the POST versions and drops the stale update offer', async () => {
  const failures = [
    ['HTTP 500', async () => jsonResponse({ ok: false, error: 'update check failed' }, 500)],
    ['non-JSON body', async () => nonJsonResponse(502)],
    ['network error', async () => { throw new Error('offline') }],
    ['non-object body', async () => jsonResponse('nope')],
    ['ok:false body', async () => jsonResponse({ ok: false })],
  ]
  for (const [label, fail] of failures) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      updateResponse: async (url) => url === UPDATE_REFRESH_URL
        ? fail()
        : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
      postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200),
    })
    const zh = page.dictionaries.zh
    await page.clickButton(zh.updateNow)
    assert.equal(updateRefreshGets(page).length, 1, label)
    assert.equal(updateBannerOf(page).props.role, 'status', label)
    assert.equal(updateBannerOf(page).props.className, 'cfr-update', label)
    assert.deepEqual(updateBannerLines(page), [zh.pluginInstalledRestart.replace('{version}', '0.13.3')], label)
    assert.equal(updateButtonOf(page), undefined, `${label}: the stale update offer is gone`)
    assert.equal(noticeOf(page), undefined, label)
    assert.deepEqual(page.pendingTimers(), [], label)
  }
  // A hanging refresh times out, aborts, and falls back the same way.
  let refreshSignal = null
  const hanging = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: (url, init) => url === UPDATE_REFRESH_URL
      ? new Promise((_resolve, reject) => {
        refreshSignal = init.signal
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
      })
      : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.13.2', after: '0.13.3' }, 200),
  })
  const zhHanging = hanging.dictionaries.zh
  await hanging.clickButton(zhHanging.updateNow)
  assert.deepEqual(hanging.pendingTimers().map((timer) => timer.ms), [15000], 'the refresh re-check carries its own timeout')
  hanging.advanceClock(15000)
  await hanging.fireTimer(hanging.pendingTimers()[0].id)
  assert.equal(refreshSignal.aborted, true)
  assert.deepEqual(updateBannerLines(hanging), [zhHanging.pluginInstalledRestart.replace('{version}', '0.13.3')])
  assert.equal(updateButtonOf(hanging), undefined)
  assert.deepEqual(hanging.pendingTimers(), [])
})

test('a failed post-update refresh on an up-to-date answer still reports the disk state from the POST versions', async () => {
  // Disk matches the running DSH: nothing to restart, the plugin is current.
  const current = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async (url) => url === UPDATE_REFRESH_URL
      ? jsonResponse({ ok: false, error: 'refresh failed' }, 500)
      : jsonResponse(updateAvailableFrame('0.13.3', '0.13.3', '0.13.4')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  await current.clickButton(current.dictionaries.zh.updateNow)
  assert.equal(updateRefreshGets(current).length, 1)
  assert.equal(updateBannerOf(current).props.role, 'status')
  assert.equal(updateBannerOf(current).props.className, 'cfr-update cfr-update-ok')
  assert.deepEqual(updateBannerLines(current), [current.dictionaries.zh.pluginUpToDate])
  assert.equal(updateButtonOf(current), undefined)
  assert.equal(noticeOf(current), undefined)
  assert.deepEqual(current.pendingTimers(), [])

  // Disk already newer than the running DSH: the same failure reports the pending restart.
  const pending = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async (url) => url === UPDATE_REFRESH_URL
      ? nonJsonResponse(502)
      : jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'up-to-date', before: '0.13.3', after: '0.13.3' }, 200),
  })
  await pending.clickButton(pending.dictionaries.zh.updateNow)
  assert.equal(updateRefreshGets(pending).length, 1)
  assert.deepEqual(updateBannerLines(pending), [pending.dictionaries.zh.pluginInstalledRestart.replace('{version}', '0.13.3')])
  assert.equal(updateBannerLines(pending)[0].includes(pending.dictionaries.zh.pluginUpToDate), false)
  assert.equal(updateButtonOf(pending), undefined)
  assert.deepEqual(pending.pendingTimers(), [])
})

test('a post-update refresh frame with both a pending restart and a newer upstream shows both lines and keeps the update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: updateFrames(
      updateAvailableFrame('0.15.2', '0.15.2', '0.15.3'),
      { ok: true, current: '0.15.2', installed: '0.15.3', latest: '0.15.4', hasUpdate: true, restartRequired: true, checkedAt: 2 },
    ),
    postResponse: async () => jsonResponse({ ok: true, name: 'easydsh', status: 'updated', before: '0.15.2', after: '0.15.3' }, 200),
  })
  const zh = page.dictionaries.zh
  await page.clickButton(zh.updateNow)
  assert.equal(updateRefreshGets(page).length, 1)
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), [
    zh.pluginInstalledRestart.replace('{version}', '0.15.3'),
    zh.updateAvailable.replace('{latest}', '0.15.4').replace('{current}', '0.15.2'),
  ])
  assert.equal(updateButtonOf(page).props.children, zh.updateNow)
  assert.equal(updateButtonOf(page).props.disabled, false)
  assert.equal(noticeOf(page), undefined)
  assert.deepEqual(page.pendingTimers(), [])
})

test('a failed update POST never issues the post-update refresh GET', async () => {
  for (const scenario of [
    { label: 'in progress', status: 409, body: { ok: false, code: 'update-in-progress', error: 'busy' } },
    { label: 'failed', status: 502, body: { ok: false, code: 'update-failed', error: 'pnpm error' } },
    { label: 'unexpected success shape', status: 200, body: { ok: true, status: 'reloading', before: '0.13.2', after: '0.13.3' } },
  ]) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      updateResponse: async () => jsonResponse(updateAvailableFrame('0.13.2', '0.13.2', '0.13.3')),
      postResponse: async () => jsonResponse(scenario.body, scenario.status),
    })
    await page.clickButton(page.dictionaries.zh.updateNow)
    assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1, scenario.label)
    assert.equal(updateRefreshGets(page).length, 0, `${scenario.label}: no refresh after a failed POST`)
    assert.equal(updateBannerOf(page).props.role, 'alert', scenario.label)
    assert.equal(updateButtonOf(page).props.children, page.dictionaries.zh.updateNow, scenario.label)
    assert.deepEqual(page.pendingTimers(), [], scenario.label)
  }
})

test('a pending restart reported by GET /update shows on page load without an update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: null, hasUpdate: false, restartRequired: true, checkedAt: 1 }),
  })
  const zh = page.dictionaries.zh
  assert.ok(bannerComesFirst(page), 'the restart hint shows in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(page).props.role, 'status')
  assert.equal(updateBannerOf(page).props.className, 'cfr-update')
  assert.deepEqual(updateBannerLines(page), ['已安装版本 0.15.3，重启 DSH 生效。'])
  assert.equal(updateBannerLines(page)[0], zh.pluginInstalledRestart.replace('{version}', '0.15.3'))
  assert.equal(updateButtonOf(page), undefined, 'a disk that is already current offers no 直接更新 button')
  assert.deepEqual(noticesOf(page), [])
  assert.equal(page.fetchCalls.filter((call) => call.method === 'GET' && call.url === UPDATE_URL).length, 1)
})

test('a pending restart with a newer upstream release shows both lines in the top banner and keeps the update button', async () => {
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.15.2', installed: '0.15.3', latest: '0.15.4', hasUpdate: true, restartRequired: true, checkedAt: 1 }),
  })
  const zh = page.dictionaries.zh
  assert.deepEqual(updateBannerLines(page), [
    '已安装版本 0.15.3，重启 DSH 生效。',
    zh.updateAvailable.replace('{latest}', '0.15.4').replace('{current}', '0.15.2'),
  ])
  assert.equal(updateButtonOf(page).props.children, zh.updateNow)
  assert.equal(updateButtonOf(page).props.disabled, false)
  assert.equal(noticeOf(page), undefined)
})

test('plugin update errors (409 busy/in-progress, 502, 401/403, unexpected status) show an alert banner and release the lock', async () => {
  const failedEn = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'update-in-progress', error: '插件正在更新，请稍候再试。' }, 409),
  })
  await failedEn.clickButton(failedEn.dictionaries.en.updateNow)
  assert.ok(bannerComesFirst(failedEn), 'the failure shows in the top banner slot of .cfr-root')
  assert.equal(updateBannerOf(failedEn).props.role, 'alert')
  assert.equal(updateBannerOf(failedEn).props.className, 'cfr-update cfr-update-error')
  assert.equal(updateBannerLines(failedEn)[0], failedEn.dictionaries.en.pluginUpdateInProgress)
  assert.doesNotMatch(updateBannerLines(failedEn)[0], /[\u4e00-\u9fff]/)
  assert.equal(updateBannerLines(failedEn).length, 2, 'the retryable update offer stays under the error line')
  assert.equal(updateButtonOf(failedEn).props.children, failedEn.dictionaries.en.updateNow)
  assert.equal(updateButtonOf(failedEn).props.disabled, false)
  assert.equal(noticeOf(failedEn), undefined)
  assert.deepEqual(failedEn.pendingTimers(), [])

  const busyZh = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'dsh-busy', error: 'DSH 正在运行任务' }, 409),
  })
  await busyZh.clickButton(busyZh.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(busyZh).props.role, 'alert')
  assert.equal(updateBannerOf(busyZh).props.className, 'cfr-update cfr-update-error')
  assert.equal(updateBannerLines(busyZh)[0], busyZh.dictionaries.zh.pluginUpdateDshBusy)
  assert.equal(updateButtonOf(busyZh).props.disabled, false, 'the update button stays retryable after an error')
  assert.deepEqual(busyZh.pendingTimers(), [])
  await busyZh.clickButton(busyZh.dictionaries.zh.updateNow)
  assert.equal(busyZh.fetchCalls.filter((call) => call.method === 'POST').length, 2, 'clicking 直接更新 again retries the update')
  assert.equal(updateBannerLines(busyZh)[0], busyZh.dictionaries.zh.pluginUpdateDshBusy)

  const failed502 = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'update-failed', error: '更新插件失败：pnpm error' }, 502),
  })
  await failed502.clickButton(failed502.dictionaries.en.updateNow)
  assert.equal(updateBannerOf(failed502).props.role, 'alert')
  assert.equal(updateBannerLines(failed502)[0], `${failed502.dictionaries.en.pluginUpdateFailed} (HTTP 502)`)
  assert.doesNotMatch(updateBannerLines(failed502)[0], /[\u4e00-\u9fff]/)
  assert.equal(noticeOf(failed502), undefined)
  assert.deepEqual(failed502.pendingTimers(), [])

  const authLost = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, error: 'Unauthorized' }, 401),
  })
  await authLost.clickButton(authLost.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(authLost).props.role, 'alert')
  assert.equal(updateBannerLines(authLost)[0], authLost.dictionaries.zh.pluginUpdateAuthRequired)
  assert.equal(updateButtonOf(authLost).props.disabled, false)

  const forbidden = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'owner-only', error: 'owner only' }, 403),
  })
  await forbidden.clickButton(forbidden.dictionaries.en.updateNow)
  assert.equal(updateBannerLines(forbidden)[0], forbidden.dictionaries.en.pluginUpdateAuthRequired)
  assert.doesNotMatch(updateBannerLines(forbidden)[0], /[\u4e00-\u9fff]/)

  // An unexpected shape (e.g. an old 202 'reloading' answer) never counts as success.
  for (const scenario of [
    { label: 'legacy 202 reloading', status: 202, body: { ok: true, status: 'reloading', before: '0.13.2', after: '0.13.3' } },
    { label: 'unknown 200 status', status: 200, body: { ok: true, status: 'mystery' } },
  ]) {
    const unexpected = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'en',
      updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
      postResponse: async () => jsonResponse(scenario.body, scenario.status),
    })
    await unexpected.clickButton(unexpected.dictionaries.en.updateNow)
    assert.equal(updateBannerOf(unexpected).props.role, 'alert', scenario.label)
    assert.equal(updateBannerLines(unexpected)[0], `${unexpected.dictionaries.en.pluginUpdateFailed} (HTTP ${scenario.status})`, scenario.label)
    assert.equal(noticeOf(unexpected), undefined, scenario.label)
    assert.deepEqual(unexpected.pendingTimers(), [], scenario.label)
    assert.equal(updateButtonOf(unexpected).props.disabled, false, `${scenario.label}: the update button is released`)
  }
})

test('an update request that times out shows the timeout alert in the top banner and releases the lock', async () => {
  for (const locale of ['zh', 'en']) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale,
      updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
      postResponse: (_url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
      }),
    })
    const dict = page.dictionaries[locale]
    await page.clickButton(dict.updateNow)
    assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000], locale)
    page.advanceClock(180000)
    await page.fireTimer(page.pendingTimers()[0].id)
    assert.equal(updateBannerOf(page).props.role, 'alert', locale)
    assert.equal(updateBannerOf(page).props.className, 'cfr-update cfr-update-error', locale)
    assert.equal(updateBannerLines(page)[0], dict.requestTimeout, locale)
    assert.equal(noticeOf(page), undefined, locale)
    assert.deepEqual(page.pendingTimers(), [], locale)
    assert.equal(updateButtonOf(page).props.disabled, false, `${locale}: the update button is released`)
  }
})

test('leaving the page or unmounting while an update request is in flight clears its timeout and releases the lock', async () => {
  const leaving = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.13.2', installed: '0.13.2', latest: '0.13.3', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: () => new Promise(() => {}),
  })
  const updateButton = () => findElement(leaving.tree, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
  updateButton().props.onClick()
  await leaving.settle()
  assert.deepEqual(leaving.pendingTimers().map((timer) => timer.ms), [180000])
  await leaving.setView('summary')
  assert.deepEqual(leaving.pendingTimers(), [], 'leaving the page clears the update timeout')
  await leaving.setView('page')
  assert.equal(updateButton().props.disabled, false, 'leaving the page releases the update lock')
  assert.equal(updateButton().props.children, leaving.dictionaries.zh.updateNow)
  updateButton().props.onClick()
  await leaving.settle()
  assert.equal(leaving.pendingTimers().length, 1)
  leaving.unmount()
  assert.deepEqual(leaving.pendingTimers(), [], 'unmounting clears the update timeout')
})

test('the self-authored plugins section shows only installed editable plugins and stays silent on list failures', async () => {
  const zh = (await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })).dictionaries.zh
  const baseTitles = [zh.sectionGuide, zh.sectionAuto, zh.sectionCleanup, zh.sectionPush]
  const hiddenCases = [
    { label: 'empty list', response: undefined },
    { label: 'EasyDSH only', response: pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0')]) },
    { label: 'list check failed', response: async () => jsonResponse({ ok: false, code: 'update-unavailable', error: '服务端原始说明' }, 503) },
    { label: 'non-object plugins', response: async () => jsonResponse({ ok: true, checkedAt: 0, plugins: 'nope' }) },
    { label: 'row without a package spec', response: async () => jsonResponse({ ok: true, checkedAt: 0, plugins: [{ name: 'easydev', version: '0.4.0', latest: '0.5.0' }] }) },
    { label: 'row with a non-string version', response: pluginList([pluginEntry('easydev', '0.4.0', '0.5.0'), { name: 'easyfoo', version: 3, spec: 'github:chenpey/easyfoo', latest: null }]) },
    { label: 'non-JSON answer', response: async () => nonJsonResponse(502) },
    { label: 'network failure', response: async () => { throw new Error('offline') } },
  ]
  for (const scenario of hiddenCases) {
    const page = await mountSettings(serverState(), {
      useDictionary: true,
      locale: 'zh',
      ...(scenario.response === undefined ? {} : { pluginsResponse: scenario.response }),
    })
    assert.equal(page.fetchCalls.filter((call) => call.url === PLUGINS_URL).length, 1, scenario.label)
    assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-owned-plugins-heading'), undefined, scenario.label)
    assert.deepEqual(sectionTitles(page), baseTitles, scenario.label)
    assert.deepEqual(noticesOf(page), [], `${scenario.label}: no global banner or notice surfaces`)
    assert.ok(hostnameInput(page), scenario.label)
  }

  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: pluginList([
      pluginEntry('easydsh', '0.15.0', '0.15.0'),
      pluginEntry('easydev', '0.4.0', '0.5.0'),
      pluginEntry('easyfoo', '0.1.0', null),
    ]),
  })
  const dict = page.dictionaries.zh
  assert.deepEqual(sectionTitles(page), [...baseTitles, dict.sectionOwnedPlugins])
  assert.deepEqual(
    findAllElements(page.tree, (node) => node.type === 'section').map((node) => node.props['aria-labelledby']),
    ['cfr-guide-heading', 'cfr-auto-heading', 'cfr-cleanup-heading', 'cfr-push-heading', 'cfr-owned-plugins-heading'],
    'the push section and owned plugins section sit below Disable & cleanup',
  )
  assert.equal(findElement(page.tree, (node) => node.props?.id === 'cfr-owned-plugins-heading').props.children, dict.sectionOwnedPlugins)
  const rows = pluginRows(page)
  assert.deepEqual(rows.map((row) => row.name), ['easydev', 'easyfoo'], 'EasyDSH stays with the top update banner')
  assert.equal(rows[0].versions, `${dict.ownedPluginInstalled} 0.4.0 · ${dict.ownedPluginLatest} 0.5.0`)
  assert.equal(rows[1].versions, `${dict.ownedPluginInstalled} 0.1.0 · ${dict.ownedPluginLatest} ${dict.ownedPluginVersionUnknown}`)
  assert.equal(rows[0].button.props.children, dict.ownedPluginUpdateAction)
  assert.equal(rows[0].button.props.disabled, false)
  assert.equal(rows[1].button.props.disabled, false)
  assert.deepEqual(noticesOf(page), [])
  const listGets = page.fetchCalls.filter((call) => call.url === PLUGINS_URL)
  assert.equal(listGets.length, 1)
  assert.equal(listGets[0].method, 'GET')
  assert.equal(listGets[0].credentials, 'same-origin')
  assert.equal(listGets[0].cache, 'no-store')

  const en = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    pluginsResponse: pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0')]),
  })
  assert.equal(pluginRow(en, 'easydev').versions, 'Installed 0.4.0 · Latest 0.5.0')
  assert.equal(pluginRow(en, 'easydev').button.props.children, 'Update')
})

test('a plugin row update posts its package name, reports the restart requirement and keeps the installed version frozen until restart', async () => {
  let reloads = 0
  let listGets = 0
  const pendingUpdate = deferred()
  const pluginsResponse = async () => {
    listGets += 1
    return jsonResponse({ ok: true, checkedAt: 0, plugins: [pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)] })
  }
  const page = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    location: { reload() { reloads += 1 } },
    pluginsResponse,
    postResponse: async (url, init) => {
      assert.equal(url, UPDATE_URL)
      const body = JSON.parse(init.body)
      if (body.name === 'easyfoo') return jsonResponse({ ok: true, name: 'easyfoo', status: 'up-to-date', before: '0.1.0', after: '0.1.0' }, 200)
      assert.deepEqual(body, { name: 'easydev' }, 'the row posts its own package name')
      return pendingUpdate.promise
    },
  })
  const zh = page.dictionaries.zh
  assert.equal(listGets, 1)

  const row = pluginRow(page, 'easydev')
  row.button.props.onClick()
  await page.settle()
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, true)
  assert.equal(pluginRow(page, 'easydev').button.props.children, zh.updatingPlugin)
  assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, true, 'the single-flight lock covers every row')
  assert.equal(pluginRow(page, 'easyfoo').button.props.children, zh.ownedPluginUpdateAction)
  assert.equal(pluginRow(page, 'easydev').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.updatingPlugin)
  assert.equal(pluginRow(page, 'easyfoo').notice, undefined)
  assert.equal(reloads, 0)
  assert.deepEqual(page.pendingTimers().map((timer) => timer.ms), [180000])

  pendingUpdate.resolve(jsonResponse({ ok: true, name: 'easydev', status: 'updated', before: '0.4.0', after: '0.5.0' }, 200))
  await page.settle()
  assert.equal(reloads, 0, 'a plugin row update never reloads the whole page')
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(pluginRow(page, 'easydev').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.ownedPluginUpdated)
  assert.equal(zh.ownedPluginUpdated, '插件已更新，必须重启 DSH，新版本才会生效；该插件可能仍需按其说明执行同步步骤。')
  assert.equal(page.dictionaries.en.ownedPluginUpdated, 'Plugin updated; DSH must be restarted for the new version to take effect. The plugin may still need its own sync step.')
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, false)
  assert.equal(pluginRow(page, 'easydev').button.props.children, zh.ownedPluginUpdateAction)
  assert.equal(pluginRow(page, 'easydev').versions, `${zh.ownedPluginInstalled} 0.4.0 · ${zh.ownedPluginLatest} 0.5.0`, 'the row keeps showing the version DSH loaded at startup until a restart')
  assert.equal(listGets, 1, 'a finished row update never refetches the list before a restart')
  assert.equal(noticesOf(page).length, 1, 'only the row notice is shown')
  assert.equal(updateBannerOf(page), undefined, 'the EasyDSH banner stays untouched by a row update')

  // The other row is already up to date (200): localized notice, no cross-row bleed.
  await clickPluginRow(page, 'easyfoo')
  assert.deepEqual(
    page.fetchCalls.filter((call) => call.method === 'POST').map((call) => call.body),
    [{ name: 'easydev' }, { name: 'easyfoo' }],
  )
  assert.equal(pluginRow(page, 'easyfoo').notice.props.role, 'status')
  assert.equal(pluginRow(page, 'easyfoo').notice.props.children, zh.pluginUpToDate)
  assert.equal(pluginRow(page, 'easydev').notice.props.children, zh.ownedPluginUpdated, 'the other row keeps its own notice')
  assert.equal(pluginRow(page, 'easyfoo').versions, `${zh.ownedPluginInstalled} 0.1.0 · ${zh.ownedPluginLatest} ${zh.ownedPluginVersionUnknown}`)
  assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false)
  assert.equal(pluginRow(page, 'easydev').button.props.disabled, false)
  assert.equal(listGets, 1, 'an up-to-date row does not refetch the list')
  assert.deepEqual(page.pendingTimers(), [])
  assert.equal(reloads, 0)
})

test('row update failures and request timeouts isolate the other row and release the lock', async () => {
  const list = pluginList([pluginEntry('easydsh', '0.15.0', '0.15.0'), pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)])
  const scenarios = [
    { label: 'update failed 502', status: 502, body: { ok: false, code: 'update-failed', error: 'pnpm error' }, expectedKey: null },
    { label: 'update timeout 504', status: 504, body: { ok: false, code: 'update-timeout', error: '超时' }, expectedKey: 'pluginUpdateTimeout' },
    { label: 'auth 401', status: 401, body: { ok: false, error: 'Unauthorized' }, expectedKey: 'pluginUpdateAuthRequired' },
    { label: 'auth 403', status: 403, body: { ok: false, code: 'owner-only', error: 'nope' }, expectedKey: 'pluginUpdateAuthRequired' },
    { label: 'legacy 202 reloading', status: 202, body: { ok: true, status: 'reloading', before: '0.4.0', after: '0.5.0' }, expectedKey: null },
  ]
  for (const scenario of scenarios) {
    for (const locale of ['zh', 'en']) {
      let reloads = 0
      const page = await mountSettings(serverState(), {
        useDictionary: true,
        locale,
        location: { reload() { reloads += 1 } },
        pluginsResponse: list,
        postResponse: async () => jsonResponse(scenario.body, scenario.status),
      })
      const dict = page.dictionaries[locale]
      await clickPluginRow(page, 'easydev')
      const notice = pluginRow(page, 'easydev').notice
      assert.ok(notice, `${locale}/${scenario.label}`)
      assert.equal(notice.props.role, 'alert', `${locale}/${scenario.label}`)
      const expectedText = scenario.expectedKey === null ? `${dict.pluginUpdateFailed} (HTTP ${scenario.status})` : dict[scenario.expectedKey]
      assert.equal(notice.props.children, expectedText, `${locale}/${scenario.label}`)
      if (locale === 'en') assert.doesNotMatch(notice.props.children, /[\u4e00-\u9fff]/, `${locale}/${scenario.label}`)
      assert.deepEqual(page.pendingTimers(), [], `${locale}/${scenario.label}`)
      assert.equal(pluginRow(page, 'easyfoo').notice, undefined, `${locale}/${scenario.label}: the other row has no notice`)
      assert.equal(noticesOf(page).length, 1, `${locale}/${scenario.label}: the global notice is untouched`)
      assert.equal(pluginRow(page, 'easydev').button.props.disabled, false, `${locale}/${scenario.label}`)
      assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false, `${locale}/${scenario.label}`)
      assert.equal(reloads, 0, `${locale}/${scenario.label}: no whole page reload`)
    }
  }

  // A request that never settles hits the 180s timeout, reports it and unlocks the row.
  const pending = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: list,
    postResponse: (_url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })))
    }),
  })
  await clickPluginRow(pending, 'easydev')
  assert.equal(pluginRow(pending, 'easydev').button.props.disabled, true)
  assert.equal(pluginRow(pending, 'easydev').button.props.children, pending.dictionaries.zh.updatingPlugin)
  assert.deepEqual(pending.pendingTimers().map((timer) => timer.ms), [180000])
  pending.advanceClock(180000)
  await pending.fireTimer(pending.pendingTimers()[0].id)
  const timeoutNotice = pluginRow(pending, 'easydev').notice
  assert.equal(timeoutNotice.props.role, 'alert')
  assert.equal(timeoutNotice.props.children, pending.dictionaries.zh.requestTimeout)
  assert.deepEqual(pending.pendingTimers(), [])
  assert.equal(pluginRow(pending, 'easydev').button.props.disabled, false)
  assert.equal(pluginRow(pending, 'easyfoo').button.props.disabled, false)
  assert.equal(noticesOf(pending).length, 1, 'the global notice is untouched')

  // Leaving the page and unmounting both clear the in-progress row state and its timer.
  const leaving = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    pluginsResponse: list,
    postResponse: () => new Promise(() => {}),
  })
  await clickPluginRow(leaving, 'easydev')
  assert.equal(leaving.pendingTimers().length, 1)
  assert.equal(pluginRow(leaving, 'easydev').button.props.disabled, true, 'the row is locked while the request is in flight')
  await leaving.setView('summary')
  assert.deepEqual(leaving.pendingTimers(), [], 'leaving the page cancels the row timeout')
  await leaving.setView('page')
  assert.equal(pluginRow(leaving, 'easydev').button.props.disabled, false, 'leaving the page releases the row lock')
  assert.equal(pluginRow(leaving, 'easydev').button.props.children, leaving.dictionaries.zh.ownedPluginUpdateAction)
  await clickPluginRow(leaving, 'easydev')
  assert.equal(leaving.pendingTimers().length, 1)
  leaving.unmount()
  assert.deepEqual(leaving.pendingTimers(), [], 'unmounting cancels the row timeout')
})

test('row update failures map every server code to bilingual notices without leaking server prose', async () => {
  const list = pluginList([pluginEntry('easydev', '0.4.0', '0.5.0'), pluginEntry('easyfoo', '0.1.0', null)])
  const cases = [
    { code: 'dsh-busy', status: 409, key: 'pluginUpdateDshBusy' },
    { code: 'busy-unknown', status: 503, key: 'pluginUpdateBusyUnknown' },
    { code: 'package-not-allowed', status: 403, key: 'pluginUpdateNotAllowed' },
    { code: 'invalid-package-name', status: 400, key: 'pluginUpdateInvalidName' },
    { code: 'owner-only', status: 403, key: 'pluginUpdateAuthRequired' },
  ]
  for (const locale of ['zh', 'en']) {
    for (const scenario of cases) {
      const page = await mountSettings(serverState(), {
        useDictionary: true,
        locale,
        pluginsResponse: list,
        postResponse: async () => jsonResponse({ ok: false, code: scenario.code, error: '服务端原始说明' }, scenario.status),
      })
      const dict = page.dictionaries[locale]
      await clickPluginRow(page, 'easydev')
      const notice = pluginRow(page, 'easydev').notice
      assert.ok(notice, `${locale}/${scenario.code}`)
      assert.equal(notice.props.role, 'alert', `${locale}/${scenario.code}`)
      assert.equal(notice.props.children, dict[scenario.key], `${locale}/${scenario.code}`)
      assert.doesNotMatch(notice.props.children, /服务端原始说明/, `${locale}/${scenario.code}`)
      if (locale === 'en') assert.doesNotMatch(notice.props.children, /[\u4e00-\u9fff]/, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easyfoo').notice, undefined, `${locale}/${scenario.code}`)
      assert.deepEqual(page.pendingTimers(), [], `${locale}/${scenario.code}`)
      assert.equal(page.fetchCalls.filter((call) => call.method === 'POST').length, 1, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easydev').button.props.disabled, false, `${locale}/${scenario.code}`)
      assert.equal(pluginRow(page, 'easyfoo').button.props.disabled, false, `${locale}/${scenario.code}`)
    }
  }

  const { zh, en } = (await mountSettings(serverState(), { useDictionary: true, locale: 'zh' })).dictionaries
  for (const key of [
    'sectionOwnedPlugins', 'ownedPluginsIntro', 'ownedPluginInstalled', 'ownedPluginLatest',
    'ownedPluginVersionUnknown', 'ownedPluginUpdateAction', 'ownedPluginUpdated',
    'pluginUpdateDshBusy', 'pluginUpdateBusyUnknown', 'pluginUpdateNotAllowed', 'pluginUpdateInvalidName',
  ]) {
    assert.ok(zh[key]?.length > 0, `zh is missing ${key}`)
    assert.ok(en[key]?.length > 0, `en is missing ${key}`)
    assert.doesNotMatch(en[key], /[\u4e00-\u9fff]/, `en.${key} stays English-only`)
  }
  assert.equal(zh.sectionOwnedPlugins, '自写插件')
  assert.equal(en.sectionOwnedPlugins, 'Self-authored plugins')
  assert.equal(zh.ownedPluginUpdateAction, '更新')
  assert.equal(en.ownedPluginUpdateAction, 'Update')
  assert.equal(zh.pluginUpdateNotAllowed, '该插件不在允许更新的自写插件白名单中。')
  assert.equal(en.pluginUpdateNotAllowed, 'This plugin is not in the self-authored plugin allowlist.')
  assert.notEqual(zh.pluginUpdateNotAllowed, zh.pluginUpdateAuthRequired, 'an allowlist rejection never reads as an expired sign-in')
  assert.notEqual(en.pluginUpdateNotAllowed, en.pluginUpdateAuthRequired, 'an allowlist rejection never reads as an expired sign-in')

  // The EasyDSH update banner shares the same mapping, so the busy codes are localized there too.
  const bannerEn = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'en',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.14.0', installed: '0.14.0', latest: '0.15.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'dsh-busy', error: 'DSH 当前有正在运行的任务' }, 409),
  })
  await bannerEn.clickButton(bannerEn.dictionaries.en.updateNow)
  assert.equal(updateBannerOf(bannerEn).props.role, 'alert')
  assert.equal(updateBannerLines(bannerEn)[0], en.pluginUpdateDshBusy)
  assert.doesNotMatch(updateBannerLines(bannerEn)[0], /[\u4e00-\u9fff]/)
  const bannerZh = await mountSettings(serverState(), {
    useDictionary: true,
    locale: 'zh',
    updateResponse: async () => jsonResponse({ ok: true, current: '0.14.0', installed: '0.14.0', latest: '0.15.0', hasUpdate: true, restartRequired: false, checkedAt: 1 }),
    postResponse: async () => jsonResponse({ ok: false, code: 'busy-unknown', error: '服务端原文' }, 503),
  })
  await bannerZh.clickButton(bannerZh.dictionaries.zh.updateNow)
  assert.equal(updateBannerOf(bannerZh).props.role, 'alert')
  assert.equal(updateBannerLines(bannerZh)[0], zh.pluginUpdateBusyUnknown)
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
  const document = {
    visibilityState: 'visible',
    listeners: new Map(),
    addEventListener(type, handler) {
      const list = this.listeners.get(type) ?? []
      list.push(handler)
      this.listeners.set(type, list)
    },
    removeEventListener(type, handler) {
      const list = this.listeners.get(type) ?? []
      const index = list.indexOf(handler)
      if (index >= 0) list.splice(index, 1)
    },
    dispatch(type) {
      for (const handler of [...(this.listeners.get(type) ?? [])]) handler()
    },
  }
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
