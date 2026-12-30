import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BOOT_ID,
  apply,
  cleanupFromUi,
  getTokenState,
  handleApi,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  projectConfig,
  provisionFromUi,
  saveConfig,
  sanitizeUiConfig,
  defaultUpdateState,
  updatePluginFromUi,
} from '../src/admin.js'
import {
  profileDirFromModuleFile,
  resolveProfileDir,
} from '../scripts/lifecycle-core.mjs'
function apiResponse() {
  return {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
  }
}
function iterableRequest(headers, chunks) {
  let produced = 0
  return {
    url: '/easydsh/api/config',
    method: 'POST',
    headers,
    async *[Symbol.asyncIterator]() { for (const size of chunks) { produced += size ; yield Buffer.alloc(size, 97) } },
    get produced() { return produced },
  }
}

test('only an owner Peer may manage the settings API', async () => {
  assert.equal(isOwnerPeer({ principal: { kind: 'owner' } }), true); assert.equal(isOwnerPeer({ principal: { kind: 'share-viewer' } }), false); assert.equal(isOwnerPeer(undefined), false)
  const res = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/config', method: 'GET', headers: {} }, res, { principal: { kind: 'share-viewer' } })
  assert.equal(res.status, 403); assert.equal(JSON.parse(res.body).code, 'owner-only')
})

test('trusted-host comparison and Cloudflare detection drive the remote-save guard', () => {
  assert.equal(isPublicHostTrusted(['dsh.example.test'], 'DSH.Example.TEST'), true); assert.equal(isPublicHostTrusted(['DSH.Example.TEST'], 'dsh.example.test'), true); assert.equal(isPublicHostTrusted(['dsh.example.test:443'], 'dsh.example.test'), false); assert.equal(isPublicHostTrusted(['other.example.test'], 'dsh.example.test'), false)
  assert.equal(isPublicHostTrusted([{ __jsExpr: 'ctx.webStartup.trustedHosts' }], 'dsh.example.test'), false); assert.equal(isPublicHostTrusted(['dsh.example.test'], ''), false)
  for (const headers of [
    { 'cf-ray': 'abc' },
    { 'cf-connecting-ip': '203.0.113.1' },
    { 'cf-access-jwt-assertion': 'jwt' },
    { host: 'dsh.example.com' },
    { host: 'dsh.example.com:443' },
    { host: 'dsh.example.com.' },
  ]) {
    assert.equal(isViaCloudflare(headers, 'dsh.example.com'), true, JSON.stringify(headers))
  }
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com'), false); assert.equal(isViaCloudflare({}, ''), false); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '192.168.1.20'), true); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::1'), false); assert.equal(isViaCloudflare({ host: '127.0.0.1:3080' }, 'dsh.example.com', '::ffff:127.0.0.1'), false)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com' }, 'https://dsh.example.com/'), true)
  assert.equal(isViaCloudflare({ host: 'dsh.example.com:443' }, 'https://DSH.Example.com/'), true)
  assert.equal(isViaCloudflare({ host: 'other.example.com' }, 'https://dsh.example.com/'), false)
})

test('the form projection coerces bad types and sanitizeUiConfig whitelists, trims and deduplicates', () => {
  const projected = projectConfig({
    enabled: 'yes',
    publicHostname: 42,
    teamDomain: null,
    allowedIdentities: ['alice@example.com', 7, ' bob@example.com '],
    managedAccessAppId: 'app-secret',
    managedTrustedHosts: ['evil.example.test'],
    clockSkewSeconds: '30',
  })
  assert.deepEqual(projected, {
    enabled: false,
    publicHostname: '',
    teamDomain: '',
    audience: '',
    allowedIdentities: ['alice@example.com', 'bob@example.com'],
    clockSkewSeconds: 30,
  })
  assert.equal(Object.hasOwn(projected, 'managedAccessAppId'), false)
  assert.equal(Object.hasOwn(projected, 'managedTrustedHosts'), false)
  assert.equal(projectConfig(null).allowedIdentities.length, 0)
  for (const value of [0, 30, 120]) assert.equal(projectConfig({ clockSkewSeconds: value }).clockSkewSeconds, value)
  assert.equal(projectConfig({ clockSkewSeconds: 121 }).clockSkewSeconds, 30)
  assert.equal(projectConfig({ clockSkewSeconds: 999 }).clockSkewSeconds, 30)
  assert.equal(projectConfig({ clockSkewSeconds: -1 }).clockSkewSeconds, 30)
  const clean = sanitizeUiConfig({
    enabled: true,
    publicHostname: ' dsh.example.com ',
    teamDomain: ' https://team.cloudflareaccess.com ',
    audience: ' aud ',
    allowedIdentities: [' alice@example.com ', '', 'alice@example.com', 'sub:u,1'],
    clockSkewSeconds: 0,
    ignored: 'value',
    managedAccessAppId: 'app-secret',
    managedTrustedHosts: ['evil.example.test'],
  })
  assert.deepEqual(clean, {
    enabled: true,
    publicHostname: 'dsh.example.com',
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud',
    allowedIdentities: ['alice@example.com', 'sub:u,1'],
    clockSkewSeconds: 0,
  })
  assert.equal(Object.hasOwn(clean, 'managedAccessAppId'), false)
  assert.equal(Object.hasOwn(clean, 'managedTrustedHosts'), false)
  for (const input of [
    { enabled: 'yes', allowedIdentities: [] },
    { enabled: false, allowedIdentities: 'alice@example.com' },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
    { enabled: false, allowedIdentities: ['alice@example.com'], clockSkewSeconds: 121 },
    { enabled: false, allowedIdentities: ['alice@example.com'], publicHostname: 7 },
  ]) {
    assert.throws(() => sanitizeUiConfig(input), /必须|只能/)
  }
})

