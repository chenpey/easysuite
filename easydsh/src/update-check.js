/**
 * EasyDSH update check (`src/update-check.js`).
 *
 * Reads EasyDSH's `package.json` published on raw.githubusercontent.com (a
 * plain static file, no API rate limit) and compares its `version` with the
 * installed package version so the plugin Settings page can offer one-click
 * update when a newer release exists.
 *
 * Every answer reports two local versions: `current` (the version loaded by the
 * running DSH process, captured when this module loaded) and `installed` (the
 * version on disk right now). The admin half injects an `installed` reader that
 * reads the profile's `node_modules/easydsh/package.json` (falling back to this
 * module's own `package.json`); the checker's own default reader just re-reads
 * this module's `../package.json`. pnpm overwrites the installed package in
 * place, so after an update the disk already holds the new release while DSH
 * keeps running the previous one until it restarts; `restartRequired` flags
 * that state, and `hasUpdate` compares `latest` with `installed` because a
 * newer release still sitting on disk needs no download.
 *
 * Every failure path — offline Host, GitHub hiccup, non-JSON body, malformed
 * version — degrades to a silent answer (`{ current, installed, latest: null,
 * hasUpdate: false, restartRequired, checkedAt, error }`) that still carries
 * the local versions so a pending restart stays visible offline; never a
 * throw: a check must never turn into an error banner on page load.
 *
 * Answers are cached in the Host process for a single short TTL (60 seconds by
 * default), successful and failed alike; `{ refresh: true }` bypasses and
 * rewrites the cache entry, and `invalidate()` drops it so the next check reads
 * the on-disk version again (the admin layer calls it after an in-place update);
 * a check already in flight when `invalidate()` runs never caches its pre-update
 * answer.
 *
 * Pure Node built-ins only, so the Host admin half and tests can import it
 * without Cordis or any Host service.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json'

const DEFAULT_TTL_MS = 60 * 1000
const DEFAULT_TIMEOUT_MS = 5000

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u

function parseVersion(value) {
  const match = typeof value === 'string' ? VERSION_RE.exec(value.trim()) : null
  if (!match) throw new TypeError(`invalid version: ${String(value)}`)
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? null,
  }
}

/**
 * Order two `x.y.z[-pre]` versions: release triples numerically, and a
 * prerelease below its own release (`0.11.0-rc.1 < 0.11.0`).
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  for (let index = 0; index < 3; index += 1) {
    if (left.parts[index] !== right.parts[index]) return left.parts[index] < right.parts[index] ? -1 : 1
  }
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  return left.prerelease < right.prerelease ? -1 : 1
}

/**
 * Read the version of the `package.json` that ships beside this module
 * (`../package.json`, i.e. easydsh's own manifest). Throws when the file is
 * unreadable or not valid JSON; returns '' when the version is not a string.
 * Shared by the default readers here and the admin half's fallback when no DSH
 * profile can be resolved.
 */
export function readModulePackageVersion() {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  return typeof manifest?.version === 'string' ? manifest.version.trim() : ''
}

function defaultReadInstalledVersion() {
  return readModulePackageVersion()
}

// DSH loads this module once, at startup; pnpm overwrites the installed
// package in place afterwards. The version read HERE is therefore the running
// version, while reading the profile on disk later yields the installed one.
const MODULE_VERSION = (() => {
  try {
    return readModulePackageVersion()
  } catch {
    return ''
  }
})()

function defaultReadRunningVersion() {
  return MODULE_VERSION
}

function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * Build one update checker over its injected boundaries.
 *
 * `readInstalledVersion` (default: re-read this module's own `../package.json`)
 * is the on-disk installed version; the admin half injects a reader that looks
 * at the DSH profile's `node_modules/easydsh/package.json` and falls back to
 * this module's manifest. `readRunningVersion` (default: the version captured
 * when this module loaded) is the version the running DSH process still uses.
 *
 * `check({ refresh })` returns `{ current, installed, latest, hasUpdate,
 * restartRequired, checkedAt, error? }`.
 */
