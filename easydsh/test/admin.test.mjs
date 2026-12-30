import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BOOT_ID,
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
} from '../src/admin.js'
import {
  defaultRestartState,
  listOwnedPackages,
  profileDirFromModuleFile,
  readRestartSummary,
  resolveHelperScript,
  resolveProfileDir,
  sanitizeRestartStatus,
  sanitizeRestartSummary,
} from '../src/restart-control.js'
import {
  buildRestartStatus,
  buildRestartSummary,
  readRestartBusyMarker,
  RESTART_BUSY_FILENAME,
  RESTART_LAST_FILENAME,
  writeRestartStatus,
  writeRestartSummary,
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

// --- plugin update & restart API ---------------------------------------------

const RESTART_FIXTURE_ROOT = await mkdtemp(join(tmpdir(), 'easydsh-restart-api-'))
after(() => rm(RESTART_FIXTURE_ROOT, { recursive: true, force: true }))

const RUNTIME_NODE = join(RESTART_FIXTURE_ROOT, 'App', 'Contents', 'Resources', 'runtime', 'bin', 'node')
const DESKTOP_APP = join(RESTART_FIXTURE_ROOT, 'App', 'Contents', 'MacOS', 'DeepSeek Harness')
const RUNTIME_PNPM = join(RESTART_FIXTURE_ROOT, 'App', 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
await mkdir(dirname(RUNTIME_PNPM), { recursive: true })
await writeFile(RUNTIME_PNPM, '// bundled pnpm entry fixture\n')

let restartProfileSeq = 0
async function makeProfile({ helper = true, dependencies, version = '0.11.13' } = {}) {
  restartProfileSeq += 1
  const dir = join(RESTART_FIXTURE_ROOT, `profile-${restartProfileSeq}`)
  await mkdir(join(dir, 'node_modules', 'easydsh', 'scripts'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dsh: { profile: { bundles: ['easydsh'] } },
    dependencies: dependencies ?? { easydsh: 'github:chenpey/easysuite#main&path:/easydsh' },
  }))
  if (helper) {
    await writeFile(join(dir, 'node_modules', 'easydsh', 'scripts', 'easydsh-restart.mjs'), '#!/usr/bin/env node\n')
  }
  if (version !== null) {
    await writeFile(join(dir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version }))
  }
  return dir
}

function fakeSpawn() {
  const calls = []
  const children = []
  const spawn = (file, args, options) => {
    calls.push({ file, args, options })
    const child = {
      unrefed: false,
      exitHandler: null,
      errorHandler: null,
      unref() { this.unrefed = true },
      once(event, handler) {
        if (event === 'exit') this.exitHandler = handler
        return this
      },
      on(event, handler) {
        if (event === 'error') this.errorHandler = handler
        return this
      },
    }
    children.push(child)
    return child
  }
  return { spawn, calls, children }
}

function restartRequest({ body, mode, method = 'POST', headers = { 'content-type': 'application/json' }, rawBody } = {}) {
  const payload = body !== undefined ? body : mode === undefined ? undefined : { mode }
  const text = rawBody !== undefined ? rawBody : payload === undefined ? undefined : JSON.stringify(payload)
  const chunks = text === undefined ? [] : [Buffer.from(text)]
  return {
    url: '/easydsh/api/restart',
    method,
    headers,
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
}

function maintenanceRequest({ method = 'GET', headers = { host: '127.0.0.1:3080' } } = {}) {
  return { url: '/easydsh/api/maintenance', method, headers }
}

function configGetRequest(headers = { host: '127.0.0.1:3080' }) {
  return { url: '/easydsh/api/config', method: 'GET', headers }
}

function freshRestartState() {
  return { inFlight: false, lockExpiresAt: 0, cooldownUntil: 0, token: 0 }
}

function restartProbeContext({
  agents = [],
  jobs = () => [],
  waterfall = async () => [],
  hasAgents = true,
  hasJobs = true,
  hasWaterfall = true,
} = {}) {
  const warnings = []
  const ctx = {
    get(name) {
      if (name === 'agents') return hasAgents ? { list: () => (typeof agents === 'function' ? agents() : agents) } : undefined
      if (name === 'jobs') return hasJobs ? { list: (scope) => (typeof jobs === 'function' ? jobs(scope) : jobs) } : undefined
      return undefined
    },
    ...(hasWaterfall ? { waterfall: (...args) => waterfall(...args) } : {}),
    logger: { warn(...args) { warnings.push(args) } },
  }
  return { ctx, warnings }
}

function configStateContext() {
  const config = {
    enabled: false,
    publicHostname: 'dsh.example.com',
    teamDomain: '',
    audience: '',
    allowedIdentities: [],
    clockSkewSeconds: 30,
  }
  const mainEntry = {
    options: { id: 'easydsh', name: 'easydsh', config: { ...config } },
    fiber: { state: 2, config: { ...config }, effectiveConfig: { ...config } },
  }
  return {
    configEditor: { entries: () => [mainEntry] },
    credentials: { async describe() { return { configured: false } } },
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
  }
}

const LOCAL_HEADERS = { 'content-type': 'application/json', host: '127.0.0.1:3080' }
const REMOTE_HEADERS = {
  'content-type': 'application/json',
  host: 'dsh.example.com',
  'cf-ray': 'abc123',
  'cf-access-jwt-assertion': 'jwt-token',
}

test('POST /restart accepts local and remote Cloudflare owners and starts the detached helper', async () => {
  for (const mode of ['restart', 'update-and-restart']) {
    for (const headers of [LOCAL_HEADERS, REMOTE_HEADERS]) {
      const profileDir = await makeProfile()
      const { spawn, calls, children } = fakeSpawn()
      const state = freshRestartState()
      const res = apiResponse()
      const body = mode === 'restart' ? { mode } : { mode, name: 'easydsh' }
      const expectedPackages = mode === 'restart' ? [] : ['easydsh']
      await handleApi(restartProbeContext().ctx, restartRequest({ body, headers }), res, OWNER_PEER, {
        platform: 'darwin',
        state,
        now: () => 5000,
        profileDir,
        spawn,
        env: { PATH: '/usr/bin', CLOUDFLARE_API_TOKEN: '{{SECRET_9xq2m4aa}}', TUNNEL_TOKEN: '{{SECRET_z3k8v1bb}}' },
        execPath: RUNTIME_NODE,
      })
      assert.equal(res.status, 202, `${mode} ${JSON.stringify(headers)}`)
      const payload = JSON.parse(res.body)
      assert.deepEqual(payload, {
        ok: true,
        status: mode === 'update-and-restart' ? 'updating' : 'restarting',
        mode,
        packages: expectedPackages,
        bootId: BOOT_ID,
        logFile: 'easydsh-restart.log',
      })
      assert.equal(calls.length, 1)
      const call = calls[0]
      assert.equal(call.file, RUNTIME_NODE)
      assert.deepEqual(call.args, [join(profileDir, 'node_modules', 'easydsh', 'scripts', 'easydsh-restart.mjs')])
      assert.equal(call.options.cwd, profileDir)
      assert.equal(call.options.detached, true)
      assert.equal(call.options.stdio[0], 'ignore')
      assert.equal(typeof call.options.stdio[1], 'number')
      assert.equal(call.options.stdio[2], call.options.stdio[1])
      assert.equal(call.options.env.ELECTRON_RUN_AS_NODE, '1')
      assert.equal(call.options.env.EASYDSH_RESTART_MODE, mode)
      assert.equal(call.options.env.EASYDSH_RESTART_PACKAGES, expectedPackages.join(','))
      assert.equal(call.options.env.EASYDSH_RESTART_BOOT_ID, BOOT_ID)
      assert.equal(call.options.env.EASYDSH_RESTART_PID, String(process.ppid))
      assert.equal(call.options.env.PATH, '/usr/bin')
      assert.equal(Object.keys(call.options.env).some((key) => /^(?:TUNNEL_|CLOUDFLARE_)/i.test(key)), false)
      assert.equal(children[0].unrefed, true)
      assert.equal(typeof children[0].exitHandler, 'function')
      assert.equal(state.inFlight, true)
      assert.equal(state.cooldownUntil, 5000 + 15_000)
      const statusPath = join(profileDir, 'easydsh-restart-status.json')
      assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), {
        bootId: BOOT_ID,
        phase: mode === 'update-and-restart' ? 'updating' : 'restarting',
        startedAt: 5000,
      })
      assert.equal((await stat(statusPath)).mode & 0o777, 0o600)
      const logPath = join(profileDir, 'easydsh-restart.log')
      const logText = await readFile(logPath, 'utf8')
      assert.match(logText, new RegExp(`mode=${mode}`))
      assert.match(logText, new RegExp(`bootId=${BOOT_ID}`))
      assert.equal(logText.includes(profileDir), false, 'the log never records absolute paths')
      assert.equal((await stat(logPath)).mode & 0o777, 0o600)
      assert.equal(res.body.includes(profileDir), false)
    }
  }
})

