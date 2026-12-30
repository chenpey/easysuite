/**
 * EasyDSH update reminders (`src/update-check.js`).
 *
 * Two REMINDER-only checks live here, both reading a `package.json` published on
 * raw.githubusercontent.com (a plain static file, no API rate limit):
 * - The settings page asks the Host whether a newer EasyDSH exists on GitHub
 *   and shows a banner when there is one. There is no auto-update and no update
 *   button — updating still happens in a terminal via
 *   `dsh plugin --profile desktop exec easydsh-update`, so a bad release can
 *   never rewrite a running Host behind the user's back.
 * - The maintenance page asks the Host for the upstream latest version of each
 *   self-authored plugin in the profile (`github:chenpey/...` specs), so the
 *   installed-version list can also say which release is latest.
 *
 * The EasyDSH check compares the manifest `version` with the installed package
 * version; the per-package check compares it with each installed plugin version.
 * Every failure path — offline Host, GitHub hiccup, non-JSON body, malformed
 * version, unknown spec — degrades to a silent answer (`{ latest: null,
 * hasUpdate: false, error }` per package), never a throw: a reminder must never
 * turn into an error banner.
 *
 * Answers are cached in the Host process for a single short TTL (60 seconds by
 * default), successful and failed alike: the reminder should appear as soon as a
 * release is published (raw.githubusercontent.com serves new content right after
 * the push), and since a page mount issues at most one request, a one-minute TTL
 * keeps GitHub traffic negligible.
 *
 * Pure Node built-ins only, so the Host admin half and tests can import it
 * without Cordis or any Host service.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json'

// The settings page checks once per mount, so the Host-side cache only has to
// absorb page reloads / reopened pages. The reminder should show up right after
// a release is published (raw.githubusercontent.com serves new content right
// after the push), and one request per mount makes a one-minute TTL negligible.
// 如需更短或更长，只调这一个常量。
const DEFAULT_TTL_MS = 60 * 1000
// A settings page must render immediately: the reminder is strictly background,
// so the manifest request is dropped rather than left to hang the response.
const DEFAULT_TIMEOUT_MS = 5000

// `shortcut: 只支持 x.y.z[-pre]，预发布只按「低于同号正式版」排序; 升级为完整 semver 预发布优先级（beta.2 < beta.10）时改用 semver 依赖`.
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
 * prerelease below its own release (`0.11.0-rc.1 < 0.11.0`). Throws `TypeError`
 * on a malformed version: this is an internal trust zone (every manifest version
 * is regex-checked before it reaches here) and there is no second guard upstream.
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
  // Two prereleases: plain lexical order — enough to keep a rc/beta chain stable.
  return left.prerelease < right.prerelease ? -1 : 1
}

function defaultReadLocalVersion() {
  // `dist/admin.js` and `src/update-check.js` both sit one level below the
  // easydsh package root, so this URL resolves to the installed package.json.
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  return String(manifest?.version ?? '')
}

function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/** Owner whose repositories count as self-authored plugins (mirrors `OWNED_SPEC_RE`). */
const OWNED_OWNER = 'chenpey'
// Every segment that lands in a request URL must match this whitelist; anything
// else (whitespace, `#`, `?`, a stray `/`, percent escapes) fails closed.
const SAFE_SPEC_SEGMENT_RE = /^[0-9A-Za-z._-]+$/u

// `shortcut: 只支持 pnpm 的 github:<owner>/<repo>[#<ref>][&path:/<dir>] 规格，其它安装来源（tarball、git+ssh、别名）不提示; 需要覆盖更多规格时改为完整的 pnpm 规格解析`.
/**
 * Derive the raw.githubusercontent.com `package.json` URL for an owned
 * repository's pnpm git spec:
 * - `github:chenpey/<repo>` → ref `HEAD` (default branch),
 * - `github:chenpey/<repo>#<ref>` → that ref,
 * - `github:chenpey/<repo>#<ref>&path:/<subdir>` → a monorepo subdirectory
 *   (`path:<subdir>` without a leading slash and `&` params in any order are
 *   tolerated).
 * Returns `null` — and no request is ever attempted — for anything that is not
 * `github:chenpey/<repo>`-shaped or carries unsafe segments (`..`, whitespace, a
 * second `#`, query chars, an absolute path, an empty owner/repo, a ref outside
 * `[0-9A-Za-z._-]`). `github:chenpey/easysuite#main&path:/easydsh` derives
 * exactly `UPDATE_MANIFEST_URL`.
 */
