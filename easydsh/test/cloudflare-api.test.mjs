import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createCloudflareClient,
  CloudflareApiError,
  normalizeCloudflareApiToken,
  provisionCloudflare,
  cleanupCloudflare,
  syncCloudflareIngress,
  withPublishedApplication,
  ACCESS_OVERRIDES_API_VERSION,
  PWA_PUBLIC_OVERRIDE_PATHS,
} from '../src/cloudflare.js'

const HOST = 'dsh.example.com'
const SERVICE = 'http://127.0.0.1:3080'
const pwaOverrides = () => PWA_PUBLIC_OVERRIDE_PATHS.map((path_pattern) => ({ behavior: 'public', path_pattern }))
const neutralPolicyExtras = {
  uid: 'uid-policy-neutral',
  approval_required: false,
  isolation_required: false,
  purpose_justification_required: false,
  approval_groups: [],
  session_duration: '',
}

function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const call = {
      method,
      pathname: parsed.pathname.replace(/^\/client\/v4/, ''),
      query: parsed.searchParams,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: init.headers,
      redirect: init.redirect,
    }
    calls.push(call)
    let out = await handler(call, calls)
    if (out === undefined) throw new Error(`unexpected request: ${method} ${call.pathname}${parsed.search}`)
    // Mirror Cloudflare's server-side name filter for the shared tunnel name.
    if (method === 'GET' && call.pathname === '/accounts/acct-1/cfd_tunnel' && Array.isArray(out.payload?.result)) {
      const wanted = call.query.get('name')
      out = { ...out, payload: { ...out.payload, result: out.payload.result.filter((tunnel) => tunnel?.name === wanted) } }
    }
    return {
      ok: (out.status ?? 200) >= 200 && (out.status ?? 200) < 300,
      status: out.status ?? 200,
      async json() { return out.payload },
    }
  }
  return { fetchImpl, calls }
}

const verify = () => ({ status: 200, payload: { success: true, result: { id: 'token', status: 'active' } } })
const activeZone = () => ({ payload: { success: true, result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] } })

test('provisionCloudflare creates the Access app, tunnel, ingress and DNS from one token', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query, body }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      assert.equal(query.get('domain'), HOST)
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      assert.equal(body.type, 'self_hosted')
      assert.equal(body.domain, HOST)
      assert.equal(body.policies.length, 1)
      assert.equal(body.policies[0].decision, 'allow')
      assert.deepEqual(body.policies[0].include, [{ email: { email: 'owner@example.com' } }])
      assert.deepEqual(body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
      return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1/policies') {
      return { payload: { success: true, result: [{ id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1') {
      return { payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST, destinations: [{ type: 'public', uri: HOST, overrides: pwaOverrides() }] } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(query.get('name'), 'easydsh')
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.deepEqual(body, { name: 'easydsh', config_src: 'cloudflare' })
      return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') {
      return { payload: { success: true, result: 'tunnel-token-1' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: { config: null } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      assert.deepEqual(body.config.ingress, [
        { hostname: HOST, service: SERVICE, originRequest: {} },
        { service: 'http_status:404' },
      ])
      return { payload: { success: true, result: {} } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      assert.equal(query.get('name'), HOST)
      return { payload: { success: true, result: [] } }
    }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') {
      assert.deepEqual(body, {
        type: 'CNAME',
        name: HOST,
        content: 'tunnel-1.cfargotunnel.com',
        proxied: true,
        ttl: 1,
      })
      return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    }
    return undefined
  })

  const result = await provisionCloudflare({
    token: 'secret-token',
    hostname: `https://${HOST}/`,
    service: SERVICE,
    identities: [],
    fetchImpl,
  })

  assert.equal(result.publicHostname, HOST)
  assert.equal(result.teamDomain, 'https://team.cloudflareaccess.com')
  assert.equal(result.audience, 'aud-1')
  assert.equal(result.tunnelToken, 'tunnel-token-1')
  assert.equal(result.tunnelId, 'tunnel-1')
  assert.equal(result.accessAppCreated, true)
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.tunnelCreated, true)
  assert.equal(result.dnsRecordCreated, true)
  assert.equal(result.ownerEmail, 'owner@example.com')
  assert.equal(result.accessPublicOverridesStatus, 'updated')
  assert.equal(result.accessPublicOverridesError, undefined)
  assert.equal(calls.every((call) => call.headers.authorization === 'Bearer secret-token'), true)
})

test('provisionCloudflare reuses existing resources and keeps other ingress rules', async () => {
  let existingApp = {
    id: 'app-existing', name: `EasyDSH ${HOST}`, aud: 'aud-existing', type: 'self_hosted',
    destinations: [{ type: 'public', uri: `https://${HOST}/` }],
  }
  const scenario = makeFetch(({ method, pathname, query, body, headers }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [existingApp] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-existing/policies') {
      return { payload: { success: true, result: [{
        id: 'policy-existing', name: 'EasyDSH allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-existing') {
      return { payload: { success: true, result: existingApp } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/access/apps/app-existing') {
      assert.equal(headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
      assert.deepEqual(body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
      assert.deepEqual(body.policies, [{
        name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], precedence: 1,
      }])
      existingApp = { ...existingApp, ...body, id: 'app-existing', aud: 'aud-existing' }
      return { payload: { success: true, result: existingApp } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [{ id: 'tunnel-existing', name: body?.name ?? 'easydsh', config_src: 'cloudflare' }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/token') {
      return { payload: { success: true, result: 'existing-token' } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations') {
      return { payload: { success: true, result: { config: {
        'warp-routing': { enabled: true },
        ingress: [
          { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
          { hostname: HOST, service: 'http://127.0.0.1:3080', originRequest: { keepAliveTimeout: 90 } },
          { service: 'http_status:404' },
        ],
      } } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations') {
      assert.deepEqual(body.config['warp-routing'], { enabled: true })
      assert.deepEqual(body.config.ingress, [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
        { hostname: HOST, service: 'http://127.0.0.1:3080', originRequest: { keepAliveTimeout: 90 } },
        { service: 'http_status:404' },
      ])
      return { payload: { success: true, result: {} } }
    }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      return {
        payload: {
          success: true,
          result: [{ id: 'dns-1', name: HOST, type: 'CNAME', content: 'tunnel-existing.cfargotunnel.com', proxied: false }],
        },
      }
    }
    if (method === 'PATCH' && pathname === '/zones/zone-1/dns_records/dns-1') {
      assert.deepEqual(body, { proxied: true })
      return { payload: { success: true, result: {} } }
    }
    return undefined
  })

  const result = await provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl, })

  assert.equal(result.audience, 'aud-existing')
  assert.equal(result.tunnelId, 'tunnel-existing')
  assert.equal(result.accessAppCreated, false)
  assert.equal(result.tunnelCreated, false)
  assert.equal(result.dnsRecordCreated, false)
  assert.equal(result.dnsRecordUpdated, true)
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessPublicOverridesStatus, 'updated')
  assert.equal(scenario.calls.some((call) => call.method === 'POST'), false)
  assert.equal(scenario.calls.some((call) => call.pathname === '/user'), false)
  const put = scenario.calls.find((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/cfd_tunnel/tunnel-existing/configurations')
  assert.ok(put, 'expected the ingress PUT to preserve other rules and options')
  assert.equal(put.body.config.ingress.some((rule) => rule.hostname === HOST && rule.service === SERVICE), true)
  assert.equal(scenario.calls.find((call) => call.method === 'PATCH').body.proxied, true)
})

test('a conflicting DNS record stops the run before any Cloudflare write', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') {
      return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      return {
        payload: {
          success: true,
          result: [{ id: 'dns-1', name: HOST, type: 'CNAME', content: 'elsewhere.example.net', proxied: true }],
        },
      }
    }
    return undefined
  })

  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'dns-conflict',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH'].includes(call.method)), false)
  assert.equal(calls.some((call) => call.pathname === '/user'), false)
})

test('a DNS record created before ingress write is re-read after PUT and stops before any DNS write', async () => {
  let dnsReads = 0
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1/policies') {
      return { payload: { success: true, result: [{ id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1') {
      return { payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST, destinations: [{ type: 'public', uri: HOST, overrides: pwaOverrides() }] } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') {
      dnsReads += 1
      if (dnsReads === 1) return { payload: { success: true, result: [] } }
      return { payload: { success: true, result: [{ id: 'dns-added', name: HOST, type: 'CNAME', content: 'elsewhere.example.net', proxied: true }] } }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'dns-conflict',
  )
  const dnsReadIndices = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.method === 'GET' && call.pathname === '/zones/zone-1/dns_records')
    .map(({ index }) => index)
  const putIndex = calls.findIndex((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations')
  assert.equal(dnsReadIndices.length, 2)
  assert.ok(putIndex > dnsReadIndices[0] && putIndex < dnsReadIndices[1], 'the ingress PUT happens between the two DNS reads')
  assert.equal(calls.some((call) => call.pathname.startsWith('/zones/zone-1/dns_records') && call.method !== 'GET'), false)
})

test('API errors name the operation without returning the token', async () => {
  const { fetchImpl } = makeFetch(({ pathname }) => {
    if (pathname === '/user/tokens/verify') {
      return { status: 403, payload: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] } }
    }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'never-print-this-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => {
      assert.ok(error instanceof CloudflareApiError)
      assert.match(error.message, /HTTP 403/)
      assert.match(error.message, /请确认 API Token 完整有效/)
      assert.equal(error.message.includes('never-print-this-token'), false)
      return true
    },
  )
})

test('a missing Cloudflare zone explains which permission or step is needed', async () => {
  const { fetchImpl } = makeFetch(({ pathname }) => {
    if (pathname === '/user/tokens/verify') return verify()
    if (pathname === '/zones') return { payload: { success: true, result: [] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    /没有找到 dsh\.example\.com 所在的 Cloudflare Zone/,
  )
})

test('withPublishedApplication keeps other rules and inserts the target before wildcards', () => {
  const current = {
    'warp-routing': { enabled: false },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'DSH.Example.com', service: 'http://127.0.0.1:1111', originRequest: { httpHostHeader: 'x' } },
      { hostname: '*.example.com', service: 'http://127.0.0.1:2222' },
      { service: 'http_status:404' },
    ],
  }
  const next = withPublishedApplication(current, HOST, SERVICE)
  assert.deepEqual(next['warp-routing'], { enabled: false })
  assert.deepEqual(next.ingress, [
    { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
    { hostname: HOST, service: SERVICE, originRequest: { httpHostHeader: 'x' } },
    { hostname: '*.example.com', service: 'http://127.0.0.1:2222' },
    { service: 'http_status:404' },
  ])
})

test('list pagination follows pages when result_info.total_pages is missing and refuses truncation', async () => {
  const makePage = (start, count) => Array.from({ length: count }, (_, index) => ({ name: `z${start + index}.example.com` }))
  const { fetchImpl, calls } = makeFetch(({ pathname, query }) => {
    if (pathname !== '/zones') return undefined
    const page = Number(query.get('page'))
    if (page === 1) return { payload: { success: true, result: makePage(0, 100) } }
    if (page === 2) return { payload: { success: true, result: makePage(100, 1) } }
    return undefined
  })
  const api = createCloudflareClient({ token: 'page-token', fetchImpl })
  const zones = await api.listZones()
  assert.equal(zones.length, 101)
  assert.equal(calls.length, 2)

  let pages = 0
  const over = createCloudflareClient({
    token: 'page-token',
    fetchImpl: async () => {
      pages += 1
      return { ok: true, status: 200, async json() { return { success: true, result: makePage(0, 100) } } }
    },
  })
  await assert.rejects(over.listZones(), (error) => error instanceof CloudflareApiError && error.code === 'pagination-truncated')
  assert.equal(pages, 20)
})

test('GET requests retry transient 429/5xx responses a bounded number of times without retrying writes', async () => {
  let attempts = 0
  const api = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      attempts += 1
      if (attempts === 1) {
        return { ok: false, status: 429, async json() { return { success: false } } }
      }
      if (attempts < 3) {
        return { ok: false, status: 503, async json() { return { success: false } } }
      }
      return { ok: true, status: 200, async json() { return { success: true, result: [{ id: 'ok' }] } } }
    },
  })
  assert.deepEqual(await api.request('GET', '/zones'), { success: true, result: [{ id: 'ok' }] })
  assert.equal(attempts, 3)

  let postAttempts = 0
  const postApi = createCloudflareClient({
    token: 'retry-token',
    fetchImpl: async () => {
      postAttempts += 1
      return { ok: false, status: 503, async json() { return { success: false } } }
    },
  })
  await assert.rejects(postApi.request('POST', '/zones', { a: 1 }))
  assert.equal(postAttempts, 1, 'non-idempotent writes are not retried')
})

test('network failures surface as CloudflareApiError without leaking the token', async () => {
  const token = 'offline-network-test-token'
  const api = createCloudflareClient({
    token,
    fetchImpl: async () => {
      throw new Error('offline')
    },
  })
  await assert.rejects(api.request('GET', '/zones'), (error) => {
    assert.ok(error instanceof CloudflareApiError)
    assert.equal(error.code, 'network')
    assert.equal(error.message.includes(token), false)
    return true
  })
})

test('resolveZone prefers the active zone and rejects ambiguous or inactive zones', async () => {
  const makeApi = (zones) => createCloudflareClient({
    token: 'zone-token',
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      async json() {
        const name = new URL(url).searchParams.get('name')
        return { success: true, result: name === 'example.com' ? zones : [] }
      },
    }),
  })
  const resolved = await makeApi([
    { id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } },
    { id: 'z-active', name: 'example.com', status: 'active', account: { id: 'acct-1' } },
  ]).resolveZone(HOST)
  assert.equal(resolved.zoneId, 'z-active')

  await assert.rejects(
    makeApi([
      { id: 'z-active-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } },
      { id: 'z-active-2', name: 'example.com', status: 'active', account: { id: 'acct-2' } },
    ]).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-ambiguous',
  )

  await assert.rejects(
    makeApi([{ id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } }]).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-inactive',
  )
})

test('API token validation rejects unusable tokens before fetch and never echoes the token', () => {
  let called = false
  const fetchImpl = async () => {
    called = true
    throw new Error('fetch must not run for an unusable token')
  }
  const userToken = `cfut_${'A'.repeat(40)}01234567`
  const cases = [
    [`${'A'.repeat(39)}é`, 'invalid-token-format', /格式不正确/],
    [`${'A'.repeat(20)} ${'B'.repeat(19)}`, 'invalid-token-format', /格式不正确/],
    [`"${userToken}"`, 'invalid-token-format', /格式不正确/],
    [`Bearer ${userToken}`, 'invalid-token-format', /格式不正确/],
    [`cfat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /User API Token/],
    [`cfoat_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Wrangler OAuth Token/],
    [`CFK_${'A'.repeat(40)}01234567`, 'unsupported-token-type', /Global API Key/],
  ]
  for (const [token, code, message] of cases) {
    assert.throws(
      () => createCloudflareClient({ token, fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === code && message.test(error.message) && !error.message.includes(token),
      token.slice(0, 5),
    )
  }
  for (const raw of [null, undefined, '', '   ']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError && error.code === 'missing-token',
      String(raw),
    )
  }
  for (const raw of ['\u200B\uFEFF', '\u061C']) {
    assert.throws(
      () => normalizeCloudflareApiToken(raw),
      (error) => error instanceof CloudflareApiError && error.code === 'invalid-token-format' && /不可见字符/.test(error.message),
    )
  }
  assert.equal(called, false)
})

test('API token normalization strips invisible copy artifacts before building the Authorization header', async () => {
  const tokenBody = 'A'.repeat(40)
  const pasted = `\u061C${tokenBody.slice(0, 8)}\u034F${tokenBody.slice(8, 16)}\u180E${tokenBody.slice(16, 24)}\u200B${tokenBody.slice(24, 32)}\u202E${tokenBody.slice(32)}\uFEFF`
  const { fetchImpl, calls } = makeFetch(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    return undefined
  })
  assert.equal(normalizeCloudflareApiToken(pasted), tokenBody)
  const result = await createCloudflareClient({ token: pasted, fetchImpl }).verifyToken()
  assert.equal(result.status, 'active')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].headers.authorization, `Bearer ${tokenBody}`)
})

test('reusing an Access application rejects a non-self-hosted app', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [{ id: 'app-other', aud: 'aud-x', type: 'ssh', domain: HOST }] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-app-type-mismatch',
  )
})