test('POST /restart accepts macOS, Windows and Linux and passes this app PID to the helper', async () => {
  const baseEnv = { PATH: '/usr/bin', EASYDSH_RESTART_PID: 'inherited-should-be-replaced', DSH_DESKTOP_NODE_EXECUTABLE: DESKTOP_APP }
  for (const scenario of [
    { label: 'darwin default pid', platform: 'darwin', appPid: undefined, expected: String(process.ppid) },
    { label: 'win32 injected number pid', platform: 'win32', appPid: 4321, expected: '4321' },
    { label: 'linux injected string pid', platform: 'linux', appPid: '8765', expected: '8765' },
  ]) {
    const profileDir = await makeProfile()
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform: scenario.platform,
      state,
      now: () => 5000,
      profileDir,
      spawn,
      env: baseEnv,
      execPath: RUNTIME_NODE,
      ...(scenario.appPid === undefined ? {} : { appPid: scenario.appPid }),
    })
    assert.equal(res.status, 202, scenario.label)
    assert.equal(JSON.parse(res.body).status, 'restarting', scenario.label)
    assert.equal(calls.length, 1, scenario.label)
    assert.equal(calls[0].options.detached, true, scenario.label)
    assert.equal(calls[0].options.env.EASYDSH_RESTART_PID, scenario.expected, scenario.label)
    assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1', scenario.label)
  }
})

test('POST /restart injects EASYDSH_RESTART_APP only for a desktop app executable', async () => {
  const scenarios = [
    { label: 'desktop override', env: { PATH: '/usr/bin', DSH_DESKTOP_NODE_EXECUTABLE: DESKTOP_APP }, execPath: RUNTIME_NODE, spawnFile: DESKTOP_APP, app: DESKTOP_APP, status: 202 },
    { label: 'node override falls back to execPath', env: { PATH: '/usr/bin', DSH_DESKTOP_NODE_EXECUTABLE: RUNTIME_NODE }, execPath: DESKTOP_APP, spawnFile: RUNTIME_NODE, app: DESKTOP_APP, status: 202 },
    { label: 'desktop execPath', env: { PATH: '/usr/bin' }, execPath: DESKTOP_APP, spawnFile: DESKTOP_APP, app: DESKTOP_APP, status: 202 },
    { label: 'node runtime only', env: { PATH: '/usr/bin', DSH_DESKTOP_NODE_EXECUTABLE: RUNTIME_NODE }, execPath: RUNTIME_NODE, app: undefined, status: 500 },
    { label: 'no executable', env: { PATH: '/usr/bin' }, execPath: RUNTIME_NODE, app: undefined, status: 500 },
  ]
  for (const scenario of scenarios) {
    const profileDir = await makeProfile()
    const { spawn, calls } = fakeSpawn()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform: 'linux',
      state: freshRestartState(),
      now: () => 5000,
      profileDir,
      spawn,
      env: scenario.env,
      execPath: scenario.execPath,
    })
    assert.equal(res.status, scenario.status, scenario.label)
    if (scenario.status !== 202) {
      // Without a desktop executable the host refuses before quitting anything.
      assert.equal(JSON.parse(res.body).code, 'restart-spawn-failed', scenario.label)
      assert.equal(calls.length, 0, scenario.label)
      continue
    }
    assert.equal(calls.length, 1, scenario.label)
    assert.equal(calls[0].file, scenario.spawnFile, scenario.label)
    const helperEnv = calls[0].options.env
    if (scenario.app === undefined) {
      assert.equal(Object.hasOwn(helperEnv, 'EASYDSH_RESTART_APP'), false, scenario.label)
    } else {
      assert.equal(helperEnv.EASYDSH_RESTART_APP, scenario.app, scenario.label)
    }
  }
})

test('POST /restart writes the busy marker before spawn and refreshes it while the lock is held', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const profileDir = await makeProfile()
  const { spawn, children } = fakeSpawn()
  const state = freshRestartState()
  let clock = 5000
  let agents = []
  const { ctx, warnings } = restartProbeContext()
  ctx.get = (name) => {
    if (name === 'agents') return { list: () => agents }
    if (name === 'jobs') return { list: () => [] }
    return undefined
  }
  const res = apiResponse()
  await handleApi(ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
    platform: 'darwin',
    state,
    now: () => clock,
    profileDir,
    spawn,
    env: { PATH: '/usr/bin' },
    execPath: RUNTIME_NODE,
  })
  assert.equal(res.status, 202)
  const markerPath = join(profileDir, RESTART_BUSY_FILENAME)
  const initial = JSON.parse(await readFile(markerPath, 'utf8'))
  assert.deepEqual(initial, { bootId: BOOT_ID, state: 'idle', at: 5000 }, 'written before the helper is spawned')
  assert.equal((await stat(markerPath)).mode & 0o777, 0o600)
  assert.equal((await readFile(markerPath, 'utf8')).includes(profileDir), false, 'the marker carries no paths')

  // While the lock is held the marker follows the busy probe every 5 seconds.
  agents = [{ id: 's1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }]
  clock = 8000
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), { bootId: BOOT_ID, state: 'busy', at: 8000 })

  // A probe that cannot tell is recorded as unknown, never as idle.
  agents = [{ id: 's1', status: 'idle' }]
  clock = 13_000
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), { bootId: BOOT_ID, state: 'unknown', at: 13_000 })

  // The helper exiting clears the interval: the marker stops changing.
  agents = []
  clock = 18_000
  children[0].exitHandler(0, null)
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), { bootId: BOOT_ID, state: 'unknown', at: 13_000 })
  assert.equal(warnings.length, 0)
})