test('the config API caps the JSON body for declared, chunked and synchronously finished responses', async () => {
  const declared = iterableRequest(
    { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) },
    [8 * 1024, 8 * 1024, 8 * 1024],
  )
  const declaredRes = apiResponse()
  await handleApi(undefined, declared, declaredRes, { principal: { kind: 'owner' } })
  assert.equal(declaredRes.status, 413); assert.equal(JSON.parse(declaredRes.body).code, 'body-too-large'); assert.equal(declaredRes.headers.connection, 'close'); assert.equal(declared.produced, 0)
  const chunked = iterableRequest( { 'content-type': 'application/json' }, Array.from({ length: 128 }, () => 8 * 1024), )
  const chunkedRes = apiResponse()
  await handleApi(undefined, chunked, chunkedRes, { principal: { kind: 'owner' } })
  assert.equal(chunkedRes.status, 413); assert.equal(JSON.parse(chunkedRes.body).code, 'body-too-large'); assert.equal(chunkedRes.headers.connection, 'close'); assert.ok(chunked.produced <= 64 * 1024 + 8 * 1024, `read ${chunked.produced} bytes`)
  const syncReq = iterableRequest( { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) }, [1024], )
  let destroys = 0
  syncReq.destroy = () => { destroys += 1 }
  const finishHandlers = []
  const syncRes = {
    headersSent: false,
    destroyed: false,
    writableFinished: false,
    once(event, handler) { if (event === 'finish') finishHandlers.push(handler) },
    writeHead(status, headers) { this.status = status ; this.headers = headers ; this.headersSent = true },
    end(text) { this.body = text ; this.writableFinished = true ; for (const handler of finishHandlers.splice(0)) handler() },
  }
  await handleApi(undefined, syncReq, syncRes, { principal: { kind: 'owner' } })
  assert.equal(syncRes.status, 413); assert.ok(destroys > 0, 'finish-triggered request destruction must be registered before res.end()')
})

test('token state distinguishes stored, environment and missing values', async () => {
  const credentials = (info) => ({ async describe() { return info } })
  assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'file' })), { tokenConfigured: true, tokenSource: 'stored' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'env' })), { tokenConfigured: true, tokenSource: 'env' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'project-env' })), { tokenConfigured: true, tokenSource: 'project-env' }); assert.deepEqual(await getTokenState(credentials({ configured: true, source: 'user-env' })), { tokenConfigured: true, tokenSource: 'user-env' })
  assert.deepEqual(await getTokenState(credentials({ configured: false })), { tokenConfigured: false, tokenSource: null }); await assert.rejects(getTokenState({ async describe() { throw new Error('offline') } }), /DSH Credentials/)
})

const OWNER_PEER = { principal: { kind: 'owner' } }
const HOST_ERROR_DETAIL = 'RAW-HOST-DETAIL /Users/alice/.dsh/sessions/session-root.jsonl'
function sessionDeleteRequest({ method = 'POST', headers = { 'content-type': 'application/json' }, body } = {}) {
  const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  const chunks = text === undefined ? [] : [Buffer.from(text)]
  return {
    url: '/easydsh/api/sessions/delete',
    method,
    headers,
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
}
function sessionDeleteContext({ registry, hasRegistry = true } = {}) {
  const warnings = []
  const ctx = {
    get(name) { return name === 'workspaceRegistry' && hasRegistry ? registry : undefined },
    logger: { warn(...args) { warnings.push(args) } },
  }
  return { ctx, warnings }
}
function hostError(name, extra = {}) {
  const error = new Error(HOST_ERROR_DETAIL)
  error.name = name
  Object.assign(error, extra)
  return error
}
function sessionDeleteFailureCase(label, failure, expected, extra = {}) {
  return {
    label,
    failure,
    ...expected,
    ...extra,
    setup() {
      const calls = []
      const registry = { async deleteSession(sessionId) { calls.push(sessionId); throw failure } }
      const { ctx, warnings } = sessionDeleteContext({ registry })
      return { ctx, warnings, calls }
    },
  }
}

test('the session delete API deletes through workspaceRegistry for local and remote Cloudflare owners', async () => {
  for (const headers of [
    { 'content-type': 'application/json', host: '127.0.0.1:3080' },
    { 'content-type': 'application/json', host: 'dsh.example.com', 'cf-ray': 'abc123', 'cf-access-jwt-assertion': 'jwt-token' },
  ]) {
    const calls = []
    const registry = { async deleteSession(sessionId) { calls.push(sessionId); return ['session-root', 'session-child'] } }
    const { ctx, warnings } = sessionDeleteContext({ registry })
    const res = apiResponse()
    await handleApi(ctx, sessionDeleteRequest({ headers, body: { sessionId: 'session-root' } }), res, OWNER_PEER)
    assert.equal(res.status, 200, JSON.stringify(headers))
    assert.deepEqual(JSON.parse(res.body), { ok: true, sessionId: 'session-root', deletedSessionIds: ['session-root', 'session-child'] })
    assert.deepEqual(calls, ['session-root'])
    assert.deepEqual(warnings, [])
  }
})

test('the session delete API rejects non-owners, wrong methods and malformed bodies before touching the registry', async () => {
  const invalidId = { status: 400, code: 'invalid-session-id', error: 'sessionId 必须是非空字符串' }
  const scenarios = [
    { label: 'share-viewer peer', peer: { principal: { kind: 'share-viewer' } }, request: sessionDeleteRequest({ body: { sessionId: 'session-1' } }), status: 403, code: 'owner-only' },
    { label: 'absent peer', peer: undefined, request: sessionDeleteRequest({ body: { sessionId: 'session-1' } }), status: 403, code: 'owner-only' },
    { label: 'GET method', request: sessionDeleteRequest({ method: 'GET' }), status: 405, code: 'method-not-allowed', error: '只支持 POST', allow: 'POST' },
    { label: 'DELETE method', request: sessionDeleteRequest({ method: 'DELETE' }), status: 405, code: 'method-not-allowed', error: '只支持 POST', allow: 'POST' },
    { label: 'non-JSON content type', request: sessionDeleteRequest({ headers: { 'content-type': 'text/plain' }, body: { sessionId: 'session-1' } }), status: 415, code: 'unsupported-media-type', errorMatch: /Content-Type/ },
    { label: 'empty body', request: sessionDeleteRequest({ body: undefined }), status: 400, code: 'invalid-json' },
    { label: 'malformed JSON body', request: sessionDeleteRequest({ body: '{' }), status: 400, code: 'invalid-json' },
    { label: 'array body', request: sessionDeleteRequest({ body: ['session-1'] }), status: 400, code: 'invalid-json' },
    { label: 'missing sessionId', request: sessionDeleteRequest({ body: {} }), ...invalidId },
    { label: 'empty sessionId', request: sessionDeleteRequest({ body: { sessionId: '' } }), ...invalidId },
    { label: 'whitespace-only sessionId', request: sessionDeleteRequest({ body: { sessionId: '   ' } }), ...invalidId },
    { label: 'padded sessionId', request: sessionDeleteRequest({ body: { sessionId: ' session-1 ' } }), ...invalidId },
    { label: 'non-string sessionId', request: sessionDeleteRequest({ body: { sessionId: 42 } }), ...invalidId },
    { label: 'oversized sessionId', request: sessionDeleteRequest({ body: { sessionId: 'x'.repeat(257) } }), ...invalidId },
  ]
  for (const scenario of scenarios) {
    const calls = []
    const registry = { async deleteSession(sessionId) { calls.push(sessionId); return ['session-1'] } }
    const { ctx } = sessionDeleteContext({ registry })
    const res = apiResponse()
    const peer = Object.hasOwn(scenario, 'peer') ? scenario.peer : OWNER_PEER
    await handleApi(ctx, scenario.request, res, peer)
    assert.equal(res.status, scenario.status, scenario.label)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, scenario.label)
    assert.equal(payload.code, scenario.code, scenario.label)
    if (scenario.error !== undefined) assert.equal(payload.error, scenario.error, scenario.label)
    if (scenario.errorMatch !== undefined) assert.match(payload.error, scenario.errorMatch, scenario.label)
    if (scenario.allow !== undefined) assert.equal(res.headers.allow, scenario.allow, scenario.label)
    assert.deepEqual(calls, [], `${scenario.label} must not call workspaceRegistry.deleteSession`)
  }
})