test('provisionCloudflare rejects a locally-managed tunnel with the same name', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/zones') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') return { status: 201, payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1/policies') {
      return { payload: { success: true, result: [{ id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-1') {
      return { payload: { success: true, result: { id: 'app-1', aud: 'aud-1', domain: HOST, destinations: [{ type: 'public', uri: HOST, overrides: pwaOverrides() }] } } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-local', name: 'easydsh', config_src: 'local' }] } }
    return undefined
  })
  await assert.rejects(
    provisionCloudflare({ token: 'secret-token', hostname: HOST, service: SERVICE, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'tunnel-config-source-mismatch',
  )
})

test('provisionCloudflare only claims a reused Access app by recorded id or legacy signature', async () => {
  const scenario = () => {
    let existingApp = { id: 'app-ext', name: 'Custom Access', aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }
    const fetch = makeFetch(({ method, pathname, query, body }) => {
      if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
      if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
      if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
      if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
        return { payload: { success: true, result: [existingApp] } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-ext/policies') {
        return { payload: { success: true, result: [{ id: 'policy-ext', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-ext') {
        return { payload: { success: true, result: existingApp } }
      }
      if (method === 'PUT' && pathname === '/accounts/acct-1/access/apps/app-ext') {
        existingApp = { ...existingApp, ...body, id: 'app-ext', aud: 'aud-ext' }
        return { payload: { success: true, result: existingApp } }
      }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
      if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
      if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
      if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
      if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
      return undefined
    })
    return fetch
  }
  const external = scenario()
  const reused = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: external.fetchImpl })
  assert.equal(reused.accessAppReused, true)
  assert.equal(reused.accessAppManaged, false)
  assert.equal(reused.accessPublicOverridesStatus, 'skipped')
  assert.equal(external.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-ext'), false)
  const recorded = scenario()
  const claimed = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-ext', fetchImpl: recorded.fetchImpl })
  assert.equal(claimed.accessAppReused, true)
  assert.equal(claimed.accessAppManaged, true)
  assert.equal(claimed.accessPublicOverridesStatus, 'updated')
  assert.equal(claimed.accessPublicOverridesError, undefined)
  const appPut = recorded.calls.find((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-ext')
  assert.ok(appPut, 'expected the recorded Access app PUT')
  assert.deepEqual(appPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  assert.equal(recorded.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)
})

test('provisionCloudflare does not claim a same-name app whose policy is not managed', async () => {
  const { fetchImpl } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') {
      return { payload: { success: true, result: [{ id: 'app-same-name', name: `EasyDSH ${HOST}`, aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps/app-same-name/policies') {
      return { payload: { success: true, result: [{ id: 'policy-custom', name: 'My custom allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    return undefined
  })
  const result = await provisionCloudflare({ token: 'reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessAppManaged, false)
})

test('provisionCloudflare reuses a shared Access app whose allow policy has null require/exclude and matching include', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-shared-null', name: 'Shared App', aud: 'aud-shared-null', type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }],
    }],
    policiesByApp: {
      'app-shared-null': [{
        id: 'policy-shared-null', name: 'Custom allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: null, require: null,
        precedence: 1, approval_required: true,
      }],
    },
  })
  const result = await provisionCloudflare({ token: 'null-list-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, false)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessPoliciesUpdated, false)
  assert.equal(scenario.calls.some((call) => call.method === 'PUT' && call.pathname.includes('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/access/apps'), false)
})

function makeCleanupAccessFetch({ apps, policiesByApp = {}, onRequest } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    calls.push({ method, pathname })
    if (typeof onRequest === 'function') onRequest(method, pathname, init, calls)
    const send = (result, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return { success: true, result } } })
    if (method === 'GET' && pathname === '/zones') return send(parsed.searchParams.get('name') === 'example.com' ? [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }] : [])
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send([])
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return send([])
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return send(apps)
    const policy = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (method === 'GET' && policy !== null) {
      const entry = policiesByApp[decodeURIComponent(policy[1])]
      if (entry?.status !== undefined) return send(undefined, entry.status)
      return send(entry ?? [])
    }
    if (method === 'DELETE' && pathname.startsWith('/accounts/acct-1/access/apps/')) return send({ id: 'deleted' })
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  return { fetchImpl, calls }
}

test('cleanupCloudflare rethrows an abort before the first cloud mutation even after tunnel lookup', async () => {
  const controller = new AbortController()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    const pathname = parsed.pathname.replace(/^\/client\/v4/, '')
    calls.push({ method, pathname })
    const send = (payload) => ({ ok: true, status: 200, async json() { return payload } })
    if (method === 'GET' && pathname === '/zones') return send(activeZone().payload)
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return send({ success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] })
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      controller.abort()
      return send({ success: true, result: { config: { ingress: [{ hostname: HOST, service: SERVICE }] } } })
    }
    throw new Error(`unexpected ${method} ${pathname}`)
  }
  await assert.rejects(
    cleanupCloudflare({ token: 'api-token-test', hostname: HOST, managedAccessAppId: 'app-1', signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['PUT', 'POST', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('cleanupCloudflare skips multi-destination Access apps even when the recorded id matches', async () => {
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [{
      id: 'app-1',
      name: `EasyDSH ${HOST}`,
      type: 'self_hosted',
      destinations: [
        { type: 'public', uri: `https://${HOST}/` },
        { type: 'public', uri: 'https://other.example.com/' },
      ],
    }],
  })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
  assert.equal(result.accessAppSkipped, 'multi-destination')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(result.errors.length, 0)
  assert.equal(result.cloudMutationStarted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare skips sub-path and conflicting destination shapes', async () => {
  for (const [app, reason] of [
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, destinations: [{ type: 'public', uri: `https://${HOST}/admin` }] }, 'multi-destination'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: 'other.example.com', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }, 'ambiguous-destinations'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST, destinations: [{ type: 'public', uri: 'https://other.example.com/' }] }, 'ambiguous-destinations'],
    [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST, destinations: 'broken' }, 'ambiguous-destinations'],
  ]) {
    const { fetchImpl, calls } = makeCleanupAccessFetch({ apps: [app] })
    const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
    assert.equal(result.accessAppSkipped, reason)
    assert.equal(result.accessAppDeleted, false)
    assert.equal(calls.some((call) => call.method === 'DELETE' && call.pathname.includes('/access/apps/')), false)
  }
})

test('cleanupCloudflare skips multiple candidate apps for the same hostname', async () => {
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [
      { id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST },
      { id: 'app-2', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST },
    ],
  })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
  assert.equal(result.accessAppSkipped, 'ambiguous-destinations')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare skips external single-host Access apps without ownership proof', async () => {
  const external = makeCleanupAccessFetch({ apps: [{ id: 'app-ext', name: 'Custom App', type: 'self_hosted', domain: HOST }] })
  const skipped = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: external.fetchImpl })
  assert.equal(skipped.accessAppSkipped, 'not-managed')
  assert.equal(skipped.accessAppDeleted, false)
  assert.equal(external.calls.some((call) => call.method === 'DELETE'), false)
  assert.equal(external.calls.some((call) => call.pathname.endsWith('/policies')), false)
  const mismatch = makeCleanupAccessFetch({ apps: [{ id: 'app-other', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }] })
  const rejected = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-recorded', fetchImpl: mismatch.fetchImpl })
  assert.equal(rejected.accessAppSkipped, 'not-managed')
  assert.equal(mismatch.calls.some((call) => call.method === 'DELETE'), false)
})

test('cleanupCloudflare deletes plugin-created apps and legacy signature apps with a managed Allow policy', async () => {
  const recorded = makeCleanupAccessFetch({ apps: [{ id: 'app-1', type: 'self_hosted', name: `EasyDSH ${HOST}`, domain: HOST }] })
  const deleted = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl: recorded.fetchImpl })
  assert.equal(deleted.accessAppDeleted, true)
  assert.equal(deleted.cloudMutationStarted, true)
  assert.equal(deleted.accessAppSkipped, undefined)
  assert.equal(recorded.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-1'), true)
  const legacyApp = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }
  const legacy = makeCleanupAccessFetch({
    apps: [legacyApp],
    policiesByApp: { 'app-legacy': [{ id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] },
  })
  const legacyDeleted = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: legacy.fetchImpl })
  assert.equal(legacyDeleted.accessAppDeleted, true)
  assert.equal(legacyDeleted.accessAppSkipped, undefined)
  assert.equal(legacy.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-legacy'), true)
  const unmanagedPolicy = makeCleanupAccessFetch({
    apps: [legacyApp],
    policiesByApp: { 'app-legacy': [{ id: 'p1', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }] },
  })
  const policySkipped = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl: unmanagedPolicy.fetchImpl })
  assert.equal(policySkipped.accessAppSkipped, 'not-managed')
  assert.equal(policySkipped.accessAppDeleted, false)
  assert.equal(unmanagedPolicy.calls.some((call) => call.method === 'DELETE'), false)
})

test('syncCloudflareIngress updates a stale service and keeps every other ingress rule and option', async () => {
  const current = {
    'warp-routing': { enabled: true },
    ingress: [
      { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
      { hostname: HOST, service: 'http://127.0.0.1:57640', originRequest: { keepAliveTimeout: 90, httpHostHeader: HOST } },
      { service: 'http_status:404', originRequest: { disableChunkedEncoding: true } },
    ],
  }
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      assert.equal(query.get('name'), 'easydsh')
      assert.equal(query.get('is_deleted'), 'false')
      return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: { config: current } } }
    }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return { payload: { success: true, result: {} } }
    }
    return undefined
  })

  const status = await syncCloudflareIngress({
    token: 'sync-test-token',
    hostname: `https://${HOST}/`,
    service: SERVICE,
    fetchImpl,
  })

  assert.equal(status, 'updated')
  const puts = calls.filter((call) => call.method === 'PUT')
  assert.equal(puts.length, 1)
  assert.deepEqual(puts[0].body, {
    config: {
      'warp-routing': { enabled: true },
      ingress: [
        { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999', originRequest: { connectTimeout: 10 } },
        { hostname: HOST, service: SERVICE, originRequest: { keepAliveTimeout: 90, httpHostHeader: HOST } },
        { service: 'http_status:404', originRequest: { disableChunkedEncoding: true } },
      ],
    },
  })
  assert.ok(calls.every((call) => call.headers.authorization === 'Bearer sync-test-token'))
})