test('POST /restart clears the busy watch on a helper error and on a failed spawn', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  // Helper error after spawn: the interval is cleared, the marker stops moving.
  const errorProfile = await makeProfile()
  const { spawn, children } = fakeSpawn()
  let clock = 5000
  const errored = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), errored, OWNER_PEER, {
    platform: 'darwin',
    state: freshRestartState(),
    now: () => clock,
    profileDir: errorProfile,
    spawn,
    env: {},
    execPath: RUNTIME_NODE,
  })
  assert.equal(errored.status, 202)
  children[0].errorHandler(new Error('spawn ENOENT'))
  const markerPath = join(errorProfile, RESTART_BUSY_FILENAME)
  const before = JSON.parse(await readFile(markerPath, 'utf8'))
  clock = 9000
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), before)

  // Spawn throws synchronously: no timer survives the rejected request.
  const failedProfile = await makeProfile()
  const failedState = freshRestartState()
  const failed = apiResponse()
  let failedClock = 5000
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), failed, OWNER_PEER, {
    platform: 'darwin',
    state: failedState,
    now: () => failedClock,
    profileDir: failedProfile,
    spawn: () => { throw new Error('spawn EACCES') },
    env: {},
    execPath: RUNTIME_NODE,
  })
  assert.equal(failed.status, 500)
  assert.equal(failedState.inFlight, false)
  const failedMarker = JSON.parse(await readFile(join(failedProfile, RESTART_BUSY_FILENAME), 'utf8'))
  failedClock = 9000
  t.mock.timers.tick(5000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(await readFile(join(failedProfile, RESTART_BUSY_FILENAME), 'utf8')), failedMarker, 'no interval is left behind')
})

test('a busy marker that cannot be written only warns and never blocks the restart', async () => {
  const profileDir = await makeProfile()
  // A directory in place of the marker file makes the atomic rename fail.
  await mkdir(join(profileDir, RESTART_BUSY_FILENAME))
  await writeFile(join(profileDir, RESTART_BUSY_FILENAME, 'occupied'), 'x')
  const { spawn, calls, children } = fakeSpawn()
  const state = freshRestartState()
  const { ctx, warnings } = restartProbeContext()
  const res = apiResponse()
  await handleApi(ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
    platform: 'darwin',
    state,
    now: () => 5000,
    profileDir,
    spawn,
    env: {},
    execPath: RUNTIME_NODE,
  })
  assert.equal(res.status, 202)
  assert.equal(calls.length, 1)
  assert.equal(state.inFlight, true)
  assert.equal(warnings.some((args) => String(args[0]).includes('无法写入重启忙状态标记')), true)
  assert.equal(readRestartBusyMarker(profileDir), null, 'an unreadable marker makes the helper keep the current state')
  assert.equal(JSON.parse(await readFile(join(profileDir, 'easydsh-restart-status.json'), 'utf8')).phase, 'restarting')
  children[0].exitHandler()
  assert.equal(state.inFlight, false)
})

test('Windows and Linux refuse before touching a running DSH without a desktop executable', async () => {
  for (const platform of ['win32', 'linux']) {
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform,
      state,
      now: () => 1000,
      profileDir: await makeProfile(),
      spawn,
      env: { PATH: '/usr/bin' },
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 500, platform)
    assert.equal(JSON.parse(res.body).code, 'restart-spawn-failed', platform)
    assert.equal(calls.length, 0, `${platform} must not spawn the helper`)
    assert.equal(state.inFlight, false, platform)
    assert.equal(res.body.includes('node'), false, platform)
  }
})

test('POST /restart keeps 501 unsupported-platform for other platforms with positive wording', async () => {
  for (const platform of ['freebsd', 'sunos']) {
    const profileDir = await makeProfile()
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform,
      state,
      now: () => 5000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 501, platform)
    const payload = JSON.parse(res.body)
    assert.equal(payload.code, 'unsupported-platform', platform)
    assert.match(payload.error, /macOS、Windows 与 Linux/, platform)
    assert.doesNotMatch(payload.error, /不支持/, platform)
    assert.equal(calls.length, 0, platform)
    assert.equal(state.inFlight, false, platform)
    assert.deepEqual(await readdir(profileDir), ['node_modules', 'package.json'], platform)
  }
})

test('a helper that fails after the 202 reports failed and releases the lock', async () => {
  const profileDir = await makeProfile()
  const { spawn, children } = fakeSpawn()
  const state = freshRestartState()
  const res = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
    platform: 'darwin',
    state,
    now: () => 5000,
    profileDir,
    spawn,
    env: { PATH: '/usr/bin' },
    execPath: RUNTIME_NODE,
  })
  assert.equal(res.status, 202)
  const statusPath = join(profileDir, 'easydsh-restart-status.json')
  // A spawn `error` (ENOENT on the node binary) arrives asynchronously and must
  // fail closed so the client stops polling instead of waiting 45 s.
  children[0].errorHandler(new Error('spawn DeepSeek Harness ENOENT'))
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), {
    bootId: BOOT_ID,
    phase: 'failed',
    code: 'unknown',
    startedAt: 5000,
    finishedAt: 5000,
  })
  assert.equal(state.inFlight, false)
  assert.equal(state.lockExpiresAt, 0)
  assert.equal(state.cooldownUntil, 5000 + 15_000)
})

test('a non-zero helper exit never overwrites the helper\'s own failure code', async () => {
  const profileDir = await makeProfile()
  const { spawn, children } = fakeSpawn()
  const state = freshRestartState()
  const res = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
    platform: 'darwin',
    state,
    now: () => 5000,
    profileDir,
    spawn,
    env: { PATH: '/usr/bin' },
    execPath: RUNTIME_NODE,
  })
  assert.equal(res.status, 202)
  const statusPath = join(profileDir, 'easydsh-restart-status.json')
  const helperReport = { bootId: BOOT_ID, phase: 'failed', code: 'automation-denied', startedAt: 5000, finishedAt: 9000 }
  await writeFile(statusPath, JSON.stringify(helperReport))
  children[0].exitHandler(1, null)
  assert.deepEqual(JSON.parse(await readFile(statusPath, 'utf8')), helperReport)
  assert.equal(state.inFlight, false)
})

test('POST /restart validates owner, method, content type, mode and platform before any side effect', async () => {
  const profileDir = await makeProfile()
  const scenarios = [
    { label: 'share-viewer peer', peer: { principal: { kind: 'share-viewer' } }, request: restartRequest({ mode: 'restart' }), status: 403, code: 'owner-only' },
    { label: 'missing peer', peer: undefined, request: restartRequest({ mode: 'restart' }), status: 403, code: 'owner-only' },
    { label: 'GET method', request: restartRequest({ method: 'GET' }), status: 405, code: 'method-not-allowed', allow: 'POST' },
    { label: 'non-JSON content type', request: restartRequest({ mode: 'restart', headers: { 'content-type': 'text/plain' } }), status: 415, code: 'unsupported-media-type' },
    { label: 'empty body', request: restartRequest({}), status: 400, code: 'invalid-json' },
    { label: 'malformed JSON body', request: restartRequest({ rawBody: '{' }), status: 400, code: 'invalid-json' },
    { label: 'missing mode', request: restartRequest({ rawBody: '{}' }), status: 400, code: 'invalid-mode' },
    { label: 'unknown mode', request: restartRequest({ mode: 'reboot' }), status: 400, code: 'invalid-mode' },
    { label: 'non-string mode', request: restartRequest({ rawBody: JSON.stringify({ mode: 42 }) }), status: 400, code: 'invalid-mode' },
    { label: 'freebsd platform', request: restartRequest({ mode: 'restart' }), platform: 'freebsd', status: 501, code: 'unsupported-platform', error: /macOS、Windows 与 Linux/ },
    { label: 'sunos platform', request: restartRequest({ body: { mode: 'update-and-restart', all: true } }), platform: 'sunos', status: 501, code: 'unsupported-platform', error: /macOS、Windows 与 Linux/ },
  ]
  for (const scenario of scenarios) {
    const { spawn, calls } = fakeSpawn()
    const res = apiResponse()
    const peer = Object.hasOwn(scenario, 'peer') ? scenario.peer : OWNER_PEER
    await handleApi(restartProbeContext().ctx, scenario.request, res, peer, {
      platform: scenario.platform ?? 'darwin',
      state: freshRestartState(),
      now: () => 1000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, scenario.status, scenario.label)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, scenario.label)
    assert.equal(payload.code, scenario.code, scenario.label)
    if (scenario.error !== undefined) {
      assert.match(payload.error, scenario.error, scenario.label)
      assert.doesNotMatch(payload.error, /不支持/, scenario.label)
    }
    if (scenario.allow !== undefined) assert.equal(res.headers.allow, scenario.allow, scenario.label)
    assert.equal(calls.length, 0, `${scenario.label} must not spawn the helper`)
    assert.equal(res.body.includes(profileDir), false, scenario.label)
  }
  const files = await readdir(profileDir)
  assert.deepEqual(files.sort(), ['node_modules', 'package.json'], 'rejected requests write no log or status file')
})