test('the session delete API maps workspace and host failures to fixed status codes without leaking host text', async () => {
  const scenarios = [
    { label: 'missing workspaceRegistry', setup: () => sessionDeleteContext({ hasRegistry: false }), status: 503, code: 'workspace-unavailable', error: '工作区服务当前不可用，无法删除会话。' },
    { label: 'missing deleteSession method', setup: () => sessionDeleteContext({ registry: {} }), status: 501, code: 'delete-unsupported', error: '当前 DSH 宿主版本不支持删除会话。' },
    sessionDeleteFailureCase('WorkspaceUnknownSessionError', hostError('WorkspaceUnknownSessionError'), { status: 404, code: 'session-not-found', error: '找不到该会话，可能已被删除。' }),
    sessionDeleteFailureCase('WorkspaceSessionDeleteOriginError', hostError('WorkspaceSessionDeleteOriginError'), { status: 409, code: 'session-delete-subagent', error: '子代理会话不能单独删除，请删除创建它的父会话。' }),
    sessionDeleteFailureCase('WorkspaceSessionDeleteUnsupportedError', hostError('WorkspaceSessionDeleteUnsupportedError'), { status: 501, code: 'delete-unsupported', error: '当前会话存储后端不支持删除会话。' }),
    sessionDeleteFailureCase('SESSION_DELETE_UNSUPPORTED code', hostError('HarnessError', { code: 'SESSION_DELETE_UNSUPPORTED' }), { status: 501, code: 'delete-unsupported', error: '当前会话存储后端不支持删除会话。' }),
    sessionDeleteFailureCase('WorkspaceSessionReleaseTimeoutError', hostError('WorkspaceSessionReleaseTimeoutError'), { status: 504, code: 'session-release-timeout', error: '释放会话占用超时，请稍后重试。' }),
    sessionDeleteFailureCase('SessionAlreadyOwnedError', hostError('SessionAlreadyOwnedError'), { status: 409, code: 'session-in-use', error: '该会话当前处于活跃占用状态，暂时无法删除。请在重启 DSH 后再试。' }),
    sessionDeleteFailureCase('WorkspaceSessionDeleteFailedError', hostError('WorkspaceSessionDeleteFailedError', { remainingSessionIds: ['s1', 42, { id: 'x' }] }), { status: 500, code: 'session-delete-failed', error: '删除会话未能完全完成，部分历史或记录可能仍存在，请刷新列表核对。' }, { partial: true, partialDetails: ['s1'], warn: true }),
    sessionDeleteFailureCase('unknown host Error', new Error(HOST_ERROR_DETAIL), { status: 500, code: 'internal', error: '删除会话失败，请查看 DSH 日志。' }, { warn: true }),
  ]
  for (const scenario of scenarios) {
    const { ctx, warnings, calls } = scenario.setup()
    const res = apiResponse()
    await handleApi(ctx, sessionDeleteRequest({ body: { sessionId: 'session-root' } }), res, OWNER_PEER)
    assert.equal(res.status, scenario.status, scenario.label)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, scenario.label)
    assert.equal(payload.code, scenario.code, scenario.label)
    assert.equal(payload.error, scenario.error, scenario.label)
    assert.equal(payload.error.includes('/Users/'), false, scenario.label)
    assert.equal(res.body.includes('RAW-HOST-DETAIL'), false, scenario.label)
    if (scenario.partial === true) {
      assert.equal(payload.partial, true, scenario.label)
      assert.deepEqual(payload.partialDetails, scenario.partialDetails, scenario.label)
    } else {
      assert.equal(Object.hasOwn(payload, 'partial'), false, scenario.label)
    }
    if (calls !== undefined) assert.deepEqual(calls, ['session-root'], scenario.label)
    if (scenario.warn === true) {
      assert.equal(warnings.length, 1, scenario.label)
      assert.equal(warnings[0][0], 'easydsh: 删除会话失败', scenario.label)
      assert.equal(warnings[0][1], scenario.failure, scenario.label)
    }
  }
})