test('syncCloudflareIngress does not rewrite the tunnel when the service already matches', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname, query }) => {
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') {
      return { payload: { success: true, result: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }] } }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
      return {
        payload: {
          success: true,
          result: {
            config: {
              ingress: [
                { hostname: HOST, path: '^/api', service: 'http://127.0.0.1:9000' },
                { hostname: 'DSH.Example.com', service: SERVICE, originRequest: { keepAliveTimeout: 90 } },
                { service: 'http_status:404' },
              ],
            },
          },
        },
      }
    }
    return undefined
  })

  const status = await syncCloudflareIngress({ token: 'sync-test-token', hostname: HOST, service: SERVICE, fetchImpl })
  assert.equal(status, 'unchanged')
  assert.equal(calls.some((call) => call.method === 'PUT'), false)
})

test('syncCloudflareIngress stops at the overall deadline and aborts the in-flight request', async () => {
  let seenSignal
  const fetchImpl = async (_url, init) => {
    seenSignal = init.signal
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')))
    })
  }
  const startedAt = Date.now()

  await assert.rejects(
    syncCloudflareIngress({
      token: 'sync-test-token',
      hostname: HOST,
      service: SERVICE,
      fetchImpl,
      signal: AbortSignal.timeout(20),
    }),
    (error) => error instanceof CloudflareApiError && error.code === 'timeout',
  )

  assert.equal(seenSignal.aborted, true)
  assert.ok(Date.now() - startedAt < 2000, 'the overall deadline must cancel the in-flight request promptly')
})