test('POST /restart fails closed with 409 dsh-busy or busy-unknown when a Mac quit dialog could block', async () => {
  const busyCases = [
    { label: 'running agent', setup: { agents: [{ id: 's1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }] } },
    { label: 'queued nextTurn', setup: { agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: ['hello'], nextStep: [] } }] } },
    { label: 'queued nextStep', setup: { agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: ['tool'] } }] } },
    { label: 'global running job', setup: { jobs: (scope) => (scope === undefined ? [{ status: 'running' }] : []) } },
    {
      label: 'agent stopping job',
      setup: {
        agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
        jobs: (scope) => (scope === 's1' ? [{ status: 'stopping' }] : []),
      },
    },
    {
      label: 'schedule reminder',
      setup: {
        agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
        waterfall: async () => [{ kind: 'schedule' }],
      },
    },
  ]
  for (const scenario of busyCases) {
    const profileDir = await makeProfile()
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext(scenario.setup).ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform: 'darwin',
      state,
      now: () => 1000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 409, scenario.label)
    assert.equal(JSON.parse(res.body).code, 'dsh-busy', scenario.label)
    assert.equal(calls.length, 0, scenario.label)
    assert.equal(state.inFlight, false, scenario.label)
    assert.deepEqual(await readdir(profileDir), ['node_modules', 'package.json'], scenario.label)
  }
  const unknownCases = [
    { label: 'missing agents service', setup: { hasAgents: false } },
    { label: 'missing jobs service', setup: { hasJobs: false } },
    { label: 'missing waterfall', setup: { hasWaterfall: false } },
    { label: 'agents service throws', setup: { agents: () => { throw new Error('task services unavailable') } } },
    { label: 'malformed agent', setup: { agents: [{ id: 's1', status: 'idle' }] } },
    { label: 'jobs returns non-array', setup: { jobs: () => ({}) } },
    {
      label: 'waterfall returns non-array',
      setup: {
        agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
        waterfall: async () => ({}),
      },
    },
    {
      label: 'waterfall throws',
      setup: {
        agents: [{ id: 's1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }],
        waterfall: async () => { throw new Error('provider failed') },
      },
    },
  ]
  for (const scenario of unknownCases) {
    const profileDir = await makeProfile()
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    const { ctx } = restartProbeContext(scenario.setup)
    await handleApi(ctx, restartRequest({ mode: 'restart' }), res, OWNER_PEER, {
      platform: 'darwin',
      state,
      now: () => 1000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 409, scenario.label)
    assert.equal(JSON.parse(res.body).code, 'busy-unknown', scenario.label)
    assert.equal(calls.length, 0, scenario.label)
    assert.equal(state.inFlight, false, scenario.label)
    assert.equal(res.body.includes(profileDir), false, scenario.label)
  }
})

test('POST /restart is single-flight with a bounded TTL and cools down after the helper exits', async () => {
  const profileDir = await makeProfile()
  const state = freshRestartState()
  let clock = 10_000
  const { spawn, calls, children } = fakeSpawn()
  const options = {
    platform: 'darwin',
    state,
    now: () => clock,
    profileDir,
    spawn,
    env: {},
    execPath: RUNTIME_NODE,
  }
  const first = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), first, OWNER_PEER, options)
  assert.equal(first.status, 202)
  assert.equal(state.lockExpiresAt, 10_000 + 60_000)
  assert.equal(state.cooldownUntil, 10_000 + 15_000)
  const concurrent = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), concurrent, OWNER_PEER, options)
  assert.equal(concurrent.status, 409)
  assert.equal(JSON.parse(concurrent.body).code, 'restart-in-progress')
  assert.equal(calls.length, 1)
  // The helper exiting releases the lock but keeps a short cooldown.
  clock = 12_000
  children[0].exitHandler()
  assert.equal(state.inFlight, false)
  assert.equal(state.cooldownUntil, 12_000 + 15_000)
  const cooling = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), cooling, OWNER_PEER, options)
  assert.equal(cooling.status, 409)
  assert.equal(calls.length, 1)
  clock = 27_001
  const retried = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), retried, OWNER_PEER, options)
  assert.equal(retried.status, 202)
  assert.equal(calls.length, 2)
  // Update mode carries a 180s TTL so a lost helper cannot lock settings forever.
  const updateState = freshRestartState()
  const updateOptions = { ...options, state: updateState }
  clock = 100_000
  const update = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), update, OWNER_PEER, updateOptions)
  assert.equal(update.status, 202)
  assert.equal(updateState.lockExpiresAt, 100_000 + 180_000)
  clock = 200_000
  const during = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), during, OWNER_PEER, updateOptions)
  assert.equal(during.status, 409)
  clock = 280_001
  const expired = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), expired, OWNER_PEER, updateOptions)
  assert.equal(expired.status, 202)
})

