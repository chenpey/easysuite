import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import http from 'node:http'
import { apply } from '../src/index.js'
import { createCloudflareFakeApi } from '../test-support/cloudflare-fake-api.mjs'
const HOST = 'dsh.example.com'
const STALE_SERVICE = 'http://127.0.0.1:57640'
const API_TOKEN = 'api-ingress-test-token'
const TUNNEL_TOKEN = 'unit-apply-ingress-token'
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }
function config(overrides = {}) {
  return {
    enabled: true,
    publicHostname: HOST,
    teamDomain: 'https://team.cloudflareaccess.com',
    audience: 'aud-1',
    allowedIdentities: ['you@example.com'],
    clockSkewSeconds: 30,
    ...overrides,
  }
}
async function createApplyFixture({ apiToken = API_TOKEN, cloudflare, rejectApiTokenRead = false } = {}) {
  const server = http.createServer((req, res) => { res.writeHead(401); res.end() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const events = []
  const logs = []
  const disposers = []
  const fixture = { origin, events, logs, spawnSpec: undefined, cleanup: undefined }
  fixture.ctx = {
    logger: {
      info(...args) { logs.push(args.map(String).join(' ')) },
      warn(...args) { logs.push(args.map(String).join(' ')) },
    },
    webServer: { protocol: 'http:', getOrigin: () => origin },
    credentials: {
      async resolve(ref) {
        if (ref === 'CLOUDFLARE_TUNNEL_TOKEN') return { value: TUNNEL_TOKEN }
        if (ref === 'CLOUDFLARE_API_TOKEN') {
          if (rejectApiTokenRead) throw new Error('API token must not be read in local mode')
          return typeof apiToken === 'string' && apiToken.trim() !== '' ? { value: apiToken } : undefined
        }
        return undefined
      },
    },
    effect(callback) { disposers.push(callback()); return () => Promise.resolve() },
    subprocess: {
      async resolveExecutable() { return '/fake/cloudflared' },
      spawn(spec) {
        fixture.spawnSpec = spec
        events.push('spawn')
        let exited = false
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        return {
          stdout: null,
          stderr: null,
          done,
          terminate() {
            if (exited) return
            exited = true
            resolveDone({ exitCode: null, signal: 'SIGTERM' })
          },
          async waitForExit() { return exited },
        }
      },
    },
    connection: {
      authentication: { register() { return () => {} } },
      createPeer() { throw new Error('unused') },
    },
    on() {},
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url)
    if (href === 'https://team.cloudflareaccess.com/cdn-cgi/access/certs') {
      return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ keys: [jwk] }) } }
    }
    if (href.startsWith('https://api.cloudflare.com/client/v4/')) {
      if (cloudflare === undefined) throw new Error(`unexpected Cloudflare API call: ${href}`)
      return cloudflare(url, init, fixture)
    }
    throw new Error(`unexpected fetch: ${href}`)
  }
  fixture.cleanup = async () => {
    globalThis.fetch = originalFetch
    for (const dispose of disposers.splice(0)) await dispose?.()
    await new Promise((resolve) => server.close(resolve))
  }
  return fixture
}
async function waitForSpawn(fixture) {
  for (let attempt = 0; attempt < 200 && fixture.spawnSpec === undefined; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(fixture.spawnSpec, 'cloudflared should be spawned')
}
test('token-mode activation syncs ingress to the current origin before spawning cloudflared', async () => {
  let putBody
  const api = createCloudflareFakeApi({
    tunnels: [{ id: 'tunnel-1', name: 'easydsh', config_src: 'cloudflare' }],
    tunnelConfig: {
      'warp-routing': { enabled: true },
      ingress: [
        { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
        { hostname: HOST, service: STALE_SERVICE, originRequest: { keepAliveTimeout: 90 } },
        { service: 'http_status:404' },
      ],
    },
    onRequest(call) {
      if (call.method === 'PUT' && call.pathname === '/accounts/acct-1/cfd_tunnel/tunnel-1/configurations') {
        putBody = call.body
        fixture.events.push('ingress-put')
      }
    },
  })
  const fixture = await createApplyFixture({
    cloudflare: api.fetchImpl,
  })
  try {
    await apply(fixture.ctx, config())
    await waitForSpawn(fixture)
    const putAt = fixture.events.indexOf('ingress-put')
    assert.ok(putAt >= 0, 'the ingress must be updated')
    assert.ok(fixture.events.indexOf('spawn') > putAt, 'cloudflared must start only after the ingress sync')
    assert.equal(putBody.config['warp-routing'].enabled, true)
    assert.deepEqual(putBody.config.ingress, [
      { hostname: 'other.example.com', service: 'http://127.0.0.1:9999' },
      { hostname: HOST, service: fixture.origin, originRequest: { keepAliveTimeout: 90 } },
      { service: 'http_status:404' },
    ])
    assert.equal(fixture.logs.some((line) => line.includes('自动同步 Tunnel ingress 失败')), false)
  } finally {
    await fixture.cleanup()
  }
})
test('token-mode activation warns and still starts cloudflared when API setup is unavailable', async () => {
  const cases = [
    {
      apiToken: null,
      cloudflare: createCloudflareFakeApi().fetchImpl,
      expected: '未配置 Cloudflare API Token',
    },
    {
      cloudflare: createCloudflareFakeApi({
        overrides: {
          'GET /zones': { status: 403, errors: [{ code: 10000, message: 'Authentication error' }] },
        },
      }).fetchImpl,
      expected: '自动同步 Tunnel ingress 失败',
    },
    {
      cloudflare: createCloudflareFakeApi({ tunnels: [] }).fetchImpl,
      expected: '未找到一键配置创建的 Tunnel',
    },
  ]
  for (const item of cases) {
    const fixture = await createApplyFixture(item)
    try {
      await apply(fixture.ctx, config())
      await waitForSpawn(fixture)
      assert.ok(fixture.logs.some((line) => line.includes(item.expected)), item.expected)
      assert.equal(fixture.events.includes('ingress-put'), false)
      const logs = fixture.logs.join('\n')
      assert.equal(logs.includes(API_TOKEN), false)
      assert.equal(logs.includes(TUNNEL_TOKEN), false)
    } finally {
      await fixture.cleanup()
    }
  }
})
