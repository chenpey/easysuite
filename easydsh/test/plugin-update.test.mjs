/**
 * End-to-end tests for EasyDSH's unified self-authored plugin update API.
 *
 * These exercise the real public HTTP entry (`handleApi`) rather than internal
 * helpers: the self-authored plugin list (`GET /easydsh/api/plugins`), the
 * per-package update + in-process hot reload (`POST /easydsh/api/update` with an
 * optional `{ name }`), the fail-closed DSH busy gate, and the per-package
 * reload status map (`pluginUpdates`) that keeps two rows from mixing states.
 *
 * Fixtures: one throwaway profile whose `dependencies` carry installed
 * `github:chenpey/...` plugins (`easydsh`, `easydev`, and the real-form
 * `@local/easydev` scoped package that EasyDSH must leave to EasyDev's own
 * settings page), one declared but uninstalled self-authored plugin (`easyfoo`),
 * and one non-owned dependency (`lodash`).
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BOOT_ID, handleApi } from '../src/admin.js'

const FIXTURE_ROOT = await mkdtemp(join(tmpdir(), 'easydsh-plugin-update-'))
after(() => rm(FIXTURE_ROOT, { recursive: true, force: true }))

const RUNTIME_PNPM = join(FIXTURE_ROOT, 'App', 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
await mkdir(dirname(RUNTIME_PNPM), { recursive: true })
await writeFile(RUNTIME_PNPM, '// bundled pnpm entry fixture\n')

const OWNER = { principal: { kind: 'owner' } }

let profileSeq = 0
/** Throwaway profile with owned/foreign dependencies and installed versions. */
async function makeProfile() {
  profileSeq += 1
  const dir = join(FIXTURE_ROOT, `profile-${profileSeq}`)
  await mkdir(join(dir, 'node_modules', 'easydsh'), { recursive: true })
  await mkdir(join(dir, 'node_modules', 'easydev'), { recursive: true })
  await mkdir(join(dir, 'node_modules', '@local', 'easydev'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['easydsh'] } },
    dependencies: {
      easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
      easydev: 'github:chenpey/easydev',
      '@local/easydev': 'github:chenpey/easydev',
      easyfoo: 'github:chenpey/easyfoo',
      lodash: '^4.17.21',
    },
  }))
  await writeFile(join(dir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.14.0' }))
  await writeFile(join(dir, 'node_modules', 'easydev', 'package.json'), JSON.stringify({ name: 'easydev', version: '0.4.0' }))
  await writeFile(join(dir, 'node_modules', '@local', 'easydev', 'package.json'), JSON.stringify({ name: '@local/easydev', version: '0.44.3' }))
  return dir
}

/**
 * Admin context whose HMR/agents/jobs/waterfall services are injectable.
 * Passing `agents: null` (or `jobs: null`) simulates a host without that service.
 */
function makeCtx({ hmr, agents = { list: async () => [] }, jobs = { list: () => [] }, waterfall } = {}) {
  const calls = []
  const warnings = []
  const resolvedHmr = hmr ?? {
    calls,
    async runExclusive(fn) {
      calls.push('runExclusive:start')
      const result = await fn()
      calls.push('runExclusive:end')
      return result
    },
    async reconcileProfile() { calls.push('reconcileProfile') },
  }
  const services = { hmr: resolvedHmr, agents, jobs }
  const ctx = {
    get: (name) => services[name],
    logger: { warn: (...args) => warnings.push(args) },
    waterfall: waterfall ?? (async (_event, _arg, next) => next()),
    configEditor: {
      entries: () => [{ options: { id: 'easydsh' }, config: { enabled: false } }],
      editRow: async () => {},
    },
    credentials: {
      describe: async () => ({ configured: false }),
      resolve: async () => undefined,
      set: async () => {},
      unset: async () => {},
    },
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
  }
  return { ctx, hmr: resolvedHmr, calls, warnings }
}

function emitterResponse() {
  const res = new EventEmitter()
  res.headersSent = false
  res.destroyed = false
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
  res.end = (text) => { res.body = text; res.headersSent = true }
  return res
}

function apiResponse() {
  return {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text; this.headersSent = true },
  }
}

/** JSON POST request understood by `readJsonBody`. */
function jsonRequest(url, body, headers = {}) {
  const payload = Buffer.from(JSON.stringify(body))
  return {
    url,
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length), ...headers },
    async *[Symbol.asyncIterator]() { yield payload },
  }
}