test('settings writes and the restart/update operation are mutually exclusive', async () => {
  const snapshot = { ...defaultRestartState }
  try {
    const profileDir = await makeProfile()
    const { spawn, children } = fakeSpawn()
    const accepted = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), accepted, OWNER_PEER, {
      platform: 'darwin',
      state: defaultRestartState,
      now: Date.now,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(accepted.status, 202)
    const ctx = {}
    for (const [label, runWrite] of [
      ['saveConfig', () => saveConfig(ctx, { host: '127.0.0.1:3080' }, { config: {} })],
      ['provisionFromUi', () => provisionFromUi(ctx, { host: '127.0.0.1:3080' }, { config: {} })],
      ['cleanupFromUi', () => cleanupFromUi(ctx, { host: '127.0.0.1:3080' }, { deleteCloudflareResources: false })],
    ]) {
      await assert.rejects(runWrite(), (error) => {
        assert.equal(error.statusCode, 409, label)
        assert.equal(error.code, 'restart-in-progress', label)
        return true
      })
    }
    // The other direction: a settings write in flight rejects a new restart request.
    children[0].exitHandler()
    Object.assign(defaultRestartState, freshRestartState())
    const sharedCtx = restartProbeContext().ctx
    sharedCtx.configEditor = { entries: () => [] }
    const pending = saveConfig(sharedCtx, { host: '127.0.0.1:3080' }, { config: {} })
    const blocked = apiResponse()
    await handleApi(sharedCtx, restartRequest({ mode: 'restart' }), blocked, OWNER_PEER, {
      platform: 'darwin',
      state: defaultRestartState,
      now: () => 9000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(blocked.status, 409)
    assert.equal(JSON.parse(blocked.body).code, 'restart-in-progress')
    await assert.rejects(pending, /找不到 easydsh 配置行/)
    await new Promise((resolve) => setImmediate(resolve))
    const allowed = apiResponse()
    await handleApi(sharedCtx, restartRequest({ mode: 'restart' }), allowed, OWNER_PEER, {
      platform: 'darwin',
      state: defaultRestartState,
      now: () => 9000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(allowed.status, 202)
  } finally {
    Object.assign(defaultRestartState, snapshot)
  }
})

test('POST /restart reports 503 update-unavailable and 500 restart-spawn-failed without touching DSH', async () => {
  const base = { platform: 'darwin', env: {}, execPath: RUNTIME_NODE }
  const noProfile = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), noProfile, OWNER_PEER, {
    ...base,
    state: freshRestartState(),
    now: () => 1000,
    profileDir: null,
  })
  assert.equal(noProfile.status, 503)
  assert.equal(JSON.parse(noProfile.body).code, 'update-unavailable')

  const profileDir = await makeProfile()
  const noPnpm = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), noPnpm, OWNER_PEER, {
    ...base,
    state: freshRestartState(),
    now: () => 1000,
    profileDir,
    execPath: join(RESTART_FIXTURE_ROOT, 'no-runtime', 'bin', 'node'),
    exists: () => false,
  })
  assert.equal(noPnpm.status, 503)
  assert.equal(JSON.parse(noPnpm.body).code, 'update-unavailable')

  const noProfileRestart = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), noProfileRestart, OWNER_PEER, {
    ...base,
    state: freshRestartState(),
    now: () => 1000,
    profileDir: null,
  })
  assert.equal(noProfileRestart.status, 500)
  assert.equal(JSON.parse(noProfileRestart.body).code, 'restart-spawn-failed')

  const helperless = await makeProfile({ helper: false })
  const noHelper = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), noHelper, OWNER_PEER, {
    ...base,
    state: freshRestartState(),
    now: () => 1000,
    profileDir: helperless,
    moduleUrl: pathToFileURL(join(helperless, 'pkg', 'dist', 'admin.js')).href,
  })
  assert.equal(noHelper.status, 500)
  assert.equal(JSON.parse(noHelper.body).code, 'restart-spawn-failed')

  const throwProfile = await makeProfile()
  const failedState = freshRestartState()
  const spawnFailed = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), spawnFailed, OWNER_PEER, {
    ...base,
    state: failedState,
    now: () => 1000,
    profileDir: throwProfile,
    spawn: () => { throw new Error('spawn EACCES /Users/alice/secret') },
  })
  assert.equal(spawnFailed.status, 500)
  assert.equal(JSON.parse(spawnFailed.body).code, 'restart-spawn-failed')
  assert.equal(spawnFailed.body.includes('/Users/'), false)
  assert.equal(spawnFailed.body.includes(throwProfile), false)
  assert.equal(failedState.inFlight, false)
  assert.equal(JSON.parse(await readFile(join(throwProfile, 'easydsh-restart-status.json'), 'utf8')).code, 'unknown')
  // The failed spawn released the lock: a fresh request with a working spawn succeeds.
  const { spawn: okSpawn, calls: okCalls } = fakeSpawn()
  const allowed = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ mode: 'restart' }), allowed, OWNER_PEER, {
    ...base,
    state: failedState,
    now: () => 2000,
    profileDir: throwProfile,
    spawn: okSpawn,
  })
  assert.equal(allowed.status, 202)
  assert.equal(okCalls.length, 1)
})

test('listOwnedPackages scans profile github:chenpey dependencies, reads installed versions and sorts by name', () => {
  const root = '/profile'
  const manifestFile = join(root, 'package.json')
  const files = new Map([
    [manifestFile, JSON.stringify({
      dependencies: {
        zeta: 'github:chenpey/zeta#main',
        '@chenpey/scoped': 'github:chenpey/scoped#main&path:/pkg',
        easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
        'not-owned': '^1.0.0',
        'other-repo': 'github:other/easysuite#main',
        '--global': 'github:chenpey/evil#main',
        'bad name': 'github:chenpey/evil#main',
        unreadable: 'github:chenpey/unreadable#main',
        malformed: 'github:chenpey/malformed#main',
        noversion: 'github:chenpey/noversion#main',
      },
    })],
    [join(root, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.11.13' })],
    [join(root, 'node_modules', 'zeta', 'package.json'), JSON.stringify({ name: 'zeta', version: '1.2.3' })],
    [join(root, 'node_modules', '@chenpey', 'scoped', 'package.json'), JSON.stringify({ name: '@chenpey/scoped', version: '2.0.0' })],
    [join(root, 'node_modules', 'malformed', 'package.json'), '{'],
    [join(root, 'node_modules', 'noversion', 'package.json'), JSON.stringify({ name: 'noversion' })],
  ])
  const readFile = (file) => {
    if (file.startsWith(join(root, 'node_modules', 'unreadable'))) throw new Error('EACCES')
    if (!files.has(file)) throw new Error('ENOENT')
    return files.get(file)
  }
  const exists = (file) => files.has(file) || file.startsWith(join(root, 'node_modules', 'unreadable'))
  const expected = [
    { name: '@chenpey/scoped', version: '2.0.0', spec: 'github:chenpey/scoped#main&path:/pkg', updatable: true },
    { name: 'easydsh', version: '0.11.13', spec: 'github:chenpey/easysuite#main&path:/easydsh', updatable: true },
    { name: 'malformed', version: null, spec: 'github:chenpey/malformed#main', updatable: false },
    { name: 'noversion', version: null, spec: 'github:chenpey/noversion#main', updatable: false },
    { name: 'unreadable', version: null, spec: 'github:chenpey/unreadable#main', updatable: false },
    { name: 'zeta', version: '1.2.3', spec: 'github:chenpey/zeta#main', updatable: true },
  ]
  assert.deepEqual(listOwnedPackages(root, { exists, readFile }), expected)
  // A readFile-only injection (no exists predicate) behaves identically.
  assert.deepEqual(listOwnedPackages(root, { readFile }), expected)
  for (const profileDir of ['', null, undefined]) {
    assert.deepEqual(listOwnedPackages(profileDir, { exists, readFile }), [])
  }
  assert.deepEqual(listOwnedPackages('/missing-profile', { exists: () => false }), [])
  assert.deepEqual(listOwnedPackages('/broken', { readFile: () => { throw new Error('ENOENT') } }), [])
  const noDeps = (text) => (file) => (file.endsWith('package.json') ? text : (() => { throw new Error('ENOENT') })())
  assert.deepEqual(listOwnedPackages('/no-deps', { readFile: noDeps(JSON.stringify({ name: 'profile' })) }), [])
  assert.deepEqual(listOwnedPackages('/bad-deps', { readFile: noDeps(JSON.stringify({ dependencies: ['github:chenpey/x'] })) }), [])
  assert.deepEqual(listOwnedPackages('/empty-deps', { readFile: noDeps(JSON.stringify({ dependencies: {} })) }), [])
})

test('GET /maintenance reports platform, boot-scoped status and owned packages with injectable io', async () => {
  const virtualDir = '/virtual/dsh-profile'
  const files = new Map([
    [join(virtualDir, 'package.json'), JSON.stringify({
      dependencies: {
        easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
        'third-party': '^1.0.0',
      },
    })],
    [join(virtualDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: BOOT_ID, phase: 'updating', code: 'quit-timeout' })],
  ])
  const options = {
    profileDir: virtualDir,
    platform: 'darwin',
    exists: (file) => files.has(file),
    readFile: (file) => {
      if (!files.has(file)) throw new Error('ENOENT')
      return files.get(file)
    },
  }
  const res = apiResponse()
  await handleApi(undefined, maintenanceRequest(), res, OWNER_PEER, options)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    platformCanRestart: true,
    bootId: BOOT_ID,
    restart: { phase: 'updating', code: 'quit-timeout' },
    lastRestart: null,
    packages: [
      { name: 'easydsh', version: null, spec: 'github:chenpey/easysuite#main&path:/easydsh', updatable: false },
    ],
  })
  assert.equal(res.body.includes(virtualDir), false)

  for (const platform of ['win32', 'linux']) {
    const supported = apiResponse()
    await handleApi(undefined, maintenanceRequest(), supported, OWNER_PEER, { ...options, platform })
    assert.equal(JSON.parse(supported.body).platformCanRestart, true, platform)
  }
  const unsupported = apiResponse()
  await handleApi(undefined, maintenanceRequest(), unsupported, OWNER_PEER, { ...options, platform: 'freebsd' })
  assert.equal(JSON.parse(unsupported.body).platformCanRestart, false)

  // A status written by another boot is never shown; the boot-independent
  // last-restart summary still is, so the new process can explain a failure.
  const otherBoot = new Map(files)
  otherBoot.set(join(virtualDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: 'other-boot', phase: 'failed', code: 'update-failed' }))
  otherBoot.set(join(virtualDir, RESTART_LAST_FILENAME), JSON.stringify({
    phase: 'failed',
    code: 'quit-timeout',
    startedAt: 100,
    finishedAt: 200,
    bootId: 'other-boot',
    log: '/Users/alice/easydsh-restart.log',
  }))
  const readOtherBoot = (file) => {
    if (!otherBoot.has(file)) throw new Error('ENOENT')
    return otherBoot.get(file)
  }
  const stale = apiResponse()
  await handleApi(undefined, maintenanceRequest(), stale, OWNER_PEER, { ...options, readFile: readOtherBoot })
  const staleBody = JSON.parse(stale.body)
  assert.equal(staleBody.restart, null)
  assert.deepEqual(staleBody.lastRestart, { phase: 'failed', code: 'quit-timeout', startedAt: 100, finishedAt: 200 })
  assert.equal(stale.body.includes('/Users/alice'), false, 'the summary never leaks a path')
  assert.equal(stale.body.includes('other-boot'), false, 'the summary never leaks a boot id')

  // A damaged summary is ignored instead of breaking the panel.
  for (const corrupt of ['{', '[]', 'null', JSON.stringify({ phase: 'bogus', startedAt: 1, finishedAt: 2 })]) {
    const damaged = new Map(otherBoot)
    damaged.set(join(virtualDir, RESTART_LAST_FILENAME), corrupt)
    const res2 = apiResponse()
    await handleApi(undefined, maintenanceRequest(), res2, OWNER_PEER, {
      ...options,
      readFile: (file) => {
        if (!damaged.has(file)) throw new Error('ENOENT')
        return damaged.get(file)
      },
    })
    assert.equal(res2.status, 200, corrupt)
    assert.equal(JSON.parse(res2.body).lastRestart, null, corrupt)
  }

  // No profile directory: the panel still answers with an empty package list.
  const empty = apiResponse()
  await handleApi(undefined, maintenanceRequest(), empty, OWNER_PEER, {
    profileDir: null,
    platform: 'darwin',
    exists: () => false,
    readFile: () => { throw new Error('ENOENT') },
  })
  assert.deepEqual(JSON.parse(empty.body), {
    ok: true,
    platformCanRestart: true,
    bootId: BOOT_ID,
    restart: null,
    lastRestart: null,
    packages: [],
  })
})