// --- plugin update & HMR hot-reload API --------------------------------------

const UPDATE_FIXTURE_ROOT = await mkdtemp(join(tmpdir(), 'easydsh-update-api-'))
after(() => rm(UPDATE_FIXTURE_ROOT, { recursive: true, force: true }))

const RUNTIME_PNPM = join(UPDATE_FIXTURE_ROOT, 'App', 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
await mkdir(dirname(RUNTIME_PNPM), { recursive: true })
await writeFile(RUNTIME_PNPM, '// bundled pnpm entry fixture\n')

let profileSeq = 0
async function makeProfile({ version = '0.13.2', dependencies = {}, installed = {} } = {}) {
  profileSeq += 1
  const dir = join(UPDATE_FIXTURE_ROOT, `profile-${profileSeq}`)
  await mkdir(join(dir, 'node_modules', 'easydsh'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['easydsh'] } },
    dependencies: { easydsh: 'github:chenpey/easysuite#main&path:/easydsh', ...dependencies },
  }))
  if (version !== null) {
    await writeFile(join(dir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version }))
  }
  // Extra installed packages (e.g. an owned `easydev`) with their own versions;
  // a key mapped to `null` stays declared but uninstalled.
  for (const [name, installedVersion] of Object.entries(installed)) {
    if (installedVersion === null) continue
    await mkdir(join(dir, 'node_modules', name), { recursive: true })
    await writeFile(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: installedVersion }))
  }
  return dir
}

/**
 * Admin context whose HMR and DSH services are injectable. The default
 * `agents`/`jobs`/`waterfall` stubs report an idle DSH, so the update busy gate
 * (probeDshBusy) sees no live work; pass `agents: null`/`jobs: null` to model a
 * host without those services.
 */
function makeHmrCtx({ hmr, logger, entries, credentials, agents, jobs, waterfall } = {}) {
  const warnings = []
  const resolvedHmr = hmr === undefined
    ? {
      calls: [],
      async runExclusive(fn) {
        this.calls.push('runExclusive:start')
        const result = await fn()
        this.calls.push('runExclusive:end')
        return result
      },
      async reconcileProfile() {
        this.calls.push('reconcileProfile')
      },
    }
    : hmr
  const services = {
    hmr: resolvedHmr,
    agents: agents === undefined ? { list: async () => [] } : agents,
    jobs: jobs === undefined ? { list: () => [] } : jobs,
  }
  const ctx = {
    get: (name) => services[name],
    logger: logger ?? { warn: (...args) => warnings.push(args) },
    waterfall: waterfall ?? (async (_event, _arg, next) => next()),
    configEditor: {
      entries: () => entries ?? [{ options: { id: 'easydsh' }, config: { enabled: false } }],
      editRow: async () => {},
    },
    credentials: credentials ?? {
      describe: async () => ({ configured: false }),
      resolve: async () => undefined,
      set: async () => {},
      unset: async () => {},
    },
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
  }
  return { ctx, hmr: resolvedHmr, warnings }
}

function emitterResponse() {
  const res = new EventEmitter()
  res.headersSent = false
  res.destroyed = false
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
  res.end = (text) => { res.body = text; res.headersSent = true }
  return res
}

test('removed legacy maintenance/restart/package-updates routes return 404', async () => {
  const { ctx } = makeHmrCtx()
  for (const [method, url] of [
    ['GET', '/easydsh/api/maintenance'],
    ['POST', '/easydsh/api/restart'],
    ['GET', '/easydsh/api/package-updates'],
  ]) {
    const res = apiResponse()
    await handleApi(ctx, { method, url, headers: {} }, res, { principal: { kind: 'owner' } })
    assert.equal(res.status, 404, `${method} ${url}`)
    assert.equal(JSON.parse(res.body).code, 'not-found')
  }
})

test('GET /easydsh/api/config returns bootId without legacy restart fields', async () => {
  const { ctx } = makeHmrCtx()
  const res = apiResponse()
  await handleApi(ctx, { method: 'GET', url: '/easydsh/api/config', headers: {} }, res, { principal: { kind: 'owner' } })
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.bootId, BOOT_ID)
  assert.equal('canRestart' in payload, false)
  assert.equal('platformCanRestart' in payload, false)
  assert.equal('restart' in payload, false)
})

test('POST /easydsh/api/update updates plugin, flushes 202, and runs hmr.runExclusive(() => hmr.reconcileProfile()) on finish', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx, hmr } = makeHmrCtx()
  const res = emitterResponse()
  const state = { inFlight: false }
  const runCalls = []

  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, res, { principal: { kind: 'owner' } }, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    reloadDelayMs: 5000,
    runUpdate: async (opts) => {
      runCalls.push(opts)
      return { ok: true, before: '0.13.2', after: '0.13.3' }
    },
  })

  assert.equal(res.status, 202)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    name: 'easydsh',
    status: 'reloading',
    before: '0.13.2',
    after: '0.13.3',
    bootId: BOOT_ID,
  })
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].cwd, profileDir)
  assert.equal(runCalls[0].pnpmPath, RUNTIME_PNPM)
  // HMR must wait until the response finishes flushing so the client gets bootId first.
  assert.deepEqual(hmr.calls, [])
  assert.equal(state.inFlight, true)

  res.emit('finish')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(hmr.calls, ['runExclusive:start', 'reconcileProfile', 'runExclusive:end'])
  assert.equal(state.inFlight, false)
})

