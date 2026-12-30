import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { handleApi } from '../src/admin.js'
import {
  compareVersions,
  createUpdateChecker,
  UPDATE_MANIFEST_URL,
} from '../src/update-check.js'

const PACKAGE_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version

function apiResponse() {
  return {
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(text) { this.body = text },
  }
}

function manifestResponse(version) {
  return { ok: true, status: 200, async json() { return { version } } }
}

function fixedClock(start = 1_000) {
  let tick = start
  return {
    now: () => tick,
    advance(ms) { tick += ms },
  }
}

test('compareVersions orders release triples numerically and prereleases below their release', () => {
  assert.equal(compareVersions('0.10.9', '0.10.8'), 1)
  assert.equal(compareVersions('0.10.8', '0.10.9'), -1)
  assert.equal(compareVersions('0.11.0', '0.10.9'), 1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.10.8', '0.10.8'), 0)
  assert.equal(compareVersions('0.11.0-rc.1', '0.11.0'), -1)
  assert.equal(compareVersions('0.11.0', '0.11.0-rc.1'), 1)
  assert.equal(compareVersions('0.11.0-rc.1', '0.11.0-beta.1'), 1)
  assert.equal(compareVersions('0.11.0-beta.1', '0.11.0-rc.1'), -1)
  assert.equal(compareVersions('0.11.0-rc.1', '0.11.0-rc.1'), 0)
  for (const bad of ['', '1.2', 'v0.10.8', '0.10.8.1', '0.10.x', '  ', null, 7]) {
    assert.throws(() => compareVersions(bad, '0.10.8'), TypeError, `invalid left: ${String(bad)}`)
    assert.throws(() => compareVersions('0.10.8', bad), TypeError, `invalid right: ${String(bad)}`)
  }
})

test('UPDATE_MANIFEST_URL points at easydsh/package.json on the main branch', () => {
  assert.equal(UPDATE_MANIFEST_URL, 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json')
})

test('createUpdateChecker reports newer, equal and older manifests over injected boundaries', async () => {
  const newer = createUpdateChecker({ readLocalVersion: () => '0.10.8', now: () => 42, fetch: async () => manifestResponse('0.11.0') })
  assert.deepEqual(await newer.check(), { current: '0.10.8', latest: '0.11.0', hasUpdate: true, checkedAt: 42 })
  const same = createUpdateChecker({ readLocalVersion: () => '0.10.8', fetch: async () => manifestResponse('0.10.8') })
  assert.equal((await same.check()).hasUpdate, false)
  const older = createUpdateChecker({ readLocalVersion: () => '0.10.8', fetch: async () => manifestResponse('0.10.7') })
  const olderResult = await older.check()
  assert.equal(olderResult.hasUpdate, false)
  assert.equal(olderResult.latest, '0.10.7')
  assert.equal(olderResult.error, undefined)
})

test('createUpdateChecker caches within the TTL, re-fetches after it, and refresh bypasses the cache', async () => {
  const clock = fixedClock(1_000)
  let fetches = 0
  const checker = createUpdateChecker({
    ttlMs: 600_000,
    now: clock.now,
    readLocalVersion: () => '0.10.8',
    fetch: async () => { fetches += 1; return manifestResponse('0.11.0') },
  })
  const first = await checker.check()
  assert.equal(fetches, 1)
  assert.equal(first.latest, '0.11.0')
  clock.advance(300_000)
  const cached = await checker.check()
  assert.equal(fetches, 1)
  assert.deepEqual(cached, first)
  const refreshed = await checker.check({ refresh: true })
  assert.equal(fetches, 2)
  assert.equal(refreshed.checkedAt, 301_000)
  clock.advance(600_000)
  await checker.check()
  assert.equal(fetches, 3)
})

test('successful and failed checks are both cached for the TTL and re-fetched after it', async () => {
  const scenarios = [
    { name: 'success', fetch: async () => manifestResponse('0.11.0') },
    { name: 'failure', fetch: async () => ({ ok: false, status: 500 }) },
  ]
  for (const scenario of scenarios) {
    const clock = fixedClock(1_000)
    let fetches = 0
    const checker = createUpdateChecker({
      ttlMs: 60_000,
      now: clock.now,
      readLocalVersion: () => '0.10.8',
      fetch: async () => { fetches += 1; return scenario.fetch() },
    })
    const first = await checker.check()
    assert.equal(fetches, 1, scenario.name)
    if (scenario.name === 'failure') assert.equal(typeof first.error, 'string')
    else assert.equal(first.latest, '0.11.0')
    clock.advance(59_000)
    assert.deepEqual(await checker.check(), first, `${scenario.name}: stays cached inside the TTL`)
    assert.equal(fetches, 1, scenario.name)
    clock.advance(2_000)
    const retried = await checker.check()
    assert.equal(fetches, 2, `${scenario.name}: re-fetches once the TTL has passed`)
    assert.equal(retried.checkedAt, 62_000, scenario.name)
    clock.advance(1_000)
    const refreshed = await checker.check({ refresh: true })
    assert.equal(fetches, 3, `${scenario.name}: refresh bypasses the cache`)
    assert.equal(refreshed.checkedAt, 63_000, scenario.name)
  }
})

test('the default TTL is one minute for both successful and failed checks', async () => {
  const scenarios = [
    { name: 'success', fetch: async () => manifestResponse('0.11.0') },
    { name: 'failure', fetch: async () => { throw new Error('offline') } },
  ]
  for (const scenario of scenarios) {
    const clock = fixedClock(1_000)
    let fetches = 0
    const checker = createUpdateChecker({
      now: clock.now,
      readLocalVersion: () => '0.10.8',
      fetch: async () => { fetches += 1; return scenario.fetch() },
    })
    const first = await checker.check()
    assert.equal(fetches, 1, scenario.name)
    clock.advance(59_000)
    assert.deepEqual(await checker.check(), first, `${scenario.name}: the default TTL caches for under a minute`)
    assert.equal(fetches, 1, scenario.name)
    clock.advance(2_000)
    const retried = await checker.check()
    assert.equal(fetches, 2, `${scenario.name}: the default TTL expires after about a minute`)
    assert.equal(retried.checkedAt, 62_000, scenario.name)
  }
})

test('createUpdateChecker degrades every failure to a cached, non-throwing silent answer', async () => {
  const scenarios = [
    { name: 'HTTP 500', fetch: async () => ({ ok: false, status: 500 }) },
    { name: 'non-JSON body', fetch: async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('not json') } }) },
    { name: 'missing version', fetch: async () => ({ ok: true, status: 200, async json() { return {} } }) },
    { name: 'invalid version', fetch: async () => manifestResponse('next') },
    { name: 'fetch rejects', fetch: async () => { throw new Error('offline') } },
  ]
  for (const scenario of scenarios) {
    let fetches = 0
    const checker = createUpdateChecker({
      now: () => 7,
      readLocalVersion: () => '0.10.8',
      fetch: async (...args) => { fetches += 1; return scenario.fetch(...args) },
    })
    const result = await checker.check()
    assert.equal(result.current, '0.10.8', scenario.name)
    assert.equal(result.latest, null, scenario.name)
    assert.equal(result.hasUpdate, false, scenario.name)
    assert.equal(result.checkedAt, 7, scenario.name)
    assert.equal(typeof result.error, 'string', scenario.name)
    assert.ok(result.error.length > 0 && result.error.length <= 200, scenario.name)
    const cached = await checker.check()
    assert.equal(fetches, 1, `${scenario.name} failure result must be cached`)
    assert.deepEqual(cached, result, scenario.name)
  }
  let localReads = 0
  const brokenLocal = createUpdateChecker({
    now: () => 9,
    fetch: async () => { throw new Error('must not fetch when the local version is unreadable') },
    readLocalVersion: () => { localReads += 1; throw new Error('package.json is unreadable') },
  })
  const broken = await brokenLocal.check()
  assert.equal(broken.current, '')
  assert.equal(broken.latest, null)
  assert.equal(broken.hasUpdate, false)
  assert.equal(broken.checkedAt, 9)
  assert.match(broken.error, /package\.json/)
  await brokenLocal.check()
  assert.equal(localReads, 1, 'local read failure is cached too')
})