export function packageManifestUrl(spec) {
  if (typeof spec !== 'string' || !spec.startsWith('github:')) return null
  if (/[\s?\\]/u.test(spec) || spec.includes('..')) return null
  const body = spec.slice('github:'.length)
  const hashIndex = body.indexOf('#')
  const base = hashIndex === -1 ? body : body.slice(0, hashIndex)
  const fragment = hashIndex === -1 ? '' : body.slice(hashIndex + 1)
  const [owner, repo, ...extra] = base.split('/')
  if (extra.length > 0 || owner !== OWNED_OWNER || typeof repo !== 'string' || !SAFE_SPEC_SEGMENT_RE.test(repo)) return null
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
        const raw = param.slice('path:'.length)
        // One optional leading slash is the documented `path:/easydsh` form; a
        // second one, an empty segment or `.`/`..` would steer the request URL.
        const segments = (raw.startsWith('/') ? raw.slice(1) : raw).split('/')
        if (segments.some((segment) => segment === '.' || !SAFE_SPEC_SEGMENT_RE.test(segment))) return null
        subdir = segments.join('/')
        continue
      }
      if (refSeen || !SAFE_SPEC_SEGMENT_RE.test(param)) return null
      refSeen = true
      ref = param
    }
  }
  return `https://raw.githubusercontent.com/${OWNED_OWNER}/${repo}/${ref}/${subdir === '' ? '' : `${subdir}/`}package.json`
}

/**
 * Build one update checker over its injected boundaries.
 *
 * `internals`: `fetch` (default `globalThis.fetch`, resolved per call so a host
 * or test can swap it), `now` (default `Date.now`), `ttlMs` (default 60 seconds),
 * `manifestUrl`, `timeoutMs`, `readLocalVersion`.
 *
 * `check({ refresh })` returns `{ current, latest, hasUpdate, checkedAt, error? }`.
 * Answers are cached on this instance for `ttlMs` (60 seconds by default),
 * successful and failed (carrying `error`) alike, so a briefly offline Host
 * neither re-asks GitHub on every page mount nor loses a cached answer;
 * `{ refresh: true }` bypasses and rewrites the cache entry.
 */
export function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = internals.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const manifestUrl = internals.manifestUrl ?? UPDATE_MANIFEST_URL
  const now = internals.now ?? Date.now
  const readLocalVersion = internals.readLocalVersion ?? defaultReadLocalVersion
  let cached = null

  const failed = (checkedAt, current, error) => ({ current, latest: null, hasUpdate: false, checkedAt, error })

  const probe = async checkedAt => {
    let current
    try {
      current = readLocalVersion()
    } catch (error) {
      // A packaging error (missing/unreadable package.json): stay silent.
      return failed(checkedAt, '', shortMessage(error))
    }
    // `internals.fetch` is optional; `globalThis.fetch` is read HERE, at call
    // time, so replacing it later (host runtime or test) takes effect.
    const fetchImpl = internals.fetch ?? ((url, init) => globalThis.fetch(url, init))
    try {
      const response = await fetchImpl(manifestUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response?.ok) {
        return failed(checkedAt, current, `manifest request failed with HTTP ${response?.status ?? 'error'}`)
      }
      let manifest
      try {
        manifest = await response.json()
      } catch (error) {
        return failed(checkedAt, current, `manifest is not valid JSON: ${shortMessage(error)}`)
      }
      const latest = typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!VERSION_RE.test(latest)) {
        return failed(checkedAt, current, 'manifest version is missing or not a valid x.y.z version')
      }
      return { current, latest, hasUpdate: compareVersions(latest, current) > 0, checkedAt }
    } catch (error) {
      // Offline host, DNS failure, abort timeout, invalid local version, ...
      return failed(checkedAt, current, shortMessage(error))
    }
  }

  return {
    async check(options = {}) {
      const checkedAt = now()
      if (options?.refresh !== true && cached && checkedAt - cached.checkedAt < ttlMs) return cached
      const result = await probe(checkedAt)
      cached = result
      return result
    },
  }
}

/**
 * Build one latest-version checker for the profile's self-authored plugins over
 * its injected boundaries.
 *
 * `internals`: `fetch` (default `globalThis.fetch`, resolved per call so a host
 * or test can swap it), `now` (default `Date.now`), `ttlMs` (default 60
 * seconds), `timeoutMs` (default 5 seconds).
 *
 * `check({ packages, refresh })` takes the `listOwnedPackages()` shape
 * (`[{ name, version, spec, updatable }]`) and returns `{ checkedAt, packages:
 * [{ name, latest, hasUpdate, error? }] }`. Each package's manifest is fetched
 * in parallel — one request per package, never serial — and every per-package
 * failure (HTTP error, non-JSON body, missing or invalid version, thrown or
 * aborted fetch, unmappable spec, unreadable installed version) degrades to a
 * silent entry and never throws. `hasUpdate` requires a valid installed version
 * and `compareVersions(latest, installed) > 0`; an unreadable installed version
 * still reports `latest`, with `hasUpdate: false`.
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
      // Offline host, DNS failure, abort timeout, ...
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
