import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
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

test('createUpdateChecker reports newer, equal and older manifests over injected boundaries', async () => {
  const versions = { readInstalledVersion: () => '0.10.8', readRunningVersion: () => '0.10.8' }
  const newer = createUpdateChecker({ ...versions, now: () => 42, fetch: async () => manifestResponse('0.11.0') })
  assert.deepEqual(await newer.check(), { current: '0.10.8', installed: '0.10.8', latest: '0.11.0', hasUpdate: true, restartRequired: false, checkedAt: 42 })
  const same = createUpdateChecker({ ...versions, fetch: async () => manifestResponse('0.10.8') })
  const sameResult = await same.check()
  assert.equal(sameResult.hasUpdate, false)
  assert.equal(sameResult.restartRequired, false)
  const older = createUpdateChecker({ ...versions, fetch: async () => manifestResponse('0.10.7') })
  const olderResult = await older.check()
  assert.equal(olderResult.hasUpdate, false)
  assert.equal(olderResult.latest, '0.10.7')
  assert.equal(olderResult.error, undefined)
})

test('createUpdateChecker separates the running version from the installed version and flags a pending restart', async () => {
  // Running 0.15.2 with 0.15.3 already on disk and upstream: nothing left to download, restart pending.
  const restartOnly = createUpdateChecker({
    now: () => 11,
    readInstalledVersion: () => '0.15.3',
    readRunningVersion: () => '0.15.2',
    fetch: async () => manifestResponse('0.15.3'),
  })
  assert.deepEqual(await restartOnly.check(), {
    current: '0.15.2',
    installed: '0.15.3',
    latest: '0.15.3',
    hasUpdate: false,
    restartRequired: true,
    checkedAt: 11,
  })

  // Running 0.15.2, disk 0.15.3, upstream 0.15.4: both a pending restart and a newer download.
  const restartAndUpdate = createUpdateChecker({
    now: () => 12,
    readInstalledVersion: () => '0.15.3',
    readRunningVersion: () => '0.15.2',
    fetch: async () => manifestResponse('0.15.4'),
  })
  assert.deepEqual(await restartAndUpdate.check(), {
    current: '0.15.2',
    installed: '0.15.3',
    latest: '0.15.4',
    hasUpdate: true,
    restartRequired: true,
    checkedAt: 12,
  })

  // Offline or a failing upstream keeps the local versions so the restart is still surfaced.
  for (const [label, fetch] of [
    ['offline', async () => { throw new Error('offline') }],
    ['HTTP 500', async () => ({ ok: false, status: 500 })],
  ]) {
    const offline = createUpdateChecker({
      now: () => 13,
      readInstalledVersion: () => '0.15.3',
      readRunningVersion: () => '0.15.2',
      fetch,
    })
    const result = await offline.check()
    assert.equal(result.current, '0.15.2', label)
    assert.equal(result.installed, '0.15.3', label)
    assert.equal(result.latest, null, label)
    assert.equal(result.hasUpdate, false, label)
    assert.equal(result.restartRequired, true, label)
    assert.equal(typeof result.error, 'string', label)
  }

  // Disk equals running: no restart is pending.
  const noRestart = createUpdateChecker({
    now: () => 14,
    readInstalledVersion: () => '0.15.3',
    readRunningVersion: () => '0.15.3',
    fetch: async () => manifestResponse('0.15.3'),
  })
  const noRestartResult = await noRestart.check()
  assert.equal(noRestartResult.restartRequired, false)
  assert.equal(noRestartResult.current, '0.15.3')
  assert.equal(noRestartResult.installed, '0.15.3')

  // An unreadable running version falls back to the installed version for `current`.
  const fallback = createUpdateChecker({
    now: () => 15,
    readInstalledVersion: () => '0.15.3',
    readRunningVersion: () => { throw new Error('no module version') },
    fetch: async () => manifestResponse('0.15.3'),
  })
  const fallbackResult = await fallback.check()
  assert.equal(fallbackResult.current, '0.15.3')
  assert.equal(fallbackResult.installed, '0.15.3')
  assert.equal(fallbackResult.restartRequired, false)
  assert.equal(fallbackResult.error, undefined)
})

test('createUpdateChecker caches within the TTL, re-fetches after it, and refresh bypasses the cache', async () => {
  const clock = fixedClock(1_000)
  let fetches = 0
  const checker = createUpdateChecker({
    ttlMs: 600_000,
    now: clock.now,
    readInstalledVersion: () => '0.10.8',
    readRunningVersion: () => '0.10.8',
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
      readInstalledVersion: () => '0.10.8',
      readRunningVersion: () => '0.10.8',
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
      readInstalledVersion: () => '0.10.8',
      readRunningVersion: () => '0.10.8',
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
      readInstalledVersion: () => '0.10.8',
      readRunningVersion: () => '0.10.8',
      fetch: async (...args) => { fetches += 1; return scenario.fetch(...args) },
    })
    const result = await checker.check()
    assert.equal(result.current, '0.10.8', scenario.name)
    assert.equal(result.installed, '0.10.8', scenario.name)
    assert.equal(result.latest, null, scenario.name)
    assert.equal(result.hasUpdate, false, scenario.name)
    assert.equal(result.restartRequired, false, scenario.name)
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
    readInstalledVersion: () => { localReads += 1; throw new Error('package.json is unreadable') },
  })
  const broken = await brokenLocal.check()
  assert.equal(broken.current, '')
  assert.equal(broken.installed, '')
  assert.equal(broken.latest, null)
  assert.equal(broken.hasUpdate, false)
  assert.equal(broken.restartRequired, false)
  assert.equal(broken.checkedAt, 9)
  assert.match(broken.error, /package\.json/)
  await brokenLocal.check()
  assert.equal(localReads, 1, 'local read failure is cached too')
})