test('GET /maintenance is owner-only, GET-only and lists installed owned packages from disk', async () => {
  const profileDir = await makeProfile({
    dependencies: {
      zeta: 'github:chenpey/zeta#main',
      easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
      missing: 'github:chenpey/missing#main',
      'third-party': '^1.0.0',
      'other-owner': 'github:someone/easysuite#main',
    },
  })
  await mkdir(join(profileDir, 'node_modules', 'zeta'), { recursive: true })
  await writeFile(join(profileDir, 'node_modules', 'zeta', 'package.json'), JSON.stringify({ name: 'zeta', version: '1.2.3' }))
  const options = { profileDir, platform: 'darwin' }
  const expectedPackages = [
    { name: 'easydsh', version: '0.11.13', spec: 'github:chenpey/easysuite#main&path:/easydsh', updatable: true },
    { name: 'missing', version: null, spec: 'github:chenpey/missing#main', updatable: false },
    { name: 'zeta', version: '1.2.3', spec: 'github:chenpey/zeta#main', updatable: true },
  ]
  // Read-only panel data: local and Cloudflare-remote owners both see the same payload.
  for (const headers of [{ host: '127.0.0.1:3080' }, REMOTE_HEADERS]) {
    const res = apiResponse()
    await handleApi(undefined, maintenanceRequest({ headers }), res, OWNER_PEER, options)
    assert.equal(res.status, 200, JSON.stringify(headers))
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      platformCanRestart: true,
      bootId: BOOT_ID,
      restart: null,
      lastRestart: null,
      packages: expectedPackages,
    })
    assert.equal(res.body.includes(profileDir), false)
  }
  assert.equal(writeRestartStatus(profileDir, buildRestartStatus({
    bootId: BOOT_ID,
    phase: 'failed',
    code: 'update-failed',
    startedAt: 10,
    finishedAt: 20,
  })), true)
  assert.equal(writeRestartSummary(profileDir, buildRestartSummary({
    phase: 'failed',
    code: 'update-failed',
    startedAt: 10,
    finishedAt: 20,
  })), true)
  const withStatus = apiResponse()
  await handleApi(undefined, maintenanceRequest(), withStatus, OWNER_PEER, options)
  assert.deepEqual(JSON.parse(withStatus.body).restart, { phase: 'failed', code: 'update-failed' })
  assert.deepEqual(JSON.parse(withStatus.body).lastRestart, { phase: 'failed', code: 'update-failed', startedAt: 10, finishedAt: 20 })
  await writeFile(join(profileDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: 'other-boot', phase: 'failed', code: 'update-failed' }))
  const otherBoot = apiResponse()
  await handleApi(undefined, maintenanceRequest(), otherBoot, OWNER_PEER, options)
  // Only the boot-scoped status is dropped; the summary is boot-independent.
  assert.equal(JSON.parse(otherBoot.body).restart, null)
  assert.deepEqual(JSON.parse(otherBoot.body).lastRestart, { phase: 'failed', code: 'update-failed', startedAt: 10, finishedAt: 20 })
  assert.equal(otherBoot.body.includes(profileDir), false, 'the panel never returns a path')

  const denied = apiResponse()
  await handleApi(undefined, maintenanceRequest(), denied, { principal: { kind: 'share-viewer' } }, options)
  assert.equal(denied.status, 403)
  assert.equal(JSON.parse(denied.body).code, 'owner-only')
  const missingPeer = apiResponse()
  await handleApi(undefined, maintenanceRequest(), missingPeer, undefined, options)
  assert.equal(missingPeer.status, 403)
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = apiResponse()
    await handleApi(undefined, maintenanceRequest({ method }), res, OWNER_PEER, options)
    assert.equal(res.status, 405, method)
    assert.equal(JSON.parse(res.body).code, 'method-not-allowed')
    assert.equal(res.headers.allow, 'GET')
    assert.equal(res.body.includes('packages'), false)
  }
})

