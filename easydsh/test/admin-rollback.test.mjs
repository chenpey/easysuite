import test from 'node:test'
import assert from 'node:assert/strict'
import { provisionFromUi, saveConfig } from '../src/admin.js'
import { CLOUDFLARE_API_TOKEN_REF, TUNNEL_TOKEN_REF } from '../src/config.js'
import { baseUiConfig } from '../test-support/harness.mjs'

const HEADERS = { host: '127.0.0.1:3080' }
const HOST = 'dsh.example.com'

const uiConfig = (overrides = {}) => baseUiConfig({ publicHostname: HOST, allowedIdentities: ['alice@example.com'], clockSkewSeconds: 0, ...overrides })

function makeHarness(options = {}) {
  const credentials = new Map()
  if (options.tunnelToken !== undefined) credentials.set(TUNNEL_TOKEN_REF, options.tunnelToken)
  if (options.apiToken !== undefined) credentials.set(CLOUDFLARE_API_TOKEN_REF, options.apiToken)
  const initialTrusted = [...(options.trustedHosts ?? [])]
  const initialMain = {
    ...uiConfig({ publicHostname: '', ...(options.mainConfig ?? {}) }),
    credentialRevision: 'rev-initial',
  }
  const mainEntry = {
    options: { id: 'easydsh', name: 'easydsh', config: structuredClone(initialMain) },
    fiber: {
      state: options.fiberState ?? 2,
      config: structuredClone(initialMain),
      effectiveConfig: structuredClone(initialMain),
    },
  }
  const connectionRaw = options.connectionRawConfig !== undefined
    ? structuredClone(options.connectionRawConfig)
    : { trustedHosts: options.connectionRawTrustedHosts ?? [] }
  const connectionEntry = {
    options: {
      id: 'connection',
      name: '@deepseek-ai/dsh-client-connection',
      config: connectionRaw,
    },
    fiber: { effectiveConfig: { trustedHosts: [...initialTrusted] } },
  }
  const events = []
  let connectionEdits = 0
  let mainEditRowAttempts = 0
  const credSetCount = new Map()

  const ctx = {
    webServer: { getOrigin: () => 'http://127.0.0.1:3080' },
    configEditor: {
      entries: () => [mainEntry, connectionEntry],
      async edit(entry, change) {
        connectionEdits += 1
        const attempt = connectionEdits
        if (options.onConnectionEdit) {
          options.onConnectionEdit({ attempt, entry, events })
        }
        if (options.failConnectionRollback && attempt >= 2) {
          events.push('rollback:trustedHosts:fail')
          throw new Error('trustedHosts restore boom')
        }
        const next = change(structuredClone(entry.options.config))
        entry.options.config = next
        entry.fiber.effectiveConfig = {
          ...entry.fiber.effectiveConfig,
          trustedHosts: Array.isArray(next.trustedHosts) ? [...next.trustedHosts] : [...initialTrusted],
        }
        if (attempt >= 2) events.push('rollback:trustedHosts')
      },
      async editRow(entry, change) {
        mainEditRowAttempts += 1
        const attempt = mainEditRowAttempts
        const next = change(structuredClone(entry.options.config))
        if (attempt >= 2) events.push('rollback:reload')
        const failure = options.failEditRow?.({ attempt, next, entry, events })
        if (failure) {
          if (options.touchMainConfigOnFailure) {
            entry.fiber.config = { ...entry.fiber.config, credentialRevision: 'touched-before-throw' }
          }
          throw failure instanceof Error ? failure : new Error('simulated main edit failure')
        }
        entry.options.config = next
        entry.fiber.config = next
        entry.fiber.effectiveConfig = { ...next }
      },
    },
    credentials: {
      async describe(ref) {
        if (credentials.has(ref)) return { configured: true, source: 'file' }
        if (ref === TUNNEL_TOKEN_REF && options.envTunnelToken !== undefined) {
          return { configured: true, source: 'env' }
        }
        return { configured: false }
      },
      async resolve(ref) {
        if (credentials.has(ref)) return { value: credentials.get(ref), source: 'file' }
        if (ref === TUNNEL_TOKEN_REF && options.envTunnelToken !== undefined) {
          return { value: options.envTunnelToken, source: 'env' }
        }
        return undefined
      },
      async set(ref, value) {
        const count = (credSetCount.get(ref) ?? 0) + 1
        credSetCount.set(ref, count)
        const hook = options.onCredentialSet?.({ ref, value, count, events })
        if (hook === 'throw') throw new Error(`cred set failed for ${ref}`)
        if (hook instanceof Error) throw hook
        credentials.set(ref, value)
      },
      async unset(ref) {
        const hook = options.onCredentialUnset?.({ ref, events })
        if (hook === 'throw') throw new Error(`cred unset failed for ${ref}`)
        if (hook instanceof Error) throw hook
        credentials.delete(ref)
      },
    },
  }

  return {
    ctx,
    mainEntry,
    connectionEntry,
    credentials,
    events,
    get connectionEdits() { return connectionEdits },
    get mainEditRowAttempts() { return mainEditRowAttempts },
  }
}