export function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const manifestUrl = internals.manifestUrl ?? UPDATE_MANIFEST_URL
  const now = internals.now ?? Date.now
  const readInstalledVersion = internals.readInstalledVersion ?? defaultReadInstalledVersion
  const readRunningVersion = internals.readRunningVersion ?? defaultReadRunningVersion
  let cached = null
  // Bumped by invalidate(): a probe that started before the bump must not write
  // its pre-update answer into the cache after the update finished.
  let generation = 0

  const failed = (checkedAt, versions, error) => ({
    current: versions.current,
    installed: versions.installed,
    latest: null,
    hasUpdate: false,
    restartRequired: versions.restartRequired,
    checkedAt,
    error,
  })

  const probe = async checkedAt => {
    let installed = ''
    try {
      const value = readInstalledVersion()
      installed = typeof value === 'string' ? value.trim() : ''
    } catch (error) {
      return failed(checkedAt, { current: '', installed: '', restartRequired: false }, shortMessage(error))
    }
    let running = ''
    try {
      const value = readRunningVersion()
      running = typeof value === 'string' ? value.trim() : ''
    } catch {
      running = ''
    }
    // `current` always has a value: the running version when known, else the
    // installed one (the running read failed or the module was loaded without a
    // readable manifest).
    const current = running !== '' ? running : installed
    let restartRequired = false
    if (installed !== '' && current !== '') {
      try {
        restartRequired = compareVersions(installed, current) > 0
      } catch (error) {
        return failed(checkedAt, { current, installed, restartRequired: false }, shortMessage(error))
      }
    }
    const versions = { current, installed, restartRequired }
    const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init))
    try {
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response?.ok) {
        return failed(checkedAt, versions, `manifest request failed with HTTP ${response?.status ?? 'error'}`)
      }
      let manifest
      try {
        manifest = await response.json()
      } catch (error) {
        return failed(checkedAt, versions, `manifest is not valid JSON: ${shortMessage(error)}`)
      }
      const latest = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!VERSION_RE.test(latest)) {
        return failed(checkedAt, versions, 'manifest version is missing or not a valid x.y.z version')
      }
      return {
        current,
        installed,
        latest,
        hasUpdate: installed !== '' && compareVersions(latest, installed) > 0,
        restartRequired,
        checkedAt,
      }
    } catch (error) {
      return failed(checkedAt, versions, shortMessage(error))
    }
  }

  return {
    async check(options = {}) {
      const checkedAt = now()
      if (options?.refresh !== true && cached && checkedAt - cached.checkedAt < ttlMs) return cached
      const startedAt = generation
      const result = await probe(checkedAt)
      if (startedAt === generation) cached = result
      return result
    },
    invalidate() {
      generation += 1
      cached = null
    },
  }
}

/** Owner whose repositories count as self-authored plugins (mirrors `OWNED_SPEC_RE`). */
const OWNED_OWNER = 'chenpey'
// Every segment that lands in a request URL must match this whitelist; anything
// else (whitespace, `#`, `?`, a stray `/`, percent escapes) fails closed.
const SAFE_SPEC_SEGMENT_RE = /^[0-9A-Za-z._-]+$/u

const isSafeSegment = (segment) => typeof segment === 'string'
  && segment !== ''
  && segment !== '.'
  && SAFE_SPEC_SEGMENT_RE.test(segment)

// `shortcut: 只支持 pnpm 的 github:chenpey/<repo>[#<ref>][&path:/<dir>] 规格，其它安装来源（tarball、git+ssh、别名）不提示; 需要覆盖更多规格或私有仓库时改用 GitHub API + 凭据`.
/**
 * Derive the raw.githubusercontent.com `package.json` URL for a self-authored
 * repository's pnpm git spec:
 * - `github:chenpey/<repo>` → ref `HEAD` (default branch),
 * - `github:chenpey/<repo>#<ref>` → that ref,
 * - `github:chenpey/<repo>#<ref>&path:/<subdir>` → a monorepo subdirectory
 *   (`path:<subdir>` without a leading slash and `&` params in any order are
 *   tolerated).
 *
 * The `github:` prefix and the `chenpey` owner are matched case-insensitively
 * (the emitted URL always uses the canonical lowercase owner) so every spec the
 * owned-plugin list accepts can also be mapped; anything that is not
 * `github:chenpey/<repo>`-shaped or carries an unsafe segment (`.`, `..`,
 * whitespace, a second `#`, query chars, an absolute path, an empty
 * owner/repo, a ref outside `[0-9A-Za-z._-]`) returns `null` and no request is
 * ever attempted.
 */