/** Body-less POST request: no content-type, no async iterator (the v0.14.0 client shape). */
function bodylessRequest(url, headers = {}) {
  return { url, method: 'POST', headers }
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

function readConfig(ctx, state, profileDir) {
  const res = apiResponse()
  return handleApi(ctx, { method: 'GET', url: '/easydsh/api/config', headers: {} }, res, OWNER, { state, profileDir })
    .then(() => JSON.parse(res.body))
}

test('GET /easydsh/api/plugins lists installed self-authored plugins with upstream versions', async (t) => {
  const profileDir = await makeProfile()
  const { ctx } = makeCtx()
  const requested = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    if (String(url).endsWith('/easydev/HEAD/package.json')) return { ok: false, status: 500, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ version: '0.15.0' }) }
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const options = { profileDir }

  const forbidden = apiResponse()
  await handleApi(ctx, { method: 'GET', url: '/easydsh/api/plugins', headers: {} }, forbidden, { principal: { kind: 'share-viewer' } }, options)
  assert.equal(forbidden.status, 403)
  assert.equal(JSON.parse(forbidden.body).code, 'owner-only')

  const wrongMethod = apiResponse()
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/plugins', headers: {} }, wrongMethod, OWNER, options)
  assert.equal(wrongMethod.status, 405)
  assert.equal(JSON.parse(wrongMethod.body).code, 'method-not-allowed')

  const res = apiResponse()
  await handleApi(ctx, { method: 'GET', url: '/easydsh/api/plugins', headers: {} }, res, OWNER, options)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(typeof payload.checkedAt, 'number')
  // Only installed github:chenpey packages survive: `lodash` is foreign,
  // `easyfoo` is declared but not installed, and real-form `@local/easydev` is
  // excluded because EasyDev owns its update reminder on its own settings page.
  // Plain name order puts easydev first.
  assert.deepEqual(payload.plugins.map((plugin) => plugin.name), ['easydev', 'easydsh'])
  assert.equal(payload.plugins.some((plugin) => plugin.name === '@local/easydev'), false)
  assert.equal(payload.plugins[0].name, 'easydev')
  assert.equal(payload.plugins[0].version, '0.4.0')
  assert.equal(payload.plugins[0].spec, 'github:chenpey/easydev')
  assert.equal(payload.plugins[0].latest, null)
  assert.equal(payload.plugins[0].hasUpdate, false)
  assert.equal(typeof payload.plugins[0].error, 'string')
  assert.equal(payload.plugins[1].name, 'easydsh')
  assert.equal(payload.plugins[1].version, '0.14.0')
  assert.equal(payload.plugins[1].spec, 'github:chenpey/easysuite#main&path:/easydsh')
  assert.equal(payload.plugins[1].latest, '0.15.0')
  assert.equal(payload.plugins[1].hasUpdate, true)
  assert.deepEqual(requested, [
    'https://raw.githubusercontent.com/chenpey/easydev/HEAD/package.json',
    'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json',
  ])

  // A second identical request is served from the 60s cache; ?refresh=1 re-asks.
  await handleApi(ctx, { method: 'GET', url: '/easydsh/api/plugins', headers: {} }, apiResponse(), OWNER, options)
  assert.equal(requested.length, 2)
  await handleApi(ctx, { method: 'GET', url: '/easydsh/api/plugins?refresh=1', headers: {} }, apiResponse(), OWNER, options)
  assert.equal(requested.length, 4)
})

test('POST /easydsh/api/update updates a named owned plugin and reports its own reload status', async () => {
  const profileDir = await makeProfile()
  const { ctx, hmr, calls, warnings } = makeCtx()
  const state = { inFlight: false }
  const runCalls = []
  const res = emitterResponse()

  await handleApi(ctx, jsonRequest('/easydsh/api/update', { name: 'easydev' }), res, OWNER, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    reloadDelayMs: 5000,
    runUpdate: async (opts) => {
      runCalls.push(opts)
      return { ok: true, before: '0.4.0', after: '0.5.0' }
    },
  })

  assert.equal(res.status, 202)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    name: 'easydev',
    status: 'reloading',
    before: '0.4.0',
    after: '0.5.0',
    bootId: BOOT_ID,
  })
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].packageName, 'easydev')
  assert.equal(runCalls[0].cwd, profileDir)
  assert.equal(runCalls[0].pnpmPath, RUNTIME_PNPM)
  // The reload waits for the response so the client receives bootId first.
  assert.deepEqual(hmr.calls, [])
  assert.equal(state.inFlight, true)

  res.emit('finish')
  await tick()
  assert.deepEqual(hmr.calls, ['runExclusive:start', 'reconcileProfile', 'runExclusive:end'])
  assert.equal(state.inFlight, false)
  assert.equal(warnings.length, 0)
  assert.equal(calls.filter((entry) => typeof entry !== 'string').length, 0)

  const payload = await readConfig(ctx, state, profileDir)
  assert.equal(payload.reloadStatus, null)
  assert.deepEqual(payload.pluginUpdates.easydev, {
    phase: 'reloaded',
    sourceBootId: BOOT_ID,
    before: '0.4.0',
    after: '0.5.0',
    postUpdateHint: true,
  })
})