test('POST /easydsh/api/update returns 200 up-to-date and skips HMR when version is unchanged', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx, hmr } = makeHmrCtx()
  const res = emitterResponse()
  const state = { inFlight: false }

  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, res, { principal: { kind: 'owner' } }, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
  })

  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    name: 'easydsh',
    status: 'up-to-date',
    before: '0.13.2',
    after: '0.13.2',
    bootId: BOOT_ID,
  })
  res.emit('finish')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(hmr.calls, [])
  assert.equal(state.inFlight, false)
})

test('POST /easydsh/api/update validates owner, method, HMR service, profileDir, pnpm, and update errors', async () => {
  const profileDir = await makeProfile()
  const { ctx } = makeHmrCtx()

  // Non-owner -> 403
  const forbidden = apiResponse()
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, forbidden, { principal: { kind: 'share-viewer' } })
  assert.equal(forbidden.status, 403)
  assert.equal(JSON.parse(forbidden.body).code, 'owner-only')

  // Wrong method -> 405 Allow: GET, POST
  const wrongMethod = apiResponse()
  await handleApi(ctx, { method: 'DELETE', url: '/easydsh/api/update', headers: {} }, wrongMethod, { principal: { kind: 'owner' } })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'GET, POST')

  // Missing HMR service -> 501
  const { ctx: noHmrCtx } = makeHmrCtx({ hmr: null })
  const noHmr = apiResponse()
  await handleApi(noHmrCtx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, noHmr, { principal: { kind: 'owner' } }, {
    state: { inFlight: false },
    profileDir,
    pnpm: RUNTIME_PNPM,
  })
  assert.equal(noHmr.status, 501)
  assert.equal(JSON.parse(noHmr.body).code, 'hmr-unavailable')

  // Missing profileDir -> 503
  const noProfile = apiResponse()
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, noProfile, { principal: { kind: 'owner' } }, {
    state: { inFlight: false },
    profileDir: null,
    pnpm: RUNTIME_PNPM,
  })
  assert.equal(noProfile.status, 503)
  assert.equal(JSON.parse(noProfile.body).code, 'update-unavailable')

  // Missing pnpm -> 503
  const noPnpm = apiResponse()
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, noPnpm, { principal: { kind: 'owner' } }, {
    state: { inFlight: false },
    profileDir,
    pnpm: null,
  })
  assert.equal(noPnpm.status, 503)
  assert.equal(JSON.parse(noPnpm.body).code, 'update-unavailable')

  // pnpm update failure -> 502 and lock released
  const failState = { inFlight: false }
  const failed = apiResponse()
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, failed, { principal: { kind: 'owner' } }, {
    state: failState,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: false, error: 'network timeout' }),
  })
  assert.equal(failed.status, 502)
  assert.equal(JSON.parse(failed.body).code, 'update-failed')
  assert.match(JSON.parse(failed.body).error, /network timeout/)
  assert.equal(failState.inFlight, false)
})

test('updatePluginFromUi logs a warning and releases inFlight if HMR reload rejects', async () => {
  const profileDir = await makeProfile()
  const boom = new Error('hmr crashed')
  const { ctx, warnings } = makeHmrCtx({
    hmr: {
      runExclusive: async (fn) => fn(),
      reconcileProfile: async () => { throw boom },
    },
  })
  const state = { inFlight: false }
  const outcome = await updatePluginFromUi(ctx, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.3' }),
  })
  assert.equal(outcome.statusCode, 202)
  assert.equal(state.inFlight, true)
  outcome.reload()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(state.inFlight, false)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], 'easydsh: HMR 重载插件失败')
  assert.equal(warnings[0][1], boom)
})