test('the default version readers both see the installed easydsh package version until a restart', async () => {
  const checker = createUpdateChecker({ fetch: async () => manifestResponse('999.0.0') })
  const result = await checker.check()
  assert.equal(result.current, PACKAGE_VERSION)
  assert.equal(result.installed, PACKAGE_VERSION)
  assert.equal(result.latest, '999.0.0')
  assert.equal(result.hasUpdate, true)
  assert.equal(result.restartRequired, false)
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
    assert.equal(first.installed, PACKAGE_VERSION)
    assert.equal(first.restartRequired, false)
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
    assert.equal(payload.installed, PACKAGE_VERSION)
    assert.equal(payload.latest, '999.0.0')
    assert.equal(payload.hasUpdate, true)
    assert.equal(payload.restartRequired, false)
    assert.equal(fetches, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('packageManifestUrl maps owned pnpm github specs and rejects every non-mappable shape', () => {
  const accepted = [
    ['github:chenpey/easydev', 'https://raw.githubusercontent.com/chenpey/easydev/HEAD/package.json'],
    ['github:chenpey/easysuite#main&path:/easydsh', 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json'],
    ['github:chenpey/easysuite#main&path:easydsh', 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json'],
    ['GitHub:ChenPeY/easysuite#v0.15.0&path:/easydsh', 'https://raw.githubusercontent.com/chenpey/easysuite/v0.15.0/easydsh/package.json'],
    [UPDATE_MANIFEST_URL.replace('https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json', 'github:chenpey/easysuite#main&path:/easydsh'), UPDATE_MANIFEST_URL],
  ]
  for (const [spec, url] of accepted) assert.equal(packageManifestUrl(spec), url, spec)
  const rejected = [
    'github:chenpey/easysuite#main&path:/a/../b',
    'github:chenpey/x#.',
    'github:chenpey/.',
    'github:other/repo',
    'github:chenpey/',
    'github:chenpey/a?b',
    'github:chenpey/a#main#two',
    'github:chenpey/a#main&path:/d&path:/e',
    'github:chenpey/a#',
    'https://github.com/chenpey/easysuite',
    'npm:left-pad',
    '../local',
    '',
    null,
  ]
  for (const spec of rejected) assert.equal(packageManifestUrl(spec), null, String(spec))
})

test('createPackageUpdatesChecker fetches per package, degrades silently, and caches on the list identity', async () => {
  const clock = fixedClock()
  const requested = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    if (String(url).includes('/broken/')) return { ok: false, status: 500, async json() { return {} } }
    return manifestResponse('0.15.0')
  }
  try {
    const checker = createPackageUpdatesChecker({ now: clock.now })
    const packages = [
      { name: 'easydsh', version: '0.14.0', spec: 'github:chenpey/easysuite#main&path:/easydsh' },
      { name: 'broken', version: '1.0.0', spec: 'github:chenpey/broken' },
      { name: 'unmappable', version: '1.0.0', spec: 'npm:left-pad' },
    ]

    const first = await checker.check({ packages })
    assert.equal(first.checkedAt, 1_000)
    assert.equal(requested.length, 2, 'only mappable specs are fetched, in parallel')
    const byName = new Map(first.packages.map((entry) => [entry.name, entry]))
    assert.deepEqual(byName.get('easydsh'), { name: 'easydsh', latest: '0.15.0', hasUpdate: true })
    assert.equal(byName.get('broken').latest, null)
    assert.equal(byName.get('broken').hasUpdate, false)
    assert.match(byName.get('broken').error, /HTTP 500/)
    assert.equal(byName.get('unmappable').latest, null)
    assert.equal(byName.get('unmappable').hasUpdate, false)
    assert.match(byName.get('unmappable').error, /not a mappable github:chenpey repository spec/)

    // Same list identity within the TTL: no extra requests.
    clock.advance(1_000)
    const cachedAnswer = await checker.check({ packages })
    assert.equal(requested.length, 2)
    assert.deepEqual(cachedAnswer, first)

    // A version change invalidates the cached answer; refresh bypasses the TTL.
    const changed = [{ ...packages[0], version: '0.15.0' }]
    const refreshed = await checker.check({ packages: changed })
    assert.equal(requested.length, 3)
    assert.deepEqual(byName.get('easydsh'), { name: 'easydsh', latest: '0.15.0', hasUpdate: true })
    assert.deepEqual(refreshed.packages, [{ name: 'easydsh', latest: '0.15.0', hasUpdate: false }])

    clock.advance(60_001)
    const explicitRefresh = await checker.check({ packages: changed, refresh: true })
    assert.equal(requested.length, 4)
    assert.deepEqual(explicitRefresh.packages, [{ name: 'easydsh', latest: '0.15.0', hasUpdate: false }])
  } finally {
    globalThis.fetch = originalFetch
  }
})