test('the default readLocalVersion reads the installed easydsh package version', async () => {
  const checker = createUpdateChecker({ fetch: async () => manifestResponse('999.0.0') })
  const result = await checker.check()
  assert.equal(result.current, PACKAGE_VERSION)
  assert.equal(result.latest, '999.0.0')
  assert.equal(result.hasUpdate, true)
})

test('the update API is owner-only, supports GET and POST, and caches GET across requests at module scope', async () => {
  const owner = { principal: { kind: 'owner' } }
  const forbiddenRes = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, forbiddenRes, { principal: { kind: 'share-viewer' } })
  assert.equal(forbiddenRes.status, 403)
  assert.equal(JSON.parse(forbiddenRes.body).code, 'owner-only')

  const wrongMethodRes = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/update', method: 'DELETE', headers: {} }, wrongMethodRes, owner)
  assert.equal(wrongMethodRes.status, 405)
  assert.equal(wrongMethodRes.headers.allow, 'GET, POST')
  assert.equal(JSON.parse(wrongMethodRes.body).code, 'method-not-allowed')

  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async (url) => {
    assert.equal(url, UPDATE_MANIFEST_URL)
    fetches += 1
    return manifestResponse('999.0.0')
  }
  try {
    const firstRes = apiResponse()
    await handleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, firstRes, owner)
    assert.equal(firstRes.status, 200)
    const first = JSON.parse(firstRes.body)
    assert.equal(first.ok, true)
    assert.equal(first.hasUpdate, true)
    assert.equal(first.latest, '999.0.0')
    assert.equal(first.current, PACKAGE_VERSION)
    assert.equal(typeof first.checkedAt, 'number')
    const secondRes = apiResponse()
    await handleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, secondRes, owner)
    assert.equal(secondRes.status, 200)
    assert.deepEqual(JSON.parse(secondRes.body), first)
    assert.equal(fetches, 1, 'the module-level checker must reuse its cached answer between requests')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the bundled dist admin resolves ../package.json from dist and serves /update', async () => {
  const { handleApi: distHandleApi } = await import('../dist/admin.js')
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async () => { fetches += 1; return manifestResponse('999.0.0') }
  try {
    const res = apiResponse()
    await distHandleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, res, { principal: { kind: 'owner' } })
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.equal(payload.current, PACKAGE_VERSION)
    assert.equal(payload.latest, '999.0.0')
    assert.equal(payload.hasUpdate, true)
    assert.equal(fetches, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