test('POST /restart update-and-restart accepts one plugin name or all plugins', async () => {
  for (const scenario of [
    { label: 'single named package', body: { mode: 'update-and-restart', name: 'easydsh' }, packages: ['easydsh'] },
    { label: 'all packages', body: { mode: 'update-and-restart', all: true }, packages: ['alpha', 'easydsh'] },
  ]) {
    const profileDir = await makeProfile({
      dependencies: {
        easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
        alpha: 'github:chenpey/alpha#main',
        'third-party': '^1.0.0',
      },
    })
    await mkdir(join(profileDir, 'node_modules', 'alpha'), { recursive: true })
    await writeFile(join(profileDir, 'node_modules', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', version: '0.1.0' }))
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ body: scenario.body }), res, OWNER_PEER, {
      platform: 'darwin',
      state,
      now: () => 5000,
      profileDir,
      spawn,
      env: { PATH: '/usr/bin' },
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 202, scenario.label)
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      status: 'updating',
      mode: 'update-and-restart',
      packages: scenario.packages,
      bootId: BOOT_ID,
      logFile: 'easydsh-restart.log',
    }, scenario.label)
    assert.equal(calls.length, 1, scenario.label)
    assert.equal(calls[0].options.env.EASYDSH_RESTART_MODE, 'update-and-restart', scenario.label)
    assert.equal(calls[0].options.env.EASYDSH_RESTART_PACKAGES, scenario.packages.join(','), scenario.label)
    assert.equal(calls[0].options.env.EASYDSH_RESTART_BOOT_ID, BOOT_ID, scenario.label)
    assert.equal(state.inFlight, true, scenario.label)
    const status = JSON.parse(await readFile(join(profileDir, 'easydsh-restart-status.json'), 'utf8'))
    assert.deepEqual(status, { bootId: BOOT_ID, phase: 'updating', startedAt: 5000 }, scenario.label)
  }
})

test('update-and-restart only selects packages whose version is readable', async () => {
  const profileDir = await makeProfile({
    dependencies: {
      easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
      ghost: 'github:chenpey/ghost#main',
    },
  })
  const { spawn, calls } = fakeSpawn()
  const res = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), res, OWNER_PEER, {
    platform: 'darwin',
    state: freshRestartState(),
    now: () => 5000,
    profileDir,
    spawn,
    env: {},
    execPath: RUNTIME_NODE,
  })
  assert.equal(res.status, 202)
  assert.deepEqual(JSON.parse(res.body).packages, ['easydsh'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.env.EASYDSH_RESTART_PACKAGES, 'easydsh')

  // The half-installed package stays out of reach, even when asked for by name.
  const refused = apiResponse()
  await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', name: 'ghost' } }), refused, OWNER_PEER, {
    platform: 'darwin',
    state: freshRestartState(),
    now: () => 5000,
    profileDir,
    spawn,
    env: {},
    execPath: RUNTIME_NODE,
  })
  assert.equal(refused.status, 400)
  assert.equal(JSON.parse(refused.body).code, 'invalid-package')
  assert.equal(calls.length, 1)
})

test('POST /restart rejects invalid or unknown package selections without side effects', async () => {
  const profileDir = await makeProfile()
  const scenarios = [
    { label: 'missing name and all', body: { mode: 'update-and-restart' }, code: 'invalid-package' },
    { label: 'name and all together', body: { mode: 'update-and-restart', name: 'easydsh', all: true }, code: 'invalid-package' },
    { label: 'name with explicit all false', body: { mode: 'update-and-restart', name: 'easydsh', all: false }, code: 'invalid-package' },
    { label: 'all false', body: { mode: 'update-and-restart', all: false }, code: 'invalid-package' },
    { label: 'all string', body: { mode: 'update-and-restart', all: 'yes' }, code: 'invalid-package' },
    { label: 'empty name', body: { mode: 'update-and-restart', name: '' }, code: 'invalid-package' },
    { label: 'padded name', body: { mode: 'update-and-restart', name: ' easydsh ' }, code: 'invalid-package' },
    { label: 'non-string name', body: { mode: 'update-and-restart', name: 42 }, code: 'invalid-package' },
    { label: 'option-like name', body: { mode: 'update-and-restart', name: '--global' }, code: 'invalid-package' },
    { label: 'unknown name', body: { mode: 'update-and-restart', name: 'not-installed' }, code: 'invalid-package' },
  ]
  for (const scenario of scenarios) {
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ body: scenario.body }), res, OWNER_PEER, {
      platform: 'darwin',
      state,
      now: () => 1000,
      profileDir,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 400, scenario.label)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, false, scenario.label)
    assert.equal(payload.code, scenario.code, scenario.label)
    assert.equal(calls.length, 0, `${scenario.label} must not spawn the helper`)
    assert.equal(state.inFlight, false, scenario.label)
    assert.equal(res.body.includes(profileDir), false, scenario.label)
  }
  assert.deepEqual((await readdir(profileDir)).sort(), ['node_modules', 'package.json'], 'rejected requests write no log or status file')

  // all: true on a profile without any github:chenpey dependency is an empty list.
  for (const dependencies of [{}, { 'third-party': '^1.0.0' }, { 'other-owner': 'github:someone/easysuite#main' }]) {
    const emptyProfile = await makeProfile({ dependencies })
    const { spawn, calls } = fakeSpawn()
    const state = freshRestartState()
    const res = apiResponse()
    await handleApi(restartProbeContext().ctx, restartRequest({ body: { mode: 'update-and-restart', all: true } }), res, OWNER_PEER, {
      platform: 'darwin',
      state,
      now: () => 1000,
      profileDir: emptyProfile,
      spawn,
      env: {},
      execPath: RUNTIME_NODE,
    })
    assert.equal(res.status, 400, JSON.stringify(dependencies))
    assert.equal(JSON.parse(res.body).code, 'invalid-package', JSON.stringify(dependencies))
    assert.equal(calls.length, 0)
    assert.equal(state.inFlight, false)
  }
})

test('GET /config reports bootId, canRestart and only the current boot restart status', async () => {
  const profileDir = await makeProfile()
  const getConfig = async (options) => {
    const res = apiResponse()
    await handleApi(configStateContext(), configGetRequest(), res, OWNER_PEER, options)
    assert.equal(res.status, 200)
    return { res, payload: JSON.parse(res.body) }
  }
  const first = await getConfig({ profileDir, platform: 'darwin' })
  assert.equal(first.payload.bootId, BOOT_ID)
  assert.equal(first.payload.canRestart, true)
  assert.equal(first.payload.restart, null)
  const second = await getConfig({ profileDir, platform: 'darwin' })
  assert.equal(second.payload.bootId, first.payload.bootId, 'bootId is stable inside one Host boot')
  for (const platform of ['win32', 'linux']) {
    assert.equal((await getConfig({ profileDir, platform })).payload.canRestart, true, platform)
  }
  assert.equal((await getConfig({ profileDir, platform: 'freebsd' })).payload.canRestart, false)

  // A status written by the helper for this boot is exposed with whitelisted fields only.
  assert.equal(writeRestartStatus(profileDir, {
    bootId: BOOT_ID,
    phase: 'failed',
    code: 'quit-timeout',
    stderr: 'secret-token-output',
    logPath: '/Users/alice/secret/easydsh-restart.log',
  }), true)
  const failed = await getConfig({ profileDir, platform: 'darwin' })
  assert.deepEqual(failed.payload.restart, { phase: 'failed', code: 'quit-timeout' })
  assert.equal(failed.res.body.includes('/Users/'), false)
  assert.equal(failed.res.body.includes('secret-token-output'), false)

  // A status from another boot (before a real restart) is ignored.
  await writeFile(join(profileDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: 'other-boot', phase: 'failed', code: 'update-failed' }))
  assert.equal((await getConfig({ profileDir, platform: 'darwin' })).payload.restart, null)
  // Unknown phase is dropped; unknown code becomes null.
  await writeFile(join(profileDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: BOOT_ID, phase: 'exploded', code: 'quit-timeout' }))
  assert.equal((await getConfig({ profileDir, platform: 'darwin' })).payload.restart, null)
  await writeFile(join(profileDir, 'easydsh-restart-status.json'), JSON.stringify({ bootId: BOOT_ID, phase: 'updating', code: 'rm -rf /' }))
  assert.deepEqual((await getConfig({ profileDir, platform: 'darwin' })).payload.restart, { phase: 'updating', code: null })
  await writeRestartStatus(profileDir, buildRestartStatus({ bootId: BOOT_ID, phase: 'restarting', startedAt: 10 }))
  assert.deepEqual((await getConfig({ profileDir, platform: 'darwin' })).payload.restart, { phase: 'restarting', code: null })
})

