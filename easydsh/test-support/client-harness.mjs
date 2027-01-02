import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const SOURCE = new URL('../src/client.js', import.meta.url)

export const CONFIG_URL = 'easydsh/api/config'
export const PROVISION_URL = 'easydsh/api/provision'
export const CLEANUP_URL = 'easydsh/api/cleanup'
export const UPDATE_URL = 'easydsh/api/update'
export const UPDATE_REFRESH_URL = 'easydsh/api/update?refresh=1'
export const PLUGINS_URL = 'easydsh/api/plugins'
export const PUSH_STATUS_URL = 'easydsh/api/push/status'
export const PUSH_SUBSCRIBE_URL = 'easydsh/api/push/subscribe'
export const PUSH_UNSUBSCRIBE_URL = 'easydsh/api/push/unsubscribe'
export const PUSH_TEST_URL = 'easydsh/api/push/test'

export function createElement(type, props, ...children) {
  const nextProps = { ...(props ?? {}) }
  if (children.length === 1) nextProps.children = children[0]
  else if (children.length > 1) nextProps.children = children
  return { type, props: nextProps }
}

export function stubReact() {
  return { Fragment: 'Fragment', createElement, useCallback: (fn) => fn, useEffect() {}, useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}] }
}

export function createFakeDom({ visibilityState = 'visible' } = {}) {
  return {
    visibilityState,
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
}

export async function loadClient(React = stubReact(), fetch, globals = {}) {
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

export function findElement(node, predicate) {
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

export function findAllElements(node, predicate, found = []) {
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

export function noticesOf(page) {
  return findAllElements(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}

export function sectionTitles(page) {
  return findAllElements(page.tree, (node) => node.type === 'h4' && node.props?.className === 'cfr-section-title').map((node) => node.props.children)
}

export function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export function jsonResponse(data, status = 200) { return { ok: status >= 200 && status < 300, status, async json() { return data } } }
export function nonJsonResponse(status = 502) { return { ok: false, status, async json() { throw new SyntaxError('not json') } } }

export function serverState({ enabled = false, publicHostname = 'dsh.example.com', teamDomain = '', audience = '', apiTokenConfigured = false, hostTrusted = false, tokenSource = null, tunnelMode = 'token', canSave = true } = {}) {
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

export function tokenInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-api-token') }
export function hostnameInput(page) { return findElement(page.tree, (node) => node.type === 'input' && node.props.id === 'cfr-public-hostname') }
export function noticeOf(page) {
  return findElement(page.tree, (node) => node.type === 'p' && String(node.props?.className ?? '').includes('cfr-notice'))
}

export function updateBannerOf(page) {
  return findElement(page.tree, (node) => node.type === 'div' && String(node.props?.className ?? '').split(' ').includes('cfr-update'))
}

export function updateBannerLines(page) {
  const banner = updateBannerOf(page)
  if (banner === undefined) return []
  return findAllElements(banner, (node) => node.type === 'p' && node.props?.className === 'cfr-update-text').map((node) => node.props.children)
}

export function updateButtonOf(page) {
  return findElement(page.tree, (node) => node.type === 'button' && node.props?.className === 'cfr-button cfr-update-button')
}

export function bannerComesFirst(page) {
  const root = findElement(page.tree, (node) => node.type === 'div' && node.props?.className === 'cfr-root')
  const children = root?.props?.children
  const visible = (Array.isArray(children) ? children : [children])
    .filter((node) => node !== null && node !== undefined && node.type !== 'style' && node.props?.className !== 'cfr-readonly')
  return visible[0] === updateBannerOf(page)
}

function sameDeps(a, b) {
  return a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

export async function mountSettings(server, options = {}) {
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
