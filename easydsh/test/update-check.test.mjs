import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { handleApi } from '../src/admin.js'
import {
  compareVersions,
  createPackageUpdatesChecker,
  createUpdateChecker,
  packageManifestUrl,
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

test('packageManifestUrl maps owned pnpm git specs to raw GitHub package.json URLs and fails closed otherwise', () => {
  // The easysuite spec in the profile derives exactly the EasyDSH manifest URL.
  assert.equal(packageManifestUrl('github:chenpey/easysuite#main&path:/easydsh'), UPDATE_MANIFEST_URL)
  assert.equal(packageManifestUrl('github:chenpey/easydev'), 'https://raw.githubusercontent.com/chenpey/easydev/HEAD/package.json')
  assert.equal(packageManifestUrl('github:chenpey/easydev#main'), 'https://raw.githubusercontent.com/chenpey/easydev/main/package.json')
  // `&` params may arrive in any order and `path:` may omit the leading slash.
  assert.equal(packageManifestUrl('github:chenpey/easysuite#path:/easydsh&main'), UPDATE_MANIFEST_URL)
  assert.equal(packageManifestUrl('github:chenpey/easysuite#main&path:easydsh'), UPDATE_MANIFEST_URL)
  assert.equal(packageManifestUrl('github:chenpey/mono#v1.2.3&path:/packages/pkg-a'),
    'https://raw.githubusercontent.com/chenpey/mono/v1.2.3/packages/pkg-a/package.json')
  for (const spec of [
    null,
    undefined,
    7,
    '',
    '^1.0.0',
    'github:',
    'github:chenpey',
    'github:chenpey/',
    'github:chenpey/easysuite/extra',
    'github:other/easysuite#main&path:/easydsh',
    'github:chenpey/../etc#main',
    'github:chenpey/easysuite#../main',
    'github:chenpey/easysuite#main&path:/../etc',
    'github:chenpey/easysuite#main&path:/',
    'github:chenpey/easysuite#main&path://easydsh',
    'github:chenpey/easysuite#main&path:/./easydsh',
    'github:chenpey/easysuite#',
    'github:chenpey/easysuite#main#extra',
    'github:chenpey/easysuite#main&',
    'github:chenpey/easysuite#&main',
    'github:chenpey/easysuite#main&path:/easydsh&path:/other',
    'github:chenpey/easysuite#main&also',
    'github:chenpey/easysuite#feature/x',
    'github:chenpey/easysuite#ma in',
    'github:chenpey/easy suite',
    'github:chenpey/easysuite#main?x=1',
    'github:chenpey/easysuite#main&foo=bar',
    'github:chenpey/easydev\\..\\etc',
    'git+https://github.com/chenpey/easydev',
  ]) {
    assert.equal(packageManifestUrl(spec), null, `rejects ${String(spec)}`)
  }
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

test('createPackageUpdatesChecker reports newer, equal and older manifests per package', async () => {
  const packages = [
    { name: 'easydsh', version: '0.12.2', spec: 'github:chenpey/easysuite#main&path:/easydsh', updatable: true },
    { name: 'easydev', version: '0.43.0', spec: 'github:chenpey/easydev', updatable: true },
    { name: 'older', version: '2.0.0', spec: 'github:chenpey/older#main', updatable: true },
  ]
  const versions = {
    [UPDATE_MANIFEST_URL]: '0.13.0',
    'https://raw.githubusercontent.com/chenpey/easydev/HEAD/package.json': '0.43.0',
    'https://raw.githubusercontent.com/chenpey/older/main/package.json': '1.9.9',
  }
  const fetches = []
  const checker = createPackageUpdatesChecker({
    now: () => 42,
    fetch: async (url) => { fetches.push(url); return manifestResponse(versions[url]) },
  })
  const result = await checker.check({ packages })
  assert.equal(result.checkedAt, 42)
  assert.deepEqual(result.packages, [
    { name: 'easydsh', latest: '0.13.0', hasUpdate: true },
    { name: 'easydev', latest: '0.43.0', hasUpdate: false },
    { name: 'older', latest: '1.9.9', hasUpdate: false },
  ])
  assert.deepEqual([...fetches].sort(), Object.keys(versions).sort(), 'one manifest request per package')
})

test('createPackageUpdatesChecker degrades every per-package failure silently and never throws', async () => {
  const packages = [
    { name: 'http-error', version: '1.0.0', spec: 'github:chenpey/http-error#main', updatable: true },
    { name: 'non-json', version: '1.0.0', spec: 'github:chenpey/non-json#main', updatable: true },
    { name: 'missing', version: '1.0.0', spec: 'github:chenpey/missing#main', updatable: true },
    { name: 'invalid', version: '1.0.0', spec: 'github:chenpey/invalid#main', updatable: true },
    { name: 'throws', version: '1.0.0', spec: 'github:chenpey/throws#main', updatable: true },
    { name: 'bad-spec', version: '1.0.0', spec: '^1.0.0', updatable: true },
    { name: 'no-version', version: null, spec: 'github:chenpey/no-version#main', updatable: false },
  ]
  const responses = {
    'https://raw.githubusercontent.com/chenpey/http-error/main/package.json': async () => ({ ok: false, status: 500 }),
    'https://raw.githubusercontent.com/chenpey/non-json/main/package.json': async () => ({ ok: true, status: 200, async json() { throw new SyntaxError('not json') } }),
    'https://raw.githubusercontent.com/chenpey/missing/main/package.json': async () => ({ ok: true, status: 200, async json() { return {} } }),
    'https://raw.githubusercontent.com/chenpey/invalid/main/package.json': async () => manifestResponse('next'),
    'https://raw.githubusercontent.com/chenpey/throws/main/package.json': async () => { throw new Error('offline') },
    // A readable manifest cannot be mapped to an update when the installed
    // version is unreadable: latest is still reported, hasUpdate stays false.
    'https://raw.githubusercontent.com/chenpey/no-version/main/package.json': async () => manifestResponse('0.5.0'),
  }
  const fetched = []
  const checker = createPackageUpdatesChecker({
    now: () => 7,
    fetch: async (url) => {
      fetched.push(url)
      if (!Object.hasOwn(responses, url)) throw new Error(`unexpected request: ${url}`)
      return responses[url]()
    },
  })
  const result = await checker.check({ packages })
  assert.equal(result.checkedAt, 7)
  assert.equal(fetched.includes('https://raw.githubusercontent.com/chenpey/bad-spec'), false)
  assert.equal(fetched.some((url) => url.includes('bad-spec')), false, 'an unmappable spec never reaches the network')
  assert.equal(fetched.length, 6)
  assert.deepEqual(result.packages.map((pkg) => pkg.name), packages.map((pkg) => pkg.name))
  for (const entry of result.packages.slice(0, 6)) {
    assert.equal(entry.latest, null, entry.name)
    assert.equal(entry.hasUpdate, false, entry.name)
    assert.equal(typeof entry.error, 'string', entry.name)
    assert.ok(entry.error.length > 0 && entry.error.length <= 200, entry.name)
  }
  const noVersion = result.packages[6]
  assert.equal(noVersion.name, 'no-version')
  assert.equal(noVersion.latest, '0.5.0')
  assert.equal(noVersion.hasUpdate, false)
  assert.equal(typeof noVersion.error, 'string')
  // Malformed input degrades to an empty answer instead of throwing.
  const malformed = createPackageUpdatesChecker({
    now: () => 9,
    fetch: async () => { throw new Error('must not fetch') },
  })
  assert.deepEqual(await malformed.check({ packages: 'bad' }), { checkedAt: 9, packages: [] })
  assert.deepEqual(await malformed.check(), { checkedAt: 9, packages: [] })
})

test('createPackageUpdatesChecker caches success and failure for the TTL, honors refresh and a changed package list', async () => {
  const clock = fixedClock(1_000)
  let fetches = 0
  const packages = [
    { name: 'easydsh', version: '0.12.2', spec: 'github:chenpey/easysuite#main&path:/easydsh', updatable: true },
    { name: 'easydev', version: '0.43.0', spec: 'github:chenpey/easydev', updatable: true },
  ]
  const checker = createPackageUpdatesChecker({
    ttlMs: 60_000,
    now: clock.now,
    fetch: async (url) => {
      fetches += 1
      // The easysuite manifest fails, the easydev manifest succeeds: both
      // outcomes are cached alike.
      if (url === UPDATE_MANIFEST_URL) return { ok: false, status: 500 }
      return manifestResponse('0.44.0')
    },
  })
  const first = await checker.check({ packages })
  assert.equal(fetches, 2)
  assert.equal(first.packages[0].latest, null)
  assert.equal(typeof first.packages[0].error, 'string')
  assert.deepEqual(first.packages[1], { name: 'easydev', latest: '0.44.0', hasUpdate: true })
  clock.advance(59_000)
  const cached = await checker.check({ packages })
  assert.deepEqual(cached, first, 'success and failure stay cached inside the TTL')
  assert.equal(fetches, 2)
  const refreshed = await checker.check({ packages, refresh: true })
  assert.equal(fetches, 4, 'refresh bypasses the cache')
  assert.equal(refreshed.checkedAt, 60_000)
  clock.advance(61_000)
  await checker.check({ packages })
  assert.equal(fetches, 6, 'the TTL re-asks GitHub for every package')
  // A changed package list never reuses the cached answer.
  const changed = [...packages, { name: 'extra', version: '1.0.0', spec: 'github:chenpey/extra#main', updatable: true }]
  const afterChange = await checker.check({ packages: changed })
  assert.equal(fetches, 9)
  assert.equal(afterChange.packages.length, 3)
})

test('the package-updates API is owner-only, GET-only, cached at module scope and served by dist', async () => {
  const owner = { principal: { kind: 'owner' } }
  const virtualDir = '/virtual/package-updates-profile'
  const files = new Map([
    [join(virtualDir, 'package.json'), JSON.stringify({
      dependencies: {
        easydsh: 'github:chenpey/easysuite#main&path:/easydsh',
        easydev: 'github:chenpey/easydev',
      },
    })],
    [join(virtualDir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.12.2' })],
    [join(virtualDir, 'node_modules', 'easydev', 'package.json'), JSON.stringify({ name: 'easydev', version: '0.43.0' })],
  ])
  const options = {
    profileDir: virtualDir,
    exists: (file) => files.has(file),
    readFile: (file) => {
      if (!files.has(file)) throw new Error('ENOENT')
      return files.get(file)
    },
  }
  const request = (method = 'GET') => ({ url: '/easydsh/api/package-updates', method, headers: {} })

  const forbiddenRes = apiResponse()
  await handleApi(undefined, request(), forbiddenRes, { principal: { kind: 'share-viewer' } }, options)
  assert.equal(forbiddenRes.status, 403)
  assert.equal(JSON.parse(forbiddenRes.body).code, 'owner-only')

  const wrongMethodRes = apiResponse()
  await handleApi(undefined, request('POST'), wrongMethodRes, owner, options)
  assert.equal(wrongMethodRes.status, 405)
  assert.equal(wrongMethodRes.headers.allow, 'GET')
  assert.equal(JSON.parse(wrongMethodRes.body).code, 'method-not-allowed')

  const originalFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => {
    fetched.push(url)
    if (url === UPDATE_MANIFEST_URL) return manifestResponse('0.13.0')
    assert.equal(url, 'https://raw.githubusercontent.com/chenpey/easydev/HEAD/package.json')
    return manifestResponse('0.44.0')
  }
  try {
    const firstRes = apiResponse()
    await handleApi(undefined, request(), firstRes, owner, options)
    assert.equal(firstRes.status, 200)
    const first = JSON.parse(firstRes.body)
    assert.deepEqual(first, {
      ok: true,
      checkedAt: first.checkedAt,
      packages: [
        { name: 'easydev', latest: '0.44.0', hasUpdate: true },
        { name: 'easydsh', latest: '0.13.0', hasUpdate: true },
      ],
    })
    assert.equal(typeof first.checkedAt, 'number')
    assert.equal(firstRes.body.includes(virtualDir), false, 'the endpoint never returns a path')
    const secondRes = apiResponse()
    await handleApi(undefined, request(), secondRes, owner, options)
    assert.deepEqual(JSON.parse(secondRes.body), first)
    assert.equal(fetched.length, 2, 'the module-level checker must reuse its cached answer between requests')
  } finally {
    globalThis.fetch = originalFetch
  }

  const dist = await import('../dist/admin.js')
  const distFiles = new Map([
    ['/virtual/dist-packages/package.json', JSON.stringify({
      dependencies: { easydsh: 'github:chenpey/easysuite#main&path:/easydsh' },
    })],
    ['/virtual/dist-packages/node_modules/easydsh/package.json', JSON.stringify({ name: 'easydsh', version: '0.12.2' })],
  ])
  const distOptions = {
    profileDir: '/virtual/dist-packages',
    exists: (file) => distFiles.has(file),
    readFile: (file) => {
      if (!distFiles.has(file)) throw new Error('ENOENT')
      return distFiles.get(file)
    },
  }
  const distOriginalFetch = globalThis.fetch
  let distFetches = 0
  globalThis.fetch = async (url) => {
    assert.equal(url, UPDATE_MANIFEST_URL)
    distFetches += 1
    return manifestResponse('0.13.0')
  }
  try {
    const res = apiResponse()
    await dist.handleApi(undefined, request(), res, owner, distOptions)
    assert.equal(res.status, 200)
    const payload = JSON.parse(res.body)
    assert.equal(payload.ok, true)
    assert.deepEqual(payload.packages, [{ name: 'easydsh', latest: '0.13.0', hasUpdate: true }])
    const cachedRes = apiResponse()
    await dist.handleApi(undefined, request(), cachedRes, owner, distOptions)
    assert.deepEqual(JSON.parse(cachedRes.body), payload)
    assert.equal(distFetches, 1, 'the bundled dist admin keeps its own module-scope cache')
  } finally {
    globalThis.fetch = distOriginalFetch
  }
})

test('the update API is owner-only, GET-only and caches across requests at module scope', async () => {
  const owner = { principal: { kind: 'owner' } }
  const forbiddenRes = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, forbiddenRes, { principal: { kind: 'share-viewer' } })
  assert.equal(forbiddenRes.status, 403)
  assert.equal(JSON.parse(forbiddenRes.body).code, 'owner-only')

  const wrongMethodRes = apiResponse()
  await handleApi(undefined, { url: '/easydsh/api/update', method: 'POST', headers: {} }, wrongMethodRes, owner)
  assert.equal(wrongMethodRes.status, 405)
  assert.equal(wrongMethodRes.headers.allow, 'GET')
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