function makeProvisionFetch() {
  const zone = { id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }
  let accessApp = {
    id: 'app-1',
    aud: 'aud-1',
    domain: HOST,
    name: `EasyDSH ${HOST}`,
    type: 'self_hosted',
    destinations: [{ type: 'public', uri: HOST, overrides: [] }],
  }
  let accessPolicies = [
    { id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', precedence: 1, include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] },
  ]
  return async (url, init = {}) => {
    const parsed = new URL(url)
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const send = (result, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() { return { success: true, result } },
    })
    if (method === 'GET' && pathname === '/user/tokens/verify') return send({ status: 'active' })
    if (method === 'GET' && pathname === '/user') return send({ email: 'owner@example.com' })
    if (method === 'GET' && pathname === '/zones') return send([zone])
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return send({ auth_domain: 'team.cloudflareaccess.com' })
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      accessApp = { id: 'app-1', aud: 'aud-1', domain: body.domain, name: body.name, type: body.type, destinations: body.destinations ?? [] }
      accessPolicies = (body.policies ?? []).map((p, i) => ({ id: `policy-${i + 1}`, ...p }))
      return send(accessApp, 201)
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1/policies') return send(accessPolicies)
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1') return send(accessApp)
    if (method === 'PUT' && pathname === '/accounts/acct-1/access/apps/app-1') {
      accessApp = { ...accessApp, ...body }
      return send(accessApp)
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send([])
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return send({ id: 'tunnel-1', name: body.name }, 201)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return send('new-tunnel-token')
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return send({ config: null })
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return send({})
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send([])
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return send({ id: 'dns-1' }, 201)
    throw new Error(`unexpected request: ${method} ${pathname}${parsed.search}`)
  }
}

test('rollback order on saveConfig: trustedHosts -> api credentials -> tunnel credentials -> conditional reload', async () => {
  const h = makeHarness({
    tunnelToken: 'old-tunnel',
    apiToken: 'old-api-token-value',
    trustedHosts: [],
    connectionRawTrustedHosts: [],
    onCredentialSet({ ref, count, events }) {
      if (ref === CLOUDFLARE_API_TOKEN_REF && count >= 2) events.push('rollback:apiToken')
      if (ref === TUNNEL_TOKEN_REF && count >= 2) events.push('rollback:tunnelToken')
    },
    failEditRow({ attempt }) {
      return attempt === 1
    },
  })

  await assert.rejects(
    saveConfig(h.ctx, HEADERS, {
      config: uiConfig(),
      tunnelToken: 'new-tunnel',
      apiToken: 'new-api-token-value',
    }),
    (error) => error.statusCode === 400 && error.code === 'save-failed' && error.partial === undefined,
  )

  assert.deepEqual(h.events, [
    'rollback:trustedHosts',
    'rollback:apiToken',
    'rollback:tunnelToken',
    'rollback:reload',
  ])
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), 'old-api-token-value')
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel')
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [])
})

