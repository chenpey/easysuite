import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getTokenState,
  handleApi,
  isOwnerPeer,
  isPublicHostTrusted,
  isViaCloudflare,
  projectConfig,
  sanitizeUiConfig,
} from '../src/admin.js'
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