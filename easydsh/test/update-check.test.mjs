import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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

// The module-scope checker reads `installed` from the DSH profile on disk, so
// every test that goes through `handleApi` pins `DSH_HOME` at a throwaway dir
// (no profile) to stay hermetic on machines that have a real profile; the
// reader then falls back to the module's own package.json.
async function withDshHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'easydsh-dsh-home-'))
  const original = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (original === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = original
    await rm(home, { recursive: true, force: true })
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
  await withDshHome(async () => {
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
})

test('the bundled dist admin resolves ../package.json from dist and serves /update', async () => {
  await withDshHome(async () => {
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
})

test('GET /easydsh/api/update reads installed from the profile node_modules package.json and falls back to the module manifest', async () => {
  const owner = { principal: { kind: 'owner' } }
  const originalHome = process.env.DSH_HOME
  const originalFetch = globalThis.fetch
  const [major, minor, patch] = PACKAGE_VERSION.split('-')[0].split('.').map(Number)
  const olderInstalled = '0.0.1'
  const newerInstalled = `${major}.${minor}.${patch + 1}`
  const getUpdate = async (url) => {
    const res = apiResponse()
    await handleApi(undefined, { url, method: 'GET', headers: {} }, res, owner)
    assert.equal(res.status, 200)
    return JSON.parse(res.body)
  }
  const emptyHome = await mkdtemp(join(tmpdir(), 'easydsh-dsh-home-empty-'))
  try {
    await withDshHome(async (home) => {
      const profileDir = join(home, 'profiles', 'desktop')
      await mkdir(join(profileDir, 'node_modules', 'easydsh'), { recursive: true })
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dsh: { profile: { bundles: ['easydsh'] } },
        dependencies: { easydsh: 'github:chenpey/easysuite#main&path:/easydsh' },
      }))
      const writeInstalled = (version) => writeFile(
        join(profileDir, 'node_modules', 'easydsh', 'package.json'),
        JSON.stringify({ name: 'easydsh', version }),
      )
      await writeInstalled(olderInstalled)
      let fetches = 0
      globalThis.fetch = async () => { fetches += 1; return manifestResponse('999.0.0') }

      const older = await getUpdate('/easydsh/api/update?refresh=1')
      assert.equal(older.ok, true)
      assert.equal(older.installed, olderInstalled, 'installed is read from the profile node_modules package.json')
      assert.equal(older.current, PACKAGE_VERSION, 'current stays the running module version')
      assert.equal(older.latest, '999.0.0')
      assert.equal(older.hasUpdate, true)
      assert.equal(older.restartRequired, false)
      assert.equal(fetches, 1)

      // The refreshed answer is cached: a plain GET replays it, while
      // ?refresh=1 re-reads the profile after the installed version changed.
      await writeInstalled(newerInstalled)
      const cached = await getUpdate('/easydsh/api/update')
      assert.equal(cached.installed, olderInstalled, 'a plain GET reuses the cached frame')
      assert.equal(fetches, 1)
      const newer = await getUpdate('/easydsh/api/update?refresh=1')
      assert.equal(newer.installed, newerInstalled, '?refresh=1 bypasses the one-minute cache')
      assert.equal(newer.current, PACKAGE_VERSION)
      assert.equal(newer.restartRequired, true, 'a profile version newer than the running module needs a restart')
      assert.equal(newer.hasUpdate, true)
      assert.equal(fetches, 2)

      // No profile at all: installed falls back to the module's own package.json.
      process.env.DSH_HOME = emptyHome
      const fallback = await getUpdate('/easydsh/api/update?refresh=1')
      assert.equal(fallback.installed, PACKAGE_VERSION)
      assert.equal(fallback.current, PACKAGE_VERSION)
      assert.equal(fallback.restartRequired, false)
      assert.equal(fallback.hasUpdate, true)
      assert.equal(fetches, 3)
    })
  } finally {
    globalThis.fetch = originalFetch
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    await rm(emptyHome, { recursive: true, force: true })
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

test('invalidate() keeps an in-flight check from re-caching its pre-update answer', async () => {
  const clock = fixedClock(1_000)
  let installed = '0.15.2'
  let fetches = 0
  let releaseFirstFetch
  const checker = createUpdateChecker({
    ttlMs: 60_000,
    now: clock.now,
    readInstalledVersion: () => installed,
    readRunningVersion: () => '0.15.2',
    fetch: async () => {
      fetches += 1
      if (fetches === 1) return new Promise((resolve) => { releaseFirstFetch = () => resolve(manifestResponse('0.15.3')) })
      return manifestResponse('0.15.3')
    },
  })

  // The page load probes the pre-update disk, then the update finishes while
  // that probe's manifest fetch is still pending.
  const inFlight = checker.check()
  installed = '0.15.3'
  checker.invalidate()
  releaseFirstFetch()
  const stale = await inFlight
  assert.equal(stale.installed, '0.15.2')

  clock.advance(1_000)
  const fresh = await checker.check()
  assert.equal(fetches, 2, 'the stale in-flight answer must not have been cached')
  assert.equal(fresh.installed, '0.15.3')
  assert.equal(fresh.restartRequired, true)
  assert.equal(fresh.hasUpdate, false)
})

test('a page reload right after POST /easydsh/api/update reports the installed version instead of offering the update again', async () => {
  // Regression: the module-level checker kept its pre-update answer for a full
  // TTL, so reloading the Settings page right after a successful one-click
  // update showed 「有新版本 … 直接更新」 instead of the pending restart.
  const profileDir = await mkdtemp(join(tmpdir(), 'easydsh-update-cache-'))
  const originalFetch = globalThis.fetch
  try {
    await withDshHome(async () => {
      await mkdir(join(profileDir, 'node_modules', 'easydsh'), { recursive: true })
      await writeFile(join(profileDir, 'package.json'), JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dsh: { profile: { bundles: ['easydsh'] } },
        dependencies: { easydsh: 'github:chenpey/easysuite#main&path:/easydsh' },
      }))
      await writeFile(join(profileDir, 'node_modules', 'easydsh', 'package.json'), JSON.stringify({ name: 'easydsh', version: '0.15.4' }))

      let upstream = '999.0.0'
      let fetches = 0
      globalThis.fetch = async () => { fetches += 1; return manifestResponse(upstream) }
      const owner = { principal: { kind: 'owner' } }
      // The GET path reads `installed` from the DSH profile resolved via
      // DSH_HOME (pinned empty by withDshHome), so it falls back to the
      // module's own package.json — the version the mocked update installed.
      const getUpdate = async () => {
        const res = apiResponse()
        await handleApi(undefined, { url: '/easydsh/api/update', method: 'GET', headers: {} }, res, owner)
        assert.equal(res.status, 200)
        return JSON.parse(res.body)
      }

      const before = await getUpdate()
      assert.equal(before.hasUpdate, true)
      const primedFetches = fetches
      assert.equal((await getUpdate()).hasUpdate, true, 'the answer is cached for the TTL')
      assert.equal(fetches, primedFetches)

      const ctx = {
        get: (name) => (name === 'agents' ? { list: async () => [] } : name === 'jobs' ? { list: () => [] } : undefined),
        waterfall: async (_event, _arg, next) => next(),
      }
      const payload = Buffer.from('{}')
      const postRes = apiResponse()
      await handleApi(ctx, {
        url: '/easydsh/api/update',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        async *[Symbol.asyncIterator]() { yield payload },
      }, postRes, owner, {
        state: { inFlight: false },
        profileDir,
        pnpm: '/tmp/easydsh-fixture/pnpm.mjs',
        skipProfileLock: true,
        runUpdate: async () => ({ ok: true, before: '0.15.4', after: PACKAGE_VERSION }),
      })
      assert.equal(postRes.status, 200)
      assert.equal(JSON.parse(postRes.body).status, 'updated')

      // Upstream now equals the release that was just installed: the reload must
      // re-probe instead of replaying the cached pre-update answer.
      upstream = PACKAGE_VERSION
      const after = await getUpdate()
      assert.equal(after.hasUpdate, false)
      assert.equal(after.latest, PACKAGE_VERSION)
      assert.equal(after.installed, PACKAGE_VERSION)
      assert.equal(fetches, primedFetches + 1, 'the cached answer is dropped after the update')
    })
  } finally {
    globalThis.fetch = originalFetch
    await rm(profileDir, { recursive: true, force: true })
  }
})