test('rollback order on provisionFromUi includes beforeRollbackReload after tunnel credentials and before reload', async () => {
  const oldApi = 'old-api-token-provision'
  const newApi = 'new-api-token-provision'
  const h = makeHarness({
    tunnelToken: 'old-tunnel',
    apiToken: oldApi,
    trustedHosts: [],
    connectionRawTrustedHosts: [],
    onCredentialSet({ ref, value, count, events }) {
      if (ref === CLOUDFLARE_API_TOKEN_REF && count >= 2 && value === oldApi) {
        events.push('rollback:beforeRollbackReload')
      }
      if (ref === TUNNEL_TOKEN_REF && count >= 2) {
        events.push('rollback:tunnelToken')
      }
    },
    failEditRow({ attempt }) {
      return attempt === 1
    },
  })

  await assert.rejects(
    provisionFromUi(
      h.ctx,
      HEADERS,
      { config: uiConfig({ enabled: false }), apiToken: newApi },
      { fetchImpl: makeProvisionFetch() },
    ),
    (error) => error.statusCode === 400 && error.code === 'save-failed' && error.partial === undefined,
  )

  assert.deepEqual(h.events, [
    'rollback:trustedHosts',
    'rollback:tunnelToken',
    'rollback:beforeRollbackReload',
    'rollback:reload',
  ])
  assert.equal(h.credentials.get(CLOUDFLARE_API_TOKEN_REF), oldApi)
  assert.equal(h.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel')
  assert.deepEqual(h.connectionEntry.options.config.trustedHosts, [])
})

test('partialDetails prefixes and order match trustedHosts -> api-credentials -> credentials -> reload', async () => {
  const h = makeHarness({
    tunnelToken: 'old-tunnel',
    apiToken: 'old-api-token-value',
    trustedHosts: [],
    connectionRawTrustedHosts: [],
    failConnectionRollback: true,
    onCredentialSet({ ref, count }) {
      if (ref === CLOUDFLARE_API_TOKEN_REF && count >= 2) return new Error('api restore boom')
      if (ref === TUNNEL_TOKEN_REF && count >= 2) return new Error('tunnel restore boom')
    },
    failEditRow({ attempt }) {
      if (attempt === 1) return new Error('primary save boom')
      return new Error('reload boom')
    },
  })

  await assert.rejects(
    saveConfig(h.ctx, HEADERS, {
      config: uiConfig(),
      tunnelToken: 'new-tunnel',
      apiToken: 'new-api-token-value',
    }),
    (error) => {
      assert.equal(error.statusCode, 500)
      assert.equal(error.code, 'partial-save')
      assert.equal(error.partial, true)
      assert.deepEqual(error.partialDetails, [
        'connection.trustedHosts: trustedHosts restore boom',
        'api-credentials: api restore boom',
        'credentials: tunnel restore boom',
        'reload: reload boom',
      ])
      assert.equal(
        error.message,
        `保存失败，且补偿未完全成功：primary save boom；${error.partialDetails.join('；')}`,
      )
      return true
    },
  )
})

test('beforeRollbackReload failure records credentials detail in order and suppresses compensating reload', async () => {
  const oldApi = 'old-api-token-hook'
  const newApi = 'new-api-token-hook'
  const h = makeHarness({
    tunnelToken: 'old-tunnel',
    apiToken: oldApi,
    trustedHosts: [],
    connectionRawTrustedHosts: [],
    failConnectionRollback: true,
    onCredentialSet({ ref, count }) {
      if (ref === TUNNEL_TOKEN_REF && count >= 2) return new Error('tunnel restore boom')
      if (ref === CLOUDFLARE_API_TOKEN_REF && count >= 2) return new Error('hook restore boom')
    },
    failEditRow({ attempt }) {
      if (attempt === 1) return new Error('primary save boom')
      return new Error('must not reload after hook failure')
    },
  })

  await assert.rejects(
    provisionFromUi(
      h.ctx,
      HEADERS,
      { config: uiConfig({ enabled: false }), apiToken: newApi },
      { fetchImpl: makeProvisionFetch() },
    ),
    (error) => {
      assert.equal(error.statusCode, 500)
      assert.equal(error.code, 'partial-save')
      assert.equal(error.partial, true)
      assert.deepEqual(error.partialDetails, [
        'connection.trustedHosts: trustedHosts restore boom',
        'credentials: tunnel restore boom',
        'credentials: hook restore boom',
      ])
      return true
    },
  )
  assert.equal(h.mainEditRowAttempts, 1)
})

test('conditional reload rules: skipped when inactive or untouched without connection edit, run when touched', async () => {
  // 1. No connection edit and main fiber.config untouched -> no compensating reload.
  const untouched = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST],
    connectionRawTrustedHosts: [HOST],
    mainConfig: { enabled: true, publicHostname: HOST },
    failEditRow: () => true,
  })
  await assert.rejects(
    saveConfig(untouched.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 400 && error.code === 'save-failed',
  )
  assert.equal(untouched.mainEditRowAttempts, 1)
  assert.equal(untouched.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel')

  // 2. No connection edit, main fiber.config mutated before throw -> compensating reload runs.
  const touched = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST],
    connectionRawTrustedHosts: [HOST],
    mainConfig: { enabled: true, publicHostname: HOST },
    touchMainConfigOnFailure: true,
    failEditRow: ({ attempt }) => attempt === 1,
  })
  await assert.rejects(
    saveConfig(touched.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 400 && error.code === 'save-failed',
  )
  assert.equal(touched.mainEditRowAttempts, 2)

  // 3. Connection changed, but main fiber is inactive -> compensating reload skipped.
  const inactive = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [],
    connectionRawTrustedHosts: [],
    fiberState: 0,
    failEditRow: () => true,
  })
  await assert.rejects(
    saveConfig(inactive.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 400 && error.code === 'save-failed',
  )
  assert.equal(inactive.mainEditRowAttempts, 1)
  assert.deepEqual(inactive.connectionEntry.options.config.trustedHosts, [])
})