test('concurrent plugin updates and config writes are mutually exclusive (409 update-in-progress)', async () => {
  const profileDir = await makeProfile()
  const { ctx } = makeHmrCtx()

  // Second update while first is in flight -> 409
  let releaseUpdate
  const gate = new Promise((resolve) => { releaseUpdate = resolve })
  const state = { inFlight: false }
  const first = updatePluginFromUi(ctx, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => {
      await gate
      return { ok: true, before: '0.13.2', after: '0.13.2' }
    },
  })
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state,
      profileDir,
      pnpm: RUNTIME_PNPM,
      runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
    }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  releaseUpdate()
  await first
  assert.equal(state.inFlight, false)

  // saveConfig / provisionFromUi / cleanupFromUi reject while defaultUpdateState is in flight
  let releaseDefaultUpdate
  const defaultGate = new Promise((resolve) => { releaseDefaultUpdate = resolve })
  const inFlightDefault = updatePluginFromUi(ctx, {
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => {
      await defaultGate
      return { ok: true, before: '0.13.2', after: '0.13.2' }
    },
  })
  await assert.rejects(
    () => saveConfig(ctx, {}, { config: { enabled: false } }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  await assert.rejects(
    () => provisionFromUi(ctx, {}, { config: { enabled: true }, apiToken: 'tok' }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  await assert.rejects(
    () => cleanupFromUi(ctx, {}, { deleteCloudflareResources: false }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  releaseDefaultUpdate()
  await inFlightDefault
})

test('profileDirFromModuleFile and resolveProfileDir locate the DSH profile root', async () => {
  const profileDir = await makeProfile()
  const modFile = join(profileDir, 'node_modules', '.pnpm', 'easydsh@0.13.2', 'node_modules', 'easydsh', 'dist', 'admin.js')
  assert.equal(profileDirFromModuleFile(modFile), profileDir)
  assert.equal(profileDirFromModuleFile('/tmp/standalone/src/admin.js'), null)

  const resolved = resolveProfileDir({
    moduleUrl: pathToFileURL(modFile).href,
    env: {},
    home: '/nonexistent-home',
  })
  assert.equal(resolved, profileDir)

  const fakeDshHome = join(UPDATE_FIXTURE_ROOT, 'dsh-home')
  const desktopProfile = join(fakeDshHome, 'profiles', 'desktop')
  await mkdir(join(desktopProfile, 'node_modules'), { recursive: true })
  await writeFile(join(desktopProfile, 'package.json'), JSON.stringify({ dsh: { profile: {} } }))
  const fromEnv = resolveProfileDir({
    moduleUrl: pathToFileURL('/tmp/standalone/src/admin.js').href,
    env: { DSH_HOME: fakeDshHome },
    home: '/nonexistent-home',
  })
  assert.equal(fromEnv, desktopProfile)
})

test('POST /easydsh/api/update works end-to-end with default runPnpmUpdateAsync and fake spawn (F1 + F3 env sanitization)', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx, hmr } = makeHmrCtx()
  const res = emitterResponse()
  const state = { inFlight: false, reloadStatus: null }
  const spawned = []

  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, res, { principal: { kind: 'owner' } }, {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    execPath: '/fake/node',
    env: {
      PATH: '/usr/bin',
      TUNNEL_TOKEN: 'secret-tunnel',
      CLOUDFLARE_API_TOKEN: 'secret-cf',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp-secret',
      MY_APP_SECRET: 'shh',
      DB_PASSWORD: 'pw',
    },
    reloadDelayMs: 5000,
    spawn: (cmd, args, opts) => {
      spawned.push({ cmd, args, opts })
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      setTimeout(async () => {
        await writeFile(join(profileDir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.13.3' }))
        child.emit('close', 0)
      }, 5)
      return child
    },
  })

  assert.equal(res.status, 202)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    name: 'easydsh',
    status: 'reloading',
    before: '0.13.2',
    after: '0.13.3',
    bootId: BOOT_ID,
  })
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].cmd, '/fake/node')
  assert.deepEqual(spawned[0].args, [RUNTIME_PNPM, 'update', 'easydsh'])
  assert.equal(spawned[0].opts.cwd, profileDir)
  assert.equal(spawned[0].opts.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(spawned[0].opts.env.PATH, '/fake:/usr/bin')
  assert.equal(spawned[0].opts.detached, process.platform !== 'win32')
  for (const secretKey of ['TUNNEL_TOKEN', 'CLOUDFLARE_API_TOKEN', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'MY_APP_SECRET', 'DB_PASSWORD']) {
    assert.equal(secretKey in spawned[0].opts.env, false, `${secretKey} must be stripped`)
  }
  res.emit('finish')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.deepEqual(hmr.calls, ['runExclusive:start', 'reconcileProfile', 'runExclusive:end'])
  assert.equal(state.inFlight, false)
})

test('runPnpmUpdateAsync failure preserves stderr detail in 502 and timeout holds inFlight until child closes (F1 + F3)', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx } = makeHmrCtx()

  // Non-zero exit preserves stderr detail
  const failRes = apiResponse()
  const failState = { inFlight: false, reloadStatus: null }
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, failRes, { principal: { kind: 'owner' } }, {
    state: failState,
    profileDir,
    pnpm: RUNTIME_PNPM,
    spawn: () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      setTimeout(() => {
        child.stderr.emit('data', 'ERR_PNPM_FETCH_404 registry unreachable')
        child.emit('close', 1)
      }, 5)
      return child
    },
  })
  assert.equal(failRes.status, 502)
  assert.match(JSON.parse(failRes.body).error, /ERR_PNPM_FETCH_404 registry unreachable/)
  assert.equal(failState.inFlight, false)

  // Timeout sends process-group SIGTERM, escalates past killGraceMs to SIGKILL, and still waits for close before releasing inFlight
  const timeoutState = { inFlight: false, reloadStatus: null }
  const groupSignals = []
  let childRef
  const timeoutPromise = updatePluginFromUi(ctx, {
    state: timeoutState,
    profileDir,
    pnpm: RUNTIME_PNPM,
    timeoutMs: 15,
    killGraceMs: 20,
    killSettleMs: 500,
    platform: 'darwin',
    kill: (pid, sig) => {
      if (sig === 0) { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }) }
      groupSignals.push([pid, sig])
    },
    spawn: () => {
      const child = new EventEmitter()
      child.pid = 42424
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = (sig) => { groupSignals.push(['child', sig]) }
      childRef = child
      return child
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 55))
  assert.deepEqual(groupSignals, [[-42424, 'SIGTERM'], [-42424, 'SIGKILL']])
  assert.equal(timeoutState.inFlight, true, 'inFlight must remain true even after SIGKILL until child closes')
  childRef.emit('close', null)
  await assert.rejects(
    () => timeoutPromise,
    (err) => err?.statusCode === 504 && err?.code === 'update-timeout' && /更新超时/.test(err.message),
  )
  assert.equal(timeoutState.inFlight, false)
})