test('cleanupCloudflare reports a policy read failure as not-managed-or-ambiguous without deleting', async () => {
  const app = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }
  const { fetchImpl, calls } = makeCleanupAccessFetch({ apps: [app], policiesByApp: { 'app-legacy': { status: 500 } } })
  const result = await cleanupCloudflare({ token: 'cleanup-token', hostname: HOST, managedAccessAppId: '', fetchImpl })
  assert.equal(result.accessAppSkipped, 'not-managed-or-ambiguous')
  assert.equal(result.accessAppDeleted, false)
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /Access 应用策略/)
  assert.equal(result.cloudMutationStarted, false)
  assert.equal(calls.some((call) => call.method === 'DELETE'), false)
})

function makeProvisionAccessFetch({
  accessApps = [],
  policiesByApp = {},
  appsById = {},
  policyExtras,
  appPutStatus = 200,
  applyAppPut = true,
  policyRecoveryStatus = 200,
  createAppRejectStatus,
  onRequest,
} = {}) {
  const apps = new Map(Object.entries(appsById))
  const policies = new Map(Object.entries(policiesByApp).map(([appId, list]) => [appId, list.map((policy) => ({ ...policy }))]))
  let createAppAttempts = 0
  const findApp = (appId) => apps.get(appId) ?? accessApps.find((app) => app?.id === appId)
  const scenario = makeFetch((call) => {
    const { method, pathname, query, body, headers } = call
    if (typeof onRequest === 'function') onRequest(call, { apps, policies, headers })
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    if (method === 'GET' && pathname === '/user') return { payload: { success: true, result: { email: 'owner@example.com' } } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === HOST) return { payload: { success: true, result: [] } }
    if (method === 'GET' && pathname === '/zones' && query.get('name') === 'example.com') return activeZone()
    if (method === 'GET' && pathname === '/accounts/acct-1/access/organizations') return { payload: { success: true, result: { auth_domain: 'team.cloudflareaccess.com' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') return { payload: { success: true, result: accessApps } }
    if (method === 'POST' && pathname === '/accounts/acct-1/access/apps') {
      createAppAttempts += 1
      if (createAppRejectStatus !== undefined && createAppAttempts === 1) {
        return { status: createAppRejectStatus, payload: { success: false, errors: [{ code: 1000, message: 'overrides rejected by account plan' }] } }
      }
      const created = {
        id: 'app-created', aud: 'aud-created', name: body.name, domain: body.domain, type: body.type,
        ...(body.destinations === undefined ? {} : { destinations: body.destinations }),
      }
      apps.set('app-created', created)
      policies.set('app-created', (body.policies ?? []).map((policy, index) => ({ id: `policy-created-${index + 1}`, ...policy })))
      return { status: 201, payload: { success: true, result: created } }
    }
    const policyMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies$/.exec(pathname)
    if (policyMatch !== null) {
      const appId = decodeURIComponent(policyMatch[1])
      if (method === 'GET') {
        const list = policies.get(appId) ?? []
        return { payload: { success: true, result: list.map((policy) => (policyExtras === undefined ? policy : { ...policy, ...policyExtras })) } }
      }
      if (method === 'POST') {
        if (policyRecoveryStatus !== 200) {
          return { status: policyRecoveryStatus, payload: { success: false, errors: [{ code: 1000, message: 'policy create failed' }] } }
        }
        const created = { id: 'policy-restored', ...body }
        policies.set(appId, [created])
        return { status: 201, payload: { success: true, result: created } }
      }
    }
    const policyIdMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)\/policies\/([^/]+)$/.exec(pathname)
    if (method === 'PUT' && policyIdMatch !== null) {
      const appId = decodeURIComponent(policyIdMatch[1])
      const policyId = decodeURIComponent(policyIdMatch[2])
      const list = policies.get(appId) ?? []
      policies.set(appId, list.map((policy) => (policy?.id === policyId ? { ...policy, ...body } : policy)))
      return { payload: { success: true, result: list[0] ?? { id: policyId } } }
    }
    const appMatch = /^\/accounts\/acct-1\/access\/apps\/([^/]+)$/.exec(pathname)
    if (appMatch !== null) {
      const appId = decodeURIComponent(appMatch[1])
      const current = findApp(appId)
      if (method === 'GET') {
        if (current === undefined) return undefined
        return { payload: { success: true, result: current } }
      }
      if (method === 'PUT') {
        if (appPutStatus !== 200) {
          return { status: appPutStatus, payload: { success: false, errors: [{ code: 1000, message: 'app update failed' }] } }
        }
        if (applyAppPut) apps.set(appId, { ...current, ...body })
        return { payload: { success: true, result: apps.get(appId) ?? { ...current, ...body } } }
      }
    }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/accounts/acct-1/cfd_tunnel') return { status: 201, payload: { success: true, result: { id: 'tunnel-1', name: 'easydsh' } } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/token') return { payload: { success: true, result: 'reuse-tunnel-token' } }
    if (method === 'GET' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: { config: null } } }
    if (method === 'PUT' && pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') return { payload: { success: true, result: {} } }
    if (method === 'GET' && pathname === '/zones/zone-1/dns_records') return { payload: { success: true, result: [] } }
    if (method === 'POST' && pathname === '/zones/zone-1/dns_records') return { status: 201, payload: { success: true, result: { id: 'dns-1' } } }
    return undefined
  })
  scenario.state = { apps, policies }
  return scenario
}

test('provisionCloudflare rejects shared or multi-destination Access apps whose policy differs', async () => {
  const managedPolicy = { id: 'policy-shared', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1 }
  const shapes = [
    { destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }] },
    { domain: HOST, destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }] },
  ]
  for (const shape of shapes) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-shared', name: `EasyDSH ${HOST}`, aud: 'aud-shared', type: 'self_hosted', ...shape }],
      policiesByApp: { 'app-shared': [managedPolicy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'shared-app-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-shared', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
    assert.equal(scenario.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)
  }
})