test('error code mapping: system error -> 500 save-failed; AdminError preserved without wrapping; apiToken fail rolls back tunnelToken', async () => {
  const sysErr = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  const sysHarness = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST],
    connectionRawTrustedHosts: [HOST],
    mainConfig: { enabled: true, publicHostname: HOST },
    failEditRow: () => sysErr,
  })
  await assert.rejects(
    saveConfig(sysHarness.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 500 && error.code === 'save-failed' && error.partial === undefined,
  )

  const nodeErr = Object.assign(new Error('too large'), { code: 'ERR_FS_FILE_TOO_LARGE' })
  const nodeHarness = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST],
    connectionRawTrustedHosts: [HOST],
    mainConfig: { enabled: true, publicHostname: HOST },
    failEditRow: () => nodeErr,
  })
  await assert.rejects(
    saveConfig(nodeHarness.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 500 && error.code === 'save-failed' && error.partial === undefined,
  )

  // AdminError raised during API token write keeps its own code/status and rolls back tunnelToken.
  const apiFail = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST],
    connectionRawTrustedHosts: [HOST],
    mainConfig: { enabled: true, publicHostname: HOST },
    onCredentialSet({ ref }) {
      if (ref === CLOUDFLARE_API_TOKEN_REF) return new Error('api vault locked')
    },
  })
  await assert.rejects(
    saveConfig(apiFail.ctx, HEADERS, {
      config: uiConfig(),
      tunnelToken: 'new-tunnel',
      apiToken: 'new-api-token-value',
    }),
    (error) => error.statusCode === 500 && error.code === 'api-token-save-failed' && error.partial === undefined,
  )
  assert.equal(apiFail.credentials.get(TUNNEL_TOKEN_REF), 'old-tunnel')
})

test('saveConfig omits trustedHostsCleanup normally and returns expression-preserved when only releasing owned hosts', async () => {
  const normal = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [],
    connectionRawTrustedHosts: [],
  })
  const normalResult = await saveConfig(normal.ctx, HEADERS, { config: uiConfig() })
  assert.equal(normalResult.ok, true)
  assert.equal(Object.hasOwn(normalResult, 'trustedHostsCleanup'), false)

  const expr = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [HOST, 'other.example.com'],
    connectionRawTrustedHosts: { __jsExpr: 'ctx.webStartup.trustedHosts' },
    mainConfig: { enabled: true, publicHostname: HOST, managedTrustedHosts: [HOST] },
  })
  const exprResult = await saveConfig(expr.ctx, HEADERS, { config: uiConfig({ enabled: false }) })
  assert.equal(exprResult.ok, true)
  assert.equal(exprResult.trustedHostsCleanup, 'expression-preserved')
})

test('rollback deletes trustedHosts key when it was originally absent on connection raw config', async () => {
  const h = makeHarness({
    tunnelToken: 'old-tunnel',
    trustedHosts: [],
    connectionRawConfig: { keepKey: true },
    failEditRow: ({ attempt }) => attempt === 1,
  })
  await assert.rejects(
    saveConfig(h.ctx, HEADERS, { config: uiConfig(), tunnelToken: 'new-tunnel' }),
    (error) => error.statusCode === 400 && error.code === 'save-failed',
  )
  assert.equal(Object.hasOwn(h.connectionEntry.options.config, 'trustedHosts'), false)
  assert.equal(h.connectionEntry.options.config.keepKey, true)
  assert.equal(h.mainEditRowAttempts, 2)
})