export function packageManifestUrl(spec) {
  if (typeof spec !== 'string') return null
  const value = spec.trim()
  if (!/^github:/iu.test(value) || /[\s?\\]/u.test(value) || value.includes('..')) return null
  const body = value.slice('github:'.length)
  const hashIndex = body.indexOf('#')
  const base = hashIndex === -1 ? body : body.slice(0, hashIndex)
  const fragment = hashIndex === -1 ? '' : body.slice(hashIndex + 1)
  const [owner, repo, ...extra] = base.split('/')
  if (extra.length > 0 || typeof owner !== 'string' || owner.toLowerCase() !== OWNED_OWNER) return null
  if (!isSafeSegment(repo)) return null
  let ref = 'HEAD'
  let subdir = ''
  if (hashIndex !== -1) {
    if (fragment === '' || fragment.includes('#')) return null
    let refSeen = false
    let pathSeen = false
    for (const param of fragment.split('&')) {
      if (param === '') return null
      if (param.startsWith('path:')) {
        if (pathSeen) return null
        pathSeen = true
        // One optional leading slash is the documented `path:/easydsh` form; a
        // second one, an empty segment or `.`/`..` would steer the request URL.
        const raw = param.slice('path:'.length)
        const segments = (raw.startsWith('/') ? raw.slice(1) : raw).split('/')
        if (segments.some((segment) => !isSafeSegment(segment))) return null
        subdir = segments.join('/')
        continue
      }
      if (refSeen || !isSafeSegment(param)) return null
      refSeen = true
      ref = param
    }
  }
  return `https://raw.githubusercontent.com/${OWNED_OWNER}/${repo}/${ref}/${subdir === '' ? '' : `${subdir}/`}package.json`
}

/**
 * Build one latest-version checker for the profile's self-authored plugins over
 * its injected boundaries.
 *
 * `internals`: `fetch` (default `globalThis.fetch`, resolved per call so a host
 * or test can swap it), `now` (default `Date.now`), `ttlMs` (default 60
 * seconds), `timeoutMs` (default 5 seconds).
 *
 * `check({ packages, refresh })` takes the owned-plugin list shape
 * (`[{ name, version, spec }]`) and returns `{ checkedAt, packages:
 * [{ name, latest, hasUpdate, error? }] }`. Each package's manifest is fetched
 * in parallel — one request per package, never serial — and every per-package
 * failure (HTTP error, non-JSON body, missing or invalid version, thrown or
 * aborted fetch, unmappable spec, unreadable installed version) degrades to a
 * silent entry and never throws.
 *
 * The whole answer (success and failure alike) is cached on this instance for
 * `ttlMs`, keyed on the package list identity (name + version + spec): a changed
 * package list never reuses a stale answer; `{ refresh: true }` bypasses and
 * rewrites the cache entry.
 */
export function createPackageUpdatesChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const now = internals.now ?? Date.now
  let cached = null

  const probeOne = async (pkg) => {
    const name = typeof pkg?.name === 'string' ? pkg.name : ''
    const failed = (error) => ({ name, latest: null, hasUpdate: false, error })
    try {
      const manifestUrl = packageManifestUrl(pkg?.spec)
      if (manifestUrl === null) return failed('package spec is not a mappable github:chenpey repository spec')
      // `internals.fetch` is optional; `globalThis.fetch` is read HERE, at call
      // time, so replacing it later (host runtime or test) takes effect.
      const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init))
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response?.ok) {
        return failed(`manifest request failed with HTTP ${response?.status ?? 'error'}`)
      }
      let manifest
      try {
        manifest = await response.json()
      } catch (error) {
        return failed(`manifest is not valid JSON: ${shortMessage(error)}`)
      }
      const latest = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!VERSION_RE.test(latest)) {
        return failed('manifest version is missing or not a valid x.y.z version')
      }
      const installed = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
      if (!VERSION_RE.test(installed)) {
        // Still report the upstream version; without a readable installed
        // version no update can be claimed.
        return { name, latest, hasUpdate: false, error: 'installed version is missing or not a valid x.y.z version' }
      }
      return { name, latest, hasUpdate: compareVersions(latest, installed) > 0 }
    } catch (error) {
      return failed(shortMessage(error))
    }
  }

  return {
    async check(options = {}) {
      const checkedAt = now()
      const packages = Array.isArray(options?.packages) ? options.packages : []
      // The cache answers for one exact package list; any name/version/spec
      // change re-asks GitHub instead of reusing a stale entry.
      const key = packages
        .map((pkg) => `${String(pkg?.name ?? '')}\u0000${String(pkg?.version ?? '')}\u0000${String(pkg?.spec ?? '')}`)
        .join('\u0001')
      if (options?.refresh !== true && cached !== null && cached.key === key && checkedAt - cached.checkedAt < ttlMs) {
        return cached.result
      }
      const result = { checkedAt, packages: await Promise.all(packages.map((pkg) => probeOne(pkg))) }
      cached = { key, checkedAt, result }
      return result
    },
  }
}