test('provisionCloudflare reuses a shared-destination Access app when its policy already matches without claiming it', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-shared', name: 'Shared App', aud: 'aud-shared', type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/` }, { type: 'public', uri: 'https://other.example.com/' }],
    }],
    policiesByApp: {
      'app-shared': [{
        id: 'policy-shared', name: 'EasyDSH allow', decision: 'allow',
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1,
        created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
      }],
    },
  })
  const result = await provisionCloudflare({ token: 'shared-reuse-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-shared', fetchImpl: scenario.fetchImpl })
  assert.equal(result.accessAppReused, true)
  assert.equal(result.accessAppManaged, false)
  assert.equal(result.accessPoliciesUnchanged, true)
  assert.equal(result.accessPoliciesUpdated, false)
  assert.equal(scenario.calls.some((call) => call.method === 'PUT' && call.pathname.includes('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.method === 'GET' && call.pathname.endsWith('/policies')), true)
  assert.equal(scenario.calls.some((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/cfd_tunnel'), true)
})

test('provisionCloudflare rejects a sub-path Access app whose policy differs', async () => {
  const policy = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }
  const shapes = [
    { destinations: [{ type: 'public', uri: `https://${HOST}/admin` }] },
    { destinations: [{ type: 'public', uri: `${HOST}/admin/*` }] },
    { domain: `${HOST}/admin/*` },
  ]
  for (const shape of shapes) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-sub', name: `EasyDSH ${HOST}`, aud: 'aud-sub', type: 'self_hosted', ...shape }],
      policiesByApp: { 'app-sub': [policy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'subpath-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-sub', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  }
})

test('provisionCloudflare fails closed when multiple Access apps target the hostname', async () => {
  const scenario = makeProvisionAccessFetch({
    accessApps: [
      { id: 'app-1', name: 'One', aud: 'aud-1', type: 'self_hosted', domain: HOST },
      { id: 'app-2', name: 'Two', aud: 'aud-2', type: 'self_hosted', domain: `${HOST}/admin/*` },
    ],
  })
  await assert.rejects(
    provisionCloudflare({ token: 'ambiguous-app-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-1', fetchImpl: scenario.fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
  )
  assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  assert.equal(scenario.calls.some((call) => call.pathname.endsWith('/policies')), false)
  assert.equal(scenario.calls.some((call) => call.pathname === '/accounts/acct-1/cfd_tunnel'), false)
})

test('cleanupCloudflare skips legacy Access apps whose policy has extra or malformed attributes', async () => {
  const app = { id: 'app-legacy', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST }
  const base = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [] }
  const variants = [
    { ...base, approval_required: true },
    { ...base, session_duration: '24h' },
    { ...base, isolation_required: true },
    { ...base, require: 'owner@example.com' },
    { ...base, exclude: 'owner@example.com' },
    { ...base, require: {} },
    { ...base, reusable: 'yes' },
    { ...base, include: [{ email: { email: 'owner@example.com' }, require: [] }] },
    { ...base, include: [] },
  ]
  for (const policy of variants) {
    const scenario = makeCleanupAccessFetch({ apps: [app], policiesByApp: { 'app-legacy': [policy] } })
    const result = await cleanupCloudflare({ token: 'policy-harden-token', hostname: HOST, managedAccessAppId: '', fetchImpl: scenario.fetchImpl })
    assert.equal(result.accessAppDeleted, false)
    assert.equal(result.accessAppSkipped, 'not-managed')
    assert.equal(scenario.calls.some((call) => call.method === 'DELETE'), false)
  }
})

test('provisionCloudflare does not update a recorded Access app with extra or malformed policy attributes', async () => {
  const base = { id: 'p1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }
  const variants = [
    { ...base, approval_required: true },
    { ...base, session_duration: '24h' },
    { ...base, require: 'alice@example.com' },
    { ...base, exclude: {} },
  ]
  for (const policy of variants) {
    const scenario = makeProvisionAccessFetch({
      accessApps: [{ id: 'app-recorded', name: `EasyDSH ${HOST}`, aud: 'aud-recorded', type: 'self_hosted', domain: HOST }],
      policiesByApp: { 'app-recorded': [policy] },
    })
    await assert.rejects(
      provisionCloudflare({ token: 'recorded-policy-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], managedAccessAppId: 'app-recorded', fetchImpl: scenario.fetchImpl }),
      (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
    )
    assert.equal(scenario.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
  }
})

test('cleanupCloudflare treats scheme-less sub-path destinations as multi-destination and ambiguous', async () => {
  const cases = [
    { apps: [{ id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: `${HOST}/admin/*` }], expected: 'multi-destination' },
    { apps: [{ id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `${HOST}/admin` }] }], expected: 'multi-destination' },
    {
      apps: [
        { id: 'app-1', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: `${HOST}/admin/*` },
        { id: 'app-2', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST },
      ],
      expected: 'ambiguous-destinations',
    },
  ]
  for (const { apps, expected } of cases) {
    const { fetchImpl, calls } = makeCleanupAccessFetch({ apps })
    const result = await cleanupCloudflare({ token: 'scheme-less-token', hostname: HOST, managedAccessAppId: 'app-1', fetchImpl })
    assert.equal(result.accessAppSkipped, expected)
    assert.equal(result.accessAppDeleted, false)
    assert.equal(calls.some((call) => call.method === 'DELETE'), false)
  }
  const root = makeCleanupAccessFetch({ apps: [{ id: 'app-root', name: `EasyDSH ${HOST}`, type: 'self_hosted', destinations: [{ type: 'public', uri: `${HOST}/` }] }] })
  const deleted = await cleanupCloudflare({ token: 'scheme-less-token', hostname: HOST, managedAccessAppId: 'app-root', fetchImpl: root.fetchImpl })
  assert.equal(deleted.accessAppDeleted, true)
})

test('resolveZone paginates zone search results and finds an active zone on a later page', async () => {
  const seen = []
  const fetchImpl = async (url) => {
    const parsed = new URL(url)
    const name = parsed.searchParams.get('name')
    const page = Number(parsed.searchParams.get('page'))
    seen.push({ name, page, perPage: parsed.searchParams.get('per_page') })
    if (name === 'example.com') {
      const result = page === 1
        ? [{ id: 'z-pending', name: 'example.com', status: 'pending', account: { id: 'acct-1' } }]
        : [{ id: 'z-active', name: 'example.com', status: 'active', account: { id: 'acct-1' } }]
      return { ok: true, status: 200, async json() { return { success: true, result, result_info: { total_pages: 2 } } } }
    }
    return { ok: true, status: 200, async json() { return { success: true, result: [] } } }
  }
  const resolved = await createCloudflareClient({ token: 'zone-page-token', fetchImpl }).resolveZone(HOST)
  assert.equal(resolved.zoneId, 'z-active')
  const candidatePages = seen.filter((entry) => entry.name === 'example.com')
  assert.equal(candidatePages.length, 2)
  assert.equal(candidatePages[0].perPage, '100')
  assert.equal(candidatePages[0].page, 1)
  assert.equal(candidatePages[1].page, 2)
})

test('resolveZone reports duplicate active zones found across pages as ambiguous', async () => {
  const fetchImpl = async (url) => {
    const parsed = new URL(url)
    const name = parsed.searchParams.get('name')
    if (name === 'example.com') {
      const page = Number(parsed.searchParams.get('page'))
      const result = [page === 1
        ? { id: 'z-active-1', name: 'example.com', status: 'active', account: { id: 'acct-1' } }
        : { id: 'z-active-2', name: 'example.com', status: 'active', account: { id: 'acct-2' } }]
      return { ok: true, status: 200, async json() { return { success: true, result, result_info: { total_pages: 2 } } } }
    }
    return { ok: true, status: 200, async json() { return { success: true, result: [] } } }
  }
  await assert.rejects(
    createCloudflareClient({ token: 'zone-page-token', fetchImpl }).resolveZone(HOST),
    (error) => error instanceof CloudflareApiError && error.code === 'zone-ambiguous',
  )
})

test('cleanupCloudflare reports an abort triggered after all zero-mutation probes finish', async () => {
  const controller = new AbortController()
  const { fetchImpl, calls } = makeCleanupAccessFetch({
    apps: [],
    onRequest(method, pathname) {
      if (method === 'GET' && pathname === '/accounts/acct-1/access/apps') controller.abort(new Error('client gone'))
    },
  })
  await assert.rejects(
    cleanupCloudflare({ token: 'cleanup-abort-token', hostname: HOST, managedAccessAppId: 'app-1', signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('Cloudflare API requests refuse HTTP redirects instead of following them', async () => {
  const { fetchImpl, calls } = makeFetch(({ method, pathname }) => {
    if (method === 'GET' && pathname === '/user/tokens/verify') return verify()
    return undefined
  })
  const api = createCloudflareClient({ token: 'redirect-token', fetchImpl })
  await api.verifyToken()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].redirect, 'error')
})

test('cleanupCloudflare reports an abort when the zone lookup fails after the client aborted', async () => {
  const controller = new AbortController()
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    calls.push({ method, pathname: parsed.pathname })
    if (method === 'GET' && parsed.pathname.endsWith('/zones')) {
      controller.abort(new Error('client gone'))
      return { ok: false, status: 500, async json() { return { success: false, errors: [] } } }
    }
    throw new Error(`unexpected ${method} ${parsed.pathname}`)
  }
  await assert.rejects(
    cleanupCloudflare({ token: 'zone-abort-token', hostname: HOST, signal: controller.signal, fetchImpl }),
    (error) => error instanceof CloudflareApiError && error.code === 'aborted',
  )
  assert.equal(calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)
})

test('provisionCloudflare creates a PWA-overrides Access app with a scoped api-version and neutral-metadata policy readback', async () => {
  const scenario = makeProvisionAccessFetch({ policyExtras: neutralPolicyExtras })
  const result = await provisionCloudflare({ token: 'create-overrides-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl })
  assert.equal(result.accessAppCreated, true)
  assert.equal(result.accessAppManaged, true)
  assert.equal(result.accessPublicOverridesStatus, 'updated')
  assert.equal(result.accessPublicOverridesError, undefined)
  const appPost = scenario.calls.find((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/access/apps')
  assert.ok(appPost, 'expected the Access app POST')
  assert.equal(appPost.headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  assert.equal(appPost.body.domain, HOST)
  assert.deepEqual(appPost.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  const versioned = scenario.calls.filter((call) => call.headers['api-version'] !== undefined)
  assert.deepEqual(versioned.map((call) => `${call.method} ${call.pathname}`), [
    'POST /accounts/acct-1/access/apps',
    'GET /accounts/acct-1/access/apps/app-created',
  ])
  const readbacks = scenario.calls.filter((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/access/apps/app-created/policies')
  assert.equal(readbacks.length, 1, 'the neutral-metadata Allow policy verifies without a recovery write')
  assert.equal(scenario.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)
})

test('provisionCloudflare falls back once to a traditional Access app POST when overrides are rejected with 400 or 422', async () => {
  for (const rejectStatus of [400, 422]) {
    const token = 'fallback-token-do-not-print'
    const scenario = makeProvisionAccessFetch({ createAppRejectStatus: rejectStatus })
    const result = await provisionCloudflare({ token, hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: scenario.fetchImpl })
    const appPosts = scenario.calls.filter((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/access/apps')
    assert.equal(appPosts.length, 2, String(rejectStatus))
    assert.equal(appPosts[0].headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
    assert.deepEqual(appPosts[0].body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
    assert.equal(Object.hasOwn(appPosts[1].headers, 'api-version'), false)
    assert.equal(Object.hasOwn(appPosts[1].body, 'destinations'), false)
    assert.equal(appPosts[1].body.domain, HOST)
    assert.equal(result.accessAppCreated, true)
    assert.equal(result.accessAppManaged, true)
    assert.equal(result.accessPublicOverridesStatus, 'failed')
    assert.equal(typeof result.accessPublicOverridesError, 'string')
    assert.match(result.accessPublicOverridesError, new RegExp(`HTTP ${rejectStatus}`))
    assert.equal(result.accessPublicOverridesError.includes(token), false)
    assert.equal(result.tunnelCreated, true)
    assert.equal(result.dnsRecordCreated, true)
    assert.equal(scenario.calls.some((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/access/apps/app-created'), false)
  }
})

test('provisionCloudflare merges PWA overrides into managed single-policy Access apps and skips the rest', async () => {
  const alicePolicy = { id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1 }

  // (a) merge: keeps the user's /custom override and existing PWA paths, drops null and read-only fields
  const existing = {
    id: 'app-1', uid: 'uid-app-1', aud: 'aud-1', created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-02T00:00:00Z',
    name: `EasyDSH ${HOST}`, domain: HOST, type: 'self_hosted', session_duration: '720h',
    app_launcher_visible: false, http_only_cookie_attribute: true, same_site_cookie_attribute: '',
    custom_deny_message: null, logo_url: null, skip_interstitial: true, self_hosted_domains: [HOST],
    destinations: [{ type: 'public', uri: `https://${HOST}/`, overrides: [
      { behavior: 'public', path_pattern: '/custom' },
      { behavior: 'public', path_pattern: '/manifest.webmanifest' },
    ] }],
  }
  const merged = makeProvisionAccessFetch({ accessApps: [existing], policiesByApp: { 'app-1': [alicePolicy] } })
  const mergedResult = await provisionCloudflare({ token: 'merge-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-1', fetchImpl: merged.fetchImpl })
  assert.equal(mergedResult.accessAppReused, true)
  assert.equal(mergedResult.accessPublicOverridesStatus, 'updated')
  assert.equal(mergedResult.accessPublicOverridesError, undefined)
  const appReads = merged.calls.filter((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/access/apps/app-1')
  assert.equal(appReads.length, 2, 'one read for the merge and one after the PUT')
  assert.equal(appReads[0].headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  const appPut = merged.calls.find((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-1')
  assert.ok(appPut, 'expected the Access app PUT')
  assert.equal(appPut.headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  assert.deepEqual(appPut.body.destinations, [{
    type: 'public',
    uri: HOST,
    overrides: [
      { behavior: 'public', path_pattern: '/custom' },
      { behavior: 'public', path_pattern: '/manifest.webmanifest' },
      ...PWA_PUBLIC_OVERRIDE_PATHS
        .filter((path) => path !== '/manifest.webmanifest')
        .map((path_pattern) => ({ behavior: 'public', path_pattern })),
    ],
  }])
  assert.equal(appPut.body.name, `EasyDSH ${HOST}`)
  assert.equal(appPut.body.domain, HOST)
  assert.equal(appPut.body.type, 'self_hosted')
  assert.equal(appPut.body.session_duration, '720h')
  assert.equal(appPut.body.app_launcher_visible, false)
  assert.equal(appPut.body.http_only_cookie_attribute, true)
  assert.equal(appPut.body.same_site_cookie_attribute, '')
  assert.equal(appPut.body.skip_interstitial, true)
  for (const field of ['id', 'uid', 'aud', 'created_at', 'updated_at', 'self_hosted_domains', 'custom_deny_message', 'logo_url']) {
    assert.equal(Object.hasOwn(appPut.body, field), false, field)
  }
  assert.deepEqual(appPut.body.policies, [{ name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], precedence: 1 }])

  // (b) legacy domain-only app GET gets a synthesized single destination with all 7 PWA paths
  const legacy = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-legacy', name: `EasyDSH ${HOST}`, aud: 'aud-legacy', type: 'self_hosted', domain: HOST }],
    policiesByApp: { 'app-legacy': [{ id: 'policy-legacy', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] },
  })
  const legacyResult = await provisionCloudflare({ token: 'legacy-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: legacy.fetchImpl })
  assert.equal(legacyResult.accessPublicOverridesStatus, 'updated')
  const legacyPut = legacy.calls.find((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-legacy')
  assert.ok(legacyPut, 'expected the legacy app PUT')
  assert.deepEqual(legacyPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  assert.equal(legacyPut.body.name, `EasyDSH ${HOST}`)
  assert.equal(legacyPut.body.session_duration, '720h')

  // (c) an app that already carries all 7 PWA paths is left untouched
  const idempotent = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-1', name: `EasyDSH ${HOST}`, aud: 'aud-1', type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/`, overrides: pwaOverrides() }],
    }],
    policiesByApp: { 'app-1': [{ ...alicePolicy }] },
  })
  const idempotentResult = await provisionCloudflare({ token: 'idempotent-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: idempotent.fetchImpl })
  assert.equal(idempotentResult.accessPublicOverridesStatus, 'unchanged')
  assert.equal(idempotentResult.accessPublicOverridesError, undefined)
  assert.equal(idempotent.calls.some((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-1'), false)
  assert.equal(idempotent.calls.some((call) => call.method === 'GET' && call.pathname === '/accounts/acct-1/access/apps/app-1'), true)

  // (d) external apps and recorded apps with a custom or reusable policy are skipped without any single-app read or write
  const external = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-ext', name: 'Custom Access', aud: 'aud-ext', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }],
    policiesByApp: { 'app-ext': [{ id: 'policy-ext', name: 'Custom allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [] }] },
  })
  const externalResult = await provisionCloudflare({ token: 'external-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: external.fetchImpl })
  assert.equal(externalResult.accessAppReused, true)
  assert.equal(externalResult.accessAppManaged, false)
  assert.equal(externalResult.accessPublicOverridesStatus, 'skipped')
  assert.equal(externalResult.accessPublicOverridesError, undefined)
  assert.equal(external.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-ext'), false)
  const recorded = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-rec', name: `EasyDSH ${HOST}`, aud: 'aud-rec', type: 'self_hosted', domain: HOST }],
    policiesByApp: { 'app-rec': [{ id: 'policy-rec', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], reusable: true }] },
  })
  const recordedResult = await provisionCloudflare({ token: 'recorded-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], managedAccessAppId: 'app-rec', fetchImpl: recorded.fetchImpl })
  assert.equal(recordedResult.accessAppReused, true)
  assert.equal(recordedResult.accessAppManaged, true)
  assert.equal(recordedResult.accessPublicOverridesStatus, 'skipped')
  assert.equal(recorded.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-rec'), false)

  // (e) a managed app whose policy carries neutral metadata is still eligible for the overrides merge
  const neutral = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-neutral', name: `EasyDSH ${HOST}`, aud: 'aud-neutral', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }],
    policiesByApp: {
      'app-neutral': [{ id: 'policy-neutral', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1, ...neutralPolicyExtras }],
    },
  })
  const neutralResult = await provisionCloudflare({ token: 'neutral-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: neutral.fetchImpl })
  assert.equal(neutralResult.accessAppManaged, true)
  assert.equal(neutralResult.accessPublicOverridesStatus, 'updated')
  const neutralPut = neutral.calls.find((call) => call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-neutral')
  assert.ok(neutralPut, 'expected the neutral-metadata managed app PUT')
  assert.deepEqual(neutralPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
})

test('provisionCloudflare degrades non-fatally on override readback failures and recovers or blocks on Allow policy loss', async () => {
  const existingApp = { id: 'app-1', name: `EasyDSH ${HOST}`, aud: 'aud-1', type: 'self_hosted', destinations: [{ type: 'public', uri: `https://${HOST}/` }] }
  const alicePolicy = { id: 'policy-1', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], precedence: 1 }
  const scenario = (options) => makeProvisionAccessFetch({ accessApps: [existingApp], policiesByApp: { 'app-1': [alicePolicy] }, ...options })

  // (a) PUT succeeds but the plan silently drops the overrides
  const ignored = scenario({ applyAppPut: false })
  const ignoredResult = await provisionCloudflare({ token: 'readback-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: ignored.fetchImpl })
  assert.equal(ignoredResult.accessPublicOverridesStatus, 'failed')
  assert.equal(ignoredResult.accessPublicOverridesError, '读回校验未发现全部 PWA 公开路径覆盖')
  assert.equal(ignoredResult.tunnelCreated, true)
  assert.equal(ignoredResult.dnsRecordCreated, true)

  // (b) PUT fails with 500 while the Allow policy stays intact
  const putFailed = scenario({ appPutStatus: 500 })
  const putFailedResult = await provisionCloudflare({ token: 'put-failed-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: putFailed.fetchImpl })
  assert.equal(putFailedResult.accessPublicOverridesStatus, 'failed')
  assert.match(putFailedResult.accessPublicOverridesError, /HTTP 500/)
  assert.equal(putFailedResult.accessPublicOverridesError.includes('put-failed-token'), false)
  assert.equal(putFailedResult.tunnelCreated, true)
  assert.equal(putFailedResult.dnsRecordCreated, true)

  // (c) the Allow policy disappears after the PUT and is recreated through POST .../policies
  const recovered = scenario({
    onRequest(call, state) {
      if (call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-1') state.policies.set('app-1', [])
    },
  })
  const recoveredResult = await provisionCloudflare({ token: 'recovered-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: recovered.fetchImpl })
  assert.equal(recoveredResult.accessPublicOverridesStatus, 'updated')
  assert.equal(recoveredResult.accessPublicOverridesError, undefined)
  const recoveryPost = recovered.calls.find((call) => call.method === 'POST' && call.pathname === '/accounts/acct-1/access/apps/app-1/policies')
  assert.ok(recoveryPost, 'expected the Allow policy to be recreated')
  assert.deepEqual(recoveryPost.body, { name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], precedence: 1 })
  assert.equal(Object.hasOwn(recoveryPost.headers, 'api-version'), false)

  // (d) the Allow policy cannot be recreated: fatal, with no Tunnel or DNS writes afterwards
  const blocked = scenario({
    policyRecoveryStatus: 500,
    onRequest(call, state) {
      if (call.method === 'PUT' && call.pathname === '/accounts/acct-1/access/apps/app-1') state.policies.set('app-1', [])
    },
  })
  await assert.rejects(
    provisionCloudflare({ token: 'blocked-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: blocked.fetchImpl }),
    (error) => error instanceof CloudflareApiError
      && error.code === 'access-policy-verification-failed'
      && error.message.includes('Zero Trust')
      && error.message.includes('blocked-token') === false,
  )
  assert.equal(
    blocked.calls.some((call) => ['POST', 'PUT', 'PATCH'].includes(call.method)
      && (call.pathname.includes('cfd_tunnel') || call.pathname.includes('dns_records'))),
    false,
  )
})

test('cleanupCloudflare deletes single-host Access apps that carry PWA public overrides and neutral policy metadata', async () => {
  const overridesApp = {
    id: 'app-pwa', name: `EasyDSH ${HOST}`, type: 'self_hosted', domain: HOST,
    destinations: [{ type: 'public', uri: `https://${HOST}/`, overrides: pwaOverrides() }],
  }
  const neutralPolicy = {
    id: 'policy-pwa', name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'owner@example.com' } }],
    exclude: [], require: [], precedence: 1, ...neutralPolicyExtras,
  }
  const recorded = makeCleanupAccessFetch({ apps: [overridesApp] })
  const recordedResult = await cleanupCloudflare({ token: 'cleanup-pwa-token', hostname: HOST, managedAccessAppId: 'app-pwa', fetchImpl: recorded.fetchImpl })
  assert.equal(recordedResult.accessAppDeleted, true)
  assert.equal(recordedResult.accessAppSkipped, undefined)
  assert.deepEqual(recordedResult.errors, [])
  assert.equal(recorded.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-pwa'), true)

  const signature = makeCleanupAccessFetch({ apps: [overridesApp], policiesByApp: { 'app-pwa': [neutralPolicy] } })
  const signatureResult = await cleanupCloudflare({ token: 'cleanup-pwa-token', hostname: HOST, managedAccessAppId: '', fetchImpl: signature.fetchImpl })
  assert.equal(signatureResult.accessAppDeleted, true)
  assert.equal(signatureResult.accessAppSkipped, undefined)
  assert.deepEqual(signatureResult.errors, [])
  assert.equal(signature.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-pwa'), true)

  for (const variant of [{ approval_required: true }, { isolation_required: true }, { session_duration: '24h' }]) {
    const rejected = makeCleanupAccessFetch({ apps: [overridesApp], policiesByApp: { 'app-pwa': [{ ...neutralPolicy, ...variant }] } })
    const rejectedResult = await cleanupCloudflare({ token: 'cleanup-pwa-token', hostname: HOST, managedAccessAppId: '', fetchImpl: rejected.fetchImpl })
    assert.equal(rejectedResult.accessAppDeleted, false, JSON.stringify(variant))
    assert.equal(rejectedResult.accessAppSkipped, 'not-managed', JSON.stringify(variant))
    assert.equal(rejected.calls.some((call) => call.method === 'DELETE'), false, JSON.stringify(variant))
  }
})

test('provisionCloudflare writes PWA overrides into same-family legacy-prefix and renamed recorded Access apps', async () => {
  const appPath = (appId) => `/accounts/acct-1/access/apps/${appId}`

  // (1a) legacy-prefix app without a recorded id: identified by matching app/policy prefixes
  const legacy = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-legacy-prefix', uid: 'uid-app-legacy', aud: 'aud-legacy',
      created_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-02T00:00:00Z', self_hosted_domains: [HOST],
      name: `DSH-Remote ${HOST}`, domain: HOST, type: 'self_hosted',
      allowed_idps: [], eager_redirect_cookie_setting: true,
      destinations: [{ type: 'public', uri: `https://${HOST}/` }],
    }],
    policiesByApp: {
      'app-legacy-prefix': [{
        id: 'policy-legacy-prefix', name: 'DSH-Remote allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
        reusable: false, uid: 'uid-policy-legacy',
      }],
    },
  })
  const legacyResult = await provisionCloudflare({
    token: 'legacy-prefix-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: legacy.fetchImpl,
  })
  assert.equal(legacyResult.accessAppReused, true)
  assert.equal(legacyResult.accessAppManaged, true)
  assert.equal(legacyResult.accessPublicOverridesStatus, 'updated')
  assert.equal(legacyResult.accessPublicOverridesError, undefined)
  assert.equal(legacyResult.tunnelCreated, true)
  assert.equal(legacyResult.dnsRecordCreated, true)
  assert.deepEqual(
    legacy.calls
      .filter((call) => call.pathname.startsWith(appPath('app-legacy-prefix')))
      .map((call) => `${call.method} ${call.pathname.slice(appPath('').length)}`),
    [
      'GET app-legacy-prefix/policies',
      'GET app-legacy-prefix',
      'PUT app-legacy-prefix',
      'GET app-legacy-prefix/policies',
      'GET app-legacy-prefix',
    ],
  )
  const legacyPut = legacy.calls.find((call) => call.method === 'PUT' && call.pathname === appPath('app-legacy-prefix'))
  assert.ok(legacyPut, 'expected the legacy-prefix Access app PUT')
  assert.equal(legacyPut.headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  assert.equal(legacyPut.body.name, `DSH-Remote ${HOST}`)
  assert.equal(legacyPut.body.domain, HOST)
  assert.deepEqual(legacyPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  assert.deepEqual(legacyPut.body.policies, [{
    name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], precedence: 1,
  }])
  assert.equal(legacyPut.body.eager_redirect_cookie_setting, true)
  for (const field of ['id', 'uid', 'aud', 'created_at', 'updated_at', 'self_hosted_domains']) {
    assert.equal(Object.hasOwn(legacyPut.body, field), false, field)
  }
  assert.equal(legacy.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)

  // (1b) recorded app renamed away from the host suffix keeps its name and EasyDSH policy prefix
  const renamed = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-renamed', aud: 'aud-renamed', type: 'self_hosted', domain: HOST, name: 'Renamed Access App',
      destinations: [{ type: 'public', uri: `https://${HOST}/` }],
    }],
    policiesByApp: {
      'app-renamed': [{
        id: 'policy-renamed', name: 'EasyDSH allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const renamedResult = await provisionCloudflare({
    token: 'renamed-recorded-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'],
    managedAccessAppId: 'app-renamed', fetchImpl: renamed.fetchImpl,
  })
  assert.equal(renamedResult.accessAppReused, true)
  assert.equal(renamedResult.accessAppManaged, true)
  assert.equal(renamedResult.accessPublicOverridesStatus, 'updated')
  assert.equal(renamedResult.accessPublicOverridesError, undefined)
  const renamedPut = renamed.calls.find((call) => call.method === 'PUT' && call.pathname === appPath('app-renamed'))
  assert.ok(renamedPut, 'expected the renamed recorded Access app PUT')
  assert.equal(renamedPut.headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  assert.equal(renamedPut.body.name, 'Renamed Access App')
  assert.deepEqual(renamedPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  assert.deepEqual(renamedPut.body.policies, [{
    name: 'EasyDSH allow', decision: 'allow', include: [{ email: { email: 'alice@example.com' } }], precedence: 1,
  }])
  assert.equal(renamed.calls.some((call) => call.pathname.endsWith('/policies') && call.method !== 'GET'), false)

  // (1c) recorded legacy-prefix app with changed identities updates its policy first, then writes overrides
  const changed = makeProvisionAccessFetch({
    accessApps: [{
      id: 'app-recorded-legacy', aud: 'aud-recorded-legacy', type: 'self_hosted', domain: HOST,
      name: `DSH-Remote ${HOST}`, destinations: [{ type: 'public', uri: `https://${HOST}/` }],
    }],
    policiesByApp: {
      'app-recorded-legacy': [{
        id: 'policy-recorded-legacy', name: 'DSH-Remote allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const changedResult = await provisionCloudflare({
    token: 'changed-identities-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'],
    managedAccessAppId: 'app-recorded-legacy', fetchImpl: changed.fetchImpl,
  })
  assert.equal(changedResult.accessAppReused, true)
  assert.equal(changedResult.accessAppManaged, true)
  assert.equal(changedResult.accessPoliciesUpdated, true)
  assert.equal(changedResult.accessPublicOverridesStatus, 'updated')
  assert.equal(changedResult.accessPublicOverridesError, undefined)
  const policyUpdate = changed.calls.find((call) => call.method === 'PUT' && call.pathname === `${appPath('app-recorded-legacy')}/policies/policy-recorded-legacy`)
  assert.ok(policyUpdate, 'expected the policy update before the app PUT')
  assert.deepEqual(policyUpdate.body, {
    name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'bob@example.com' } }], precedence: 1,
  })
  const changedPut = changed.calls.find((call) => call.method === 'PUT' && call.pathname === appPath('app-recorded-legacy'))
  assert.ok(changedPut, 'expected the recorded legacy Access app PUT')
  assert.equal(changedPut.headers['api-version'], ACCESS_OVERRIDES_API_VERSION)
  assert.deepEqual(changedPut.body.policies, [{
    name: 'DSH-Remote allow', decision: 'allow', include: [{ email: { email: 'bob@example.com' } }], precedence: 1,
  }])
  assert.deepEqual(changedPut.body.destinations, [{ type: 'public', uri: HOST, overrides: pwaOverrides() }])
  const policyWriteIndex = changed.calls.indexOf(policyUpdate)
  const appWriteIndex = changed.calls.indexOf(changedPut)
  assert.equal(policyWriteIndex < appWriteIndex, true, 'expected the Allow policy update before the Access app PUT')
  assert.equal(changed.calls.some((call) => call.method === 'POST' && call.pathname.endsWith('/policies')), false)
})

test('cleanupCloudflare deletes legacy-prefix managed apps and skips mismatched or illegal prefixes', async () => {
  // (a) legacy-prefix app with a matching single-token policy prefix
  const legacy = makeCleanupAccessFetch({
    apps: [{
      id: 'app-legacy-prefix', name: `DSH-Remote ${HOST}`, type: 'self_hosted', domain: HOST,
      destinations: [{ type: 'public', uri: `https://${HOST}/`, overrides: pwaOverrides() }],
    }],
    policiesByApp: {
      'app-legacy-prefix': [{
        id: 'policy-legacy-prefix', name: 'DSH-Remote allow', decision: 'allow', reusable: false, uid: 'uid-policy-legacy',
        include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const deleted = await cleanupCloudflare({ token: 'cleanup-legacy-prefix-token', hostname: HOST, managedAccessAppId: '', fetchImpl: legacy.fetchImpl })
  assert.equal(deleted.accessAppDeleted, true)
  assert.equal(deleted.accessAppSkipped, undefined)
  assert.deepEqual(deleted.errors, [])
  assert.equal(legacy.calls.some((call) => call.method === 'DELETE' && call.pathname === '/accounts/acct-1/access/apps/app-legacy-prefix'), true)

  // (b) different app and policy prefixes are not a same-family managed app
  const mismatched = makeCleanupAccessFetch({
    apps: [{ id: 'app-other-tool', name: `OtherTool ${HOST}`, type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-other-tool': [{
        id: 'policy-mismatched', name: 'EasyDSH allow', decision: 'allow', reusable: false, uid: 'uid-policy-mismatched',
        include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const mismatchedResult = await cleanupCloudflare({ token: 'cleanup-mismatched-prefix-token', hostname: HOST, managedAccessAppId: '', fetchImpl: mismatched.fetchImpl })
  assert.equal(mismatchedResult.accessAppDeleted, false)
  assert.equal(mismatchedResult.accessAppSkipped, 'not-managed')
  assert.equal(mismatched.calls.some((call) => call.method === 'DELETE'), false)

  // (c) an app name without the host suffix is never inspected beyond its signature
  const unnamed = makeCleanupAccessFetch({
    apps: [{ id: 'app-shared-name', name: 'My Shared App', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-shared-name': [{
        id: 'policy-shared-name', name: 'My Shared App allow', decision: 'allow',
        include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const unnamedResult = await cleanupCloudflare({ token: 'cleanup-unnamed-suffix-token', hostname: HOST, managedAccessAppId: '', fetchImpl: unnamed.fetchImpl })
  assert.equal(unnamedResult.accessAppDeleted, false)
  assert.equal(unnamedResult.accessAppSkipped, 'not-managed')
  assert.equal(unnamed.calls.some((call) => call.method === 'DELETE'), false)
  assert.equal(unnamed.calls.some((call) => call.pathname.endsWith('/policies')), false)

  // (d) multi-word prefixes are outside the single-token prefix charset
  const multiWord = makeCleanupAccessFetch({
    apps: [{ id: 'app-multi-word', name: `My App for ${HOST}`, type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-multi-word': [{
        id: 'policy-multi-word', name: 'My App for allow', decision: 'allow',
        include: [{ email: { email: 'owner@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const multiWordResult = await cleanupCloudflare({ token: 'cleanup-multi-word-token', hostname: HOST, managedAccessAppId: '', fetchImpl: multiWord.fetchImpl })
  assert.equal(multiWordResult.accessAppDeleted, false)
  assert.equal(multiWordResult.accessAppSkipped, 'not-managed')
  assert.equal(multiWord.calls.some((call) => call.method === 'DELETE'), false)
  assert.equal(multiWord.calls.some((call) => call.pathname.endsWith('/policies')), false)
})

test('provisionCloudflare skips non-family or illegal-prefix Access apps without single-app writes', async () => {
  // (a) app/policy prefix mismatch keeps the app untouched even when the policy rules match
  const mismatched = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-other-tool', name: `OtherTool ${HOST}`, aud: 'aud-other-tool', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-other-tool': [{
        id: 'policy-other-tool', name: 'EasyDSH allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [], reusable: false,
      }],
    },
  })
  const mismatchedResult = await provisionCloudflare({
    token: 'provision-mismatched-prefix-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: mismatched.fetchImpl,
  })
  assert.equal(mismatchedResult.accessAppReused, true)
  assert.equal(mismatchedResult.accessAppManaged, false)
  assert.equal(mismatchedResult.accessPoliciesUnchanged, true)
  assert.equal(mismatchedResult.accessPublicOverridesStatus, 'skipped')
  assert.equal(mismatchedResult.accessPublicOverridesError, undefined)
  assert.equal(mismatched.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-other-tool'), false)
  assert.equal(
    mismatched.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method) && call.pathname.includes('/access/apps')),
    false,
  )

  // (b) a same-family policy that needs approval still rejects with access-policy-mismatch and zero writes
  const gated = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-gated', name: `DSH-Remote ${HOST}`, aud: 'aud-gated', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-gated': [{
        id: 'policy-gated', name: 'DSH-Remote allow', decision: 'allow', precedence: 1, approval_required: true,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  await assert.rejects(
    provisionCloudflare({
      token: 'provision-gated-policy-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'], fetchImpl: gated.fetchImpl,
    }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
  )
  assert.equal(gated.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-gated'), false)
  assert.equal(gated.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)), false)

  // (c) multi-word prefixes are outside the single-token prefix charset
  const multiWord = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-multi-word', name: `My App for ${HOST}`, aud: 'aud-multi-word', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-multi-word': [{
        id: 'policy-multi-word', name: 'My App for allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const multiWordResult = await provisionCloudflare({
    token: 'provision-multi-word-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'], fetchImpl: multiWord.fetchImpl,
  })
  assert.equal(multiWordResult.accessAppReused, true)
  assert.equal(multiWordResult.accessAppManaged, false)
  assert.equal(multiWordResult.accessPoliciesUnchanged, true)
  assert.equal(multiWordResult.accessPublicOverridesStatus, 'skipped')
  assert.equal(multiWord.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-multi-word'), false)
  assert.equal(
    multiWord.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method) && call.pathname.includes('/access/apps')),
    false,
  )

  // (d) a stale recorded id never claims a same-family app; matching rules leave it skipped with zero single-app writes
  const staleMatched = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-current', name: `EasyDSH ${HOST}`, aud: 'aud-current', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-current': [{
        id: 'policy-current', name: 'EasyDSH allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  const staleMatchedResult = await provisionCloudflare({
    token: 'stale-recorded-matched-token', hostname: HOST, service: SERVICE, identities: ['alice@example.com'],
    managedAccessAppId: 'app-old', fetchImpl: staleMatched.fetchImpl,
  })
  assert.equal(staleMatchedResult.accessAppReused, true)
  assert.equal(staleMatchedResult.accessAppManaged, false)
  assert.equal(staleMatchedResult.accessPoliciesUnchanged, true)
  assert.equal(staleMatchedResult.accessPublicOverridesStatus, 'skipped')
  assert.equal(staleMatchedResult.accessPublicOverridesError, undefined)
  assert.equal(staleMatched.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-current'), false)
  assert.equal(
    staleMatched.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method) && call.pathname.includes('/access/apps')),
    false,
  )

  // (e) a stale recorded id with differing rules keeps the access-policy-mismatch rejection and zero writes
  const staleMismatch = makeProvisionAccessFetch({
    accessApps: [{ id: 'app-current', name: `EasyDSH ${HOST}`, aud: 'aud-current', type: 'self_hosted', domain: HOST }],
    policiesByApp: {
      'app-current': [{
        id: 'policy-current', name: 'EasyDSH allow', decision: 'allow', precedence: 1,
        include: [{ email: { email: 'alice@example.com' } }], exclude: [], require: [],
      }],
    },
  })
  await assert.rejects(
    provisionCloudflare({
      token: 'stale-recorded-mismatch-token', hostname: HOST, service: SERVICE, identities: ['bob@example.com'],
      managedAccessAppId: 'app-old', fetchImpl: staleMismatch.fetchImpl,
    }),
    (error) => error instanceof CloudflareApiError && error.code === 'access-policy-mismatch',
  )
  assert.equal(staleMismatch.calls.some((call) => call.pathname === '/accounts/acct-1/access/apps/app-current'), false)
  assert.equal(
    staleMismatch.calls.some((call) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(call.method)
      && (call.pathname.includes('/access/apps') || call.pathname.includes('cfd_tunnel') || call.pathname.includes('dns_records'))),
    false,
  )
})