test('POST /easydsh/api/update without a JSON body still updates easydsh and mirrors reloadStatus', async () => {
  const profileDir = await makeProfile()
  const variants = [
    { label: 'no headers at all', request: bodylessRequest('/easydsh/api/update') },
    { label: 'explicit zero content-length', request: bodylessRequest('/easydsh/api/update', { 'content-length': '0' }) },
    { label: 'empty JSON object body', request: jsonRequest('/easydsh/api/update', {}) },
  ]

  for (const variant of variants) {
    const { ctx, hmr } = makeCtx()
    const state = { inFlight: false }
    const runCalls = []
    const res = emitterResponse()
    await handleApi(ctx, variant.request, res, OWNER, {
      state,
      profileDir,
      pnpm: RUNTIME_PNPM,
      reloadDelayMs: 5000,
      runUpdate: async (opts) => {
        runCalls.push(opts)
        return { ok: true, before: '0.14.0', after: '0.15.0' }
      },
    })
    assert.equal(res.status, 202, variant.label)
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      name: 'easydsh',
      status: 'reloading',
      before: '0.14.0',
      after: '0.15.0',
      bootId: BOOT_ID,
    }, variant.label)
    assert.equal(runCalls[0].packageName, 'easydsh', variant.label)
    res.emit('finish')
    await tick()
    assert.deepEqual(hmr.calls, ['runExclusive:start', 'reconcileProfile', 'runExclusive:end'], variant.label)
    assert.equal(state.inFlight, false, variant.label)

    const payload = await readConfig(ctx, state, profileDir)
    // The v0.14.0 shape is preserved exactly for old clients polling reloadStatus.
    assert.deepEqual(payload.reloadStatus, { phase: 'reloaded', sourceBootId: BOOT_ID }, variant.label)
    assert.deepEqual(payload.pluginUpdates.easydsh, { phase: 'reloaded', sourceBootId: BOOT_ID }, variant.label)
  }
})

test('POST /easydsh/api/update refuses unsafe names, non-owned plugins and a busy/unknown DSH', async () => {
  const profileDir = await makeProfile()
  const cases = [
    { label: 'path traversal name', request: jsonRequest('/easydsh/api/update', { name: '../evil' }), status: 400, code: 'invalid-package-name' },
    { label: 'option-looking name', request: jsonRequest('/easydsh/api/update', { name: '--flag' }), status: 400, code: 'invalid-package-name' },
    { label: 'empty name', request: jsonRequest('/easydsh/api/update', { name: '' }), status: 400, code: 'invalid-package-name' },
    { label: 'non-string name', request: jsonRequest('/easydsh/api/update', { name: 42 }), status: 400, code: 'invalid-package-name' },
    { label: 'non-owned dependency', request: jsonRequest('/easydsh/api/update', { name: 'lodash' }), status: 403, code: 'package-not-allowed' },
    { label: 'declared but not installed owned plugin', request: jsonRequest('/easydsh/api/update', { name: 'easyfoo' }), status: 403, code: 'package-not-allowed' },
    { label: 'EasyDev manages its own update flow', request: jsonRequest('/easydsh/api/update', { name: '@local/easydev' }), status: 403, code: 'package-not-allowed' },
    {
      label: 'unsupported media type',
      request: {
        url: '/easydsh/api/update',
        method: 'POST',
        headers: { 'content-length': '8' },
        async *[Symbol.asyncIterator]() { yield Buffer.from('not json') },
      },
      status: 415,
      code: 'unsupported-media-type',
    },
    {
      label: 'running agent',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: { agents: { list: async () => [{ id: 'a1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }] } },
      status: 409,
      code: 'dsh-busy',
    },
    {
      label: 'queued inbox turn',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: { agents: { list: async () => [{ id: 'a1', status: 'idle', inbox: { nextTurn: [{}], nextStep: [] } }] } },
      status: 409,
      code: 'dsh-busy',
    },
    {
      label: 'running job',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: { jobs: { list: () => [{ status: 'running' }] } },
      status: 409,
      code: 'dsh-busy',
    },
    {
      label: 'scheduled reminder',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: {
        agents: { list: async () => [{ id: 'a1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }] },
        waterfall: async () => [{ kind: 'schedule' }],
      },
      status: 409,
      code: 'dsh-busy',
    },
    {
      label: 'missing agents service',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: { agents: null },
      status: 503,
      code: 'busy-unknown',
    },
    {
      label: 'probe throws',
      request: jsonRequest('/easydsh/api/update', { name: 'easydev' }),
      busy: { agents: { list: async () => { throw new Error('probe exploded') } } },
      status: 503,
      code: 'busy-unknown',
    },
  ]

  for (const entry of cases) {
    const { ctx, hmr } = makeCtx(entry.busy ?? {})
    const state = { inFlight: false }
    const runCalls = []
    const res = emitterResponse()
    await handleApi(ctx, entry.request, res, OWNER, {
      state,
      profileDir,
      pnpm: RUNTIME_PNPM,
      runUpdate: async (opts) => {
        runCalls.push(opts)
        return { ok: true, before: '0.4.0', after: '0.5.0' }
      },
    })
    assert.equal(res.status, entry.status, entry.label)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, entry.label)
    assert.equal(payload.code, entry.code, entry.label)
    assert.deepEqual(runCalls, [], entry.label)
    assert.deepEqual(hmr.calls, [], entry.label)
    assert.equal(state.inFlight, false, entry.label)
  }
})