test('profile resolution penetrates the pnpm store and the helper prefers the installed profile copy', async () => {
  const profileDir = await makeProfile({ helper: false })
  const pnpmModule = join(profileDir, 'node_modules', '.pnpm', 'easydsh@0.11.13', 'node_modules', 'easydsh', 'dist', 'admin.js')
  const pnpmPackage = join(profileDir, 'node_modules', '.pnpm', 'easydsh@0.11.13', 'node_modules', 'easydsh', 'package.json')
  const existing = [
    join(profileDir, 'package.json'),
    join(profileDir, 'node_modules'),
    pnpmPackage,
  ]
  const exists = (candidate) => existing.includes(candidate)
  const readPackage = (file) => (file === join(profileDir, 'package.json')
    ? { name: 'dsh-profile-desktop', dsh: { profile: { bundles: ['easydsh'] } } }
    : { name: 'easydsh', dsh: { bundle: {}, client: {} } })
  assert.equal(profileDirFromModuleFile(pnpmModule, { exists, readPackage }), profileDir)
  assert.equal(profileDirFromModuleFile(join(profileDir, 'node_modules', 'easydsh', 'dist', 'admin.js'), { exists, readPackage }), profileDir)
  assert.equal(profileDirFromModuleFile('/tmp/standalone/dist/admin.js', { exists: () => false, readPackage }), null)

  const dshHome = join(RESTART_FIXTURE_ROOT, 'dsh-home')
  const fallbackProfile = join(dshHome, 'profiles', 'desktop')
  await mkdir(fallbackProfile, { recursive: true })
  await writeFile(join(fallbackProfile, 'package.json'), '{}')
  assert.equal(resolveProfileDir({
    moduleUrl: pathToFileURL('/tmp/no-such/dist/admin.js').href,
    env: { DSH_HOME: dshHome },
    exists: (candidate) => candidate === join(fallbackProfile, 'package.json'),
    readPackage: () => ({}),
  }), fallbackProfile)
  assert.equal(resolveProfileDir({
    moduleUrl: pathToFileURL('/tmp/no-such/dist/admin.js').href,
    env: { DSH_HOME: join(RESTART_FIXTURE_ROOT, 'no-home') },
    exists: () => false,
    readPackage: () => ({}),
  }), null)

  const installedProfile = await makeProfile()
  assert.equal(resolveHelperScript(installedProfile, { moduleUrl: pathToFileURL('/tmp/no-such/dist/admin.js').href }),
    join(installedProfile, 'node_modules', 'easydsh', 'scripts', 'easydsh-restart.mjs'))
  const binProfile = join(RESTART_FIXTURE_ROOT, 'bin-profile')
  const binShim = join(binProfile, 'node_modules', '.bin', 'easydsh-restart')
  assert.equal(resolveHelperScript(binProfile, {
    moduleUrl: pathToFileURL('/tmp/no-such/dist/admin.js').href,
    exists: (candidate) => candidate === binShim,
  }), binShim)
  const repoScript = fileURLToPath(new URL('../scripts/easydsh-restart.mjs', import.meta.url))
  assert.equal(resolveHelperScript(join(RESTART_FIXTURE_ROOT, 'empty-profile'), { moduleUrl: import.meta.url }), repoScript)
  assert.equal(resolveHelperScript(join(RESTART_FIXTURE_ROOT, 'empty-profile'), {
    moduleUrl: pathToFileURL('/tmp/no-such/dist/admin.js').href,
    exists: (candidate) => candidate === repoScript,
  }), null)

  assert.deepEqual(sanitizeRestartStatus({ bootId: BOOT_ID, phase: 'failed', code: 'update-failed' }, BOOT_ID), { phase: 'failed', code: 'update-failed' })
  assert.equal(sanitizeRestartStatus({ bootId: 'other', phase: 'failed', code: 'update-failed' }, BOOT_ID), null)
  assert.equal(sanitizeRestartStatus({ bootId: BOOT_ID, phase: 'bogus' }, BOOT_ID), null)
  assert.equal(sanitizeRestartStatus(null, BOOT_ID), null)
  assert.equal(sanitizeRestartStatus({ bootId: BOOT_ID, phase: 'done' }, ''), null)
  assert.deepEqual(sanitizeRestartStatus({ bootId: BOOT_ID, phase: 'done' }, BOOT_ID), { phase: 'done', code: null })

  // The boot-independent summary keeps the same whitelist and nothing else.
  assert.deepEqual(sanitizeRestartSummary({
    phase: 'failed',
    code: 'open-failed',
    startedAt: 10,
    finishedAt: 20,
    bootId: BOOT_ID,
    log: '/Users/alice/easydsh-restart.log',
  }), { phase: 'failed', code: 'open-failed', startedAt: 10, finishedAt: 20 })
  // A successful restart carries no code at all.
  assert.deepEqual(sanitizeRestartSummary({ phase: 'done', startedAt: 10, finishedAt: 20 }), { phase: 'done', startedAt: 10, finishedAt: 20 })
  assert.equal(Object.hasOwn(sanitizeRestartSummary({ phase: 'done', startedAt: 10, finishedAt: 20 }), 'code'), false)
  // An unknown code is dropped, not passed through.
  assert.deepEqual(sanitizeRestartSummary({ phase: 'failed', code: 'rm -rf /', startedAt: 10, finishedAt: 20 }), {
    phase: 'failed',
    startedAt: 10,
    finishedAt: 20,
  })
  // An interrupted restart has no finish time: the phase alone still reports it.
  assert.deepEqual(sanitizeRestartSummary({ phase: 'failed', startedAt: 10 }), { phase: 'failed', startedAt: 10 })
  assert.deepEqual(sanitizeRestartSummary({ phase: 'updating', startedAt: 10 }), { phase: 'updating', startedAt: 10 })
  for (const raw of [
    null,
    'failed',
    [],
    { phase: 'bogus', startedAt: 10, finishedAt: 20 },
    { phase: 'failed', startedAt: '10', finishedAt: 20 },
    { phase: 'failed', finishedAt: 20 },
    { phase: 'failed', startedAt: Number.NaN, finishedAt: 20 },
  ]) {
    assert.equal(sanitizeRestartSummary(raw), null, JSON.stringify(raw))
  }

  // The reader is injectable: a missing, unreadable or damaged file is null.
  assert.equal(readRestartSummary('', () => '{}'), null)
  assert.equal(readRestartSummary(undefined, () => '{}'), null)
  assert.equal(readRestartSummary('/profile', () => { throw new Error('ENOENT') }), null)
  assert.equal(readRestartSummary('/profile', () => '{'), null)
  assert.deepEqual(readRestartSummary('/profile', (file) => {
    assert.equal(file, join('/profile', RESTART_LAST_FILENAME))
    return JSON.stringify({ phase: 'failed', code: 'busy-again', startedAt: 10, finishedAt: 20 })
  }), { phase: 'failed', code: 'busy-again', startedAt: 10, finishedAt: 20 })

  // A real file written by the helper reads back with the same whitelist.
  const summaryProfile = await makeProfile()
  assert.equal(writeRestartSummary(summaryProfile, buildRestartSummary({
    phase: 'failed',
    code: 'quit-timeout',
    startedAt: 1,
    finishedAt: 2,
  })), true)
  assert.deepEqual(readRestartSummary(summaryProfile), { phase: 'failed', code: 'quit-timeout', startedAt: 1, finishedAt: 2 })
})