test('defaultUpdateState lives on globalThis Symbol and exposes both restart-required and failed on GET /config (F1)', async () => {
  assert.equal(defaultUpdateState, globalThis[Symbol.for('easydsh.updateState')])
  const profileDir = await makeProfile({ version: '0.13.2' })

  // Case 1: restart-required via production GET /config (no state override)
  const { ctx: restartCtx, warnings: restartWarnings } = makeHmrCtx({
    hmr: {
      runExclusive: async (fn) => fn(),
      reconcileProfile: async () => ({ warnings: [], pending: [], restartReason: 'package-moved' }),
    },
  })
  const outcome1 = await updatePluginFromUi(restartCtx, {
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.3' }),
  })
  assert.equal(outcome1.statusCode, 202)
  assert.equal(defaultUpdateState.reloadStatus?.phase, 'reloading')
  outcome1.reload()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(defaultUpdateState.inFlight, false)
  assert.equal(restartWarnings.length, 1)

  const configRes1 = apiResponse()
  await handleApi(restartCtx, { method: 'GET', url: '/easydsh/api/config', headers: {} }, configRes1, { principal: { kind: 'owner' } })
  assert.equal(configRes1.status, 200)
  assert.deepEqual(JSON.parse(configRes1.body).reloadStatus, { phase: 'restart-required', reason: 'package-moved', sourceBootId: BOOT_ID })

  // Case 2: failed HMR reload via production GET /config
  const { ctx: failCtx, warnings: failWarnings } = makeHmrCtx({
    hmr: {
      runExclusive: async (fn) => fn(),
      reconcileProfile: async () => { throw new Error('hmr exploded') },
    },
  })
  const outcome2 = await updatePluginFromUi(failCtx, {
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.3' }),
  })
  outcome2.reload()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(defaultUpdateState.inFlight, false)
  assert.equal(failWarnings.length, 1)

  const configRes2 = apiResponse()
  await handleApi(failCtx, { method: 'GET', url: '/easydsh/api/config', headers: {} }, configRes2, { principal: { kind: 'owner' } })
  assert.equal(configRes2.status, 200)
  assert.deepEqual(JSON.parse(configRes2.body).reloadStatus, { phase: 'failed', detail: 'hmr exploded', sourceBootId: BOOT_ID })
  defaultUpdateState.reloadStatus = null
})

test('a successful HMR reload publishes an explicit reloaded terminal state on GET /easydsh/api/config (R1)', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx, hmr } = makeHmrCtx()
  const res = emitterResponse()

  // POST /easydsh/api/update without any state injection: the handler must use
  // the shared defaultUpdateState, exactly like the running plugin does.
  await handleApi(ctx, { method: 'POST', url: '/easydsh/api/update', headers: {} }, res, { principal: { kind: 'owner' } }, {
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.3' }),
  })
  assert.equal(res.status, 202)
  assert.equal(defaultUpdateState.reloadStatus?.phase, 'reloading')

  res.emit('finish')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.deepEqual(hmr.calls, ['runExclusive:start', 'reconcileProfile', 'runExclusive:end'])
  assert.equal(defaultUpdateState.inFlight, false)

  // GET through the production registration: apply() hands the request to
  // handleApi(ctx, req, res, peer), so the client sees whatever reloadStatus the
  // reload left behind. reconcileProfile() resolved with neither restartReason
  // nor pending, so the terminal state must be an explicit success, not null.
  let handler = null
  apply({
    ...ctx,
    effect(callback) { callback() },
    webServer: {
      getOrigin: () => 'http://127.0.0.1:3080',
      register(route) { handler = route.handler; return () => {} },
    },
  })
  assert.equal(typeof handler, 'function')
  const configRes = apiResponse()
  await handler({ method: 'GET', url: '/easydsh/api/config', headers: {} }, configRes, { principal: { kind: 'owner' } })
  assert.equal(configRes.status, 200)
  const payload = JSON.parse(configRes.body)
  assert.equal(payload.bootId, BOOT_ID)
  assert.deepEqual(payload.reloadStatus, { phase: 'reloaded', sourceBootId: BOOT_ID })
  defaultUpdateState.reloadStatus = null
})

test('updatePluginFromUi respects DSH package.json.lock and .plugin-manager/run.json (F3)', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx } = makeHmrCtx()
  const lockPath = join(profileDir, 'package.json.lock')

  // Live holder in package.json.lock -> 409 update-in-progress
  await writeFile(lockPath, '99999\n')
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state: { inFlight: false, reloadStatus: null },
      profileDir,
      pnpm: RUNTIME_PNPM,
      isAlive: (pid) => pid === 99999,
      runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
    }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )

  // Stale lock (dead PID) is taken over and cleaned up
  const taken = await updatePluginFromUi(ctx, {
    state: { inFlight: false, reloadStatus: null },
    profileDir,
    pnpm: RUNTIME_PNPM,
    isAlive: () => false,
    runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
  })
  assert.equal(taken.statusCode, 200)

  // Active .plugin-manager/run.json with grouped:true probes -pid on POSIX -> 409 update-in-progress
  await mkdir(join(profileDir, '.plugin-manager'), { recursive: true })
  const runFile = join(profileDir, '.plugin-manager', 'run.json')
  await writeFile(runFile, JSON.stringify({ pid: 88888, grouped: true }) + '\n')
  const probedPids = []
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state: { inFlight: false, reloadStatus: null },
      profileDir,
      pnpm: RUNTIME_PNPM,
      isAlive: (pid) => { probedPids.push(pid); return pid === -88888 },
      runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
    }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  if (process.platform !== 'win32') assert.deepEqual(probedPids, [-88888])

  // Malformed .plugin-manager/run.json fails closed -> 409 update-in-progress
  await writeFile(runFile, JSON.stringify({ pid: 88888 }))
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state: { inFlight: false, reloadStatus: null },
      profileDir,
      pnpm: RUNTIME_PNPM,
      isAlive: () => false,
      runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
    }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  await rm(runFile, { force: true })
})

test('runPnpmUpdateAsync writes .plugin-manager/run.json on spawn, clears after ESRCH on close, and preserves on orphan timeout (F3)', async () => {
  const profileDir = await makeProfile({ version: '0.13.2' })
  const { ctx } = makeHmrCtx()
  const runFile = join(profileDir, '.plugin-manager', 'run.json')

  // 1. Normal run: run.json exists with { pid, grouped } while child runs, and is removed after close + ESRCH
  let observedRecord = null
  const okOutcome = await updatePluginFromUi(ctx, {
    state: { inFlight: false, reloadStatus: null },
    profileDir,
    pnpm: RUNTIME_PNPM,
    platform: 'darwin',
    kill: (_pid, sig) => {
      if (sig === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    },
    spawn: () => {
      const child = new EventEmitter()
      child.pid = 51515
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = () => {}
      setTimeout(() => {
        observedRecord = JSON.parse(readFileSync(runFile, 'utf8'))
        child.emit('close', 0)
      }, 10)
      return child
    },
  })
  assert.equal(okOutcome.statusCode, 200)
  assert.deepEqual(observedRecord, { pid: 51515, grouped: true })
  assert.equal(existsSync(runFile), false, 'run.json must be removed after close + ESRCH')

  // 2. Orphan timeout: killSettleMs expires without close -> run.json is PRESERVED and blocks subsequent writer even after stale lock takeover
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state: { inFlight: false, reloadStatus: null },
      profileDir,
      pnpm: RUNTIME_PNPM,
      timeoutMs: 10,
      killGraceMs: 10,
      killSettleMs: 15,
      platform: 'darwin',
      kill: () => {},
      spawn: () => {
        const child = new EventEmitter()
        child.pid = 61616
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => {}
        return child
      },
    }),
    (err) => err?.statusCode === 504 && err?.code === 'update-timeout',
  )
  assert.equal(existsSync(runFile), true, 'run.json must stay on disk when child never closed')
  assert.deepEqual(JSON.parse(readFileSync(runFile, 'utf8')), { pid: 61616, grouped: true })

  // Simulate dead Host leaving stale package.json.lock while orphan pnpm group 61616 is still alive
  await writeFile(join(profileDir, 'package.json.lock'), '77777\n')
  await assert.rejects(
    () => updatePluginFromUi(ctx, {
      state: { inFlight: false, reloadStatus: null },
      profileDir,
      pnpm: RUNTIME_PNPM,
      isAlive: (pid) => pid === -61616,
      runUpdate: async () => ({ ok: true, before: '0.13.2', after: '0.13.2' }),
    }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
})

test('a second plugin update is refused while the busy probe of the first is still pending', async () => {
  const profileDir = await makeProfile({
    dependencies: { easydev: 'github:chenpey/easydev' },
    installed: { easydev: '0.4.0' },
  })
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  const { ctx, hmr } = makeHmrCtx({
    agents: {
      async list() {
        await gate
        return []
      },
    },
  })
  const state = { inFlight: false, reloadStatus: null }
  const runCalls = []
  const options = {
    state,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async (opts) => {
      runCalls.push(opts)
      return { ok: true, before: '0.4.0', after: '0.5.0' }
    },
  }

  const first = updatePluginFromUi(ctx, { ...options, name: 'easydev' })
  // The single-flight lock is taken before the first await, so a concurrent
  // request is refused even while the busy probe is unresolved.
  await assert.rejects(
    () => updatePluginFromUi(ctx, { ...options, name: 'easydev' }),
    (err) => err?.statusCode === 409 && err?.code === 'update-in-progress',
  )
  assert.equal(state.inFlight, true)
  releaseGate()
  const outcome = await first
  assert.equal(outcome.statusCode, 202)
  assert.equal(outcome.payload.name, 'easydev')
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].packageName, 'easydev')
  outcome.reload()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(state.inFlight, false)
  assert.equal(hmr.calls.length, 3)
})

test('a non-easydsh package keeps its own terminal reload state and never writes reloadStatus', async () => {
  const profileDir = await makeProfile({
    dependencies: { easydev: 'github:chenpey/easydev' },
    installed: { easydev: '0.4.0' },
  })
  const staleReloadStatus = { phase: 'failed', detail: 'old self-update failure', sourceBootId: 'boot-old' }

  const restartCtx = makeHmrCtx({
    hmr: {
      calls: [],
      async runExclusive(fn) { return fn() },
      async reconcileProfile() { return { restartReason: 'package-moved' } },
    },
  })
  const restartState = { inFlight: false, reloadStatus: staleReloadStatus }
  const restartOutcome = await updatePluginFromUi(restartCtx.ctx, {
    name: 'easydev',
    state: restartState,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.4.0', after: '0.5.0' }),
  })
  restartOutcome.reload()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(restartState.pluginUpdates.easydev, {
    phase: 'restart-required',
    reason: 'package-moved',
    sourceBootId: BOOT_ID,
  })
  // The bundle's own mirror is untouched: another plugin's state never leaks.
  assert.deepEqual(restartState.reloadStatus, staleReloadStatus)

  const failCtx = makeHmrCtx({
    hmr: {
      calls: [],
      async runExclusive(fn) { return fn() },
      async reconcileProfile() { throw new Error('reconcile exploded') },
    },
  })
  const failState = { inFlight: false, reloadStatus: staleReloadStatus }
  const failOutcome = await updatePluginFromUi(failCtx.ctx, {
    name: 'easydev',
    state: failState,
    profileDir,
    pnpm: RUNTIME_PNPM,
    runUpdate: async () => ({ ok: true, before: '0.4.0', after: '0.5.0' }),
  })
  failOutcome.reload()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(failState.pluginUpdates.easydev, {
    phase: 'failed',
    detail: 'reconcile exploded',
    sourceBootId: BOOT_ID,
  })
  assert.deepEqual(failState.reloadStatus, staleReloadStatus)
})
