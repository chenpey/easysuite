/**
 * EasyDSH update reminder (`src/update-check.js`).
 *
 * The settings page asks the Host whether a newer EasyDSH exists on GitHub and
 * shows a banner when there is one. This is a REMINDER only: no auto-update, no
 * update button — updating still happens in a terminal via
 * `dsh plugin --profile desktop exec easydsh-update`, so a bad release can never
 * rewrite a running Host behind the user's back.
 *
 * The check reads the published `package.json` of the EasyDSH repo (a plain
 * static file, no API rate limit) and compares its `version` with the installed
 * package version. Every failure path — offline Host, GitHub hiccup, non-JSON
 * body, malformed version — degrades to `{ latest: null, hasUpdate: false,
 * error }`, never a throw: a reminder must never turn into an error banner.
 *
 * A successful answer is cached for the full TTL; a failed one is cached for a
 * short failure TTL only, so a transient network or proxy hiccup cannot hide the
 * reminder for ten minutes while repeated failures still stay bounded.
 *
 * Pure Node built-ins only, so the Host admin half and tests can import it
 * without Cordis or any Host service.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/chenpey/easysuite/main/easydsh/package.json'

// The settings page checks once per mount, so the Host-side cache only has to
// absorb page reloads / reopened pages; ten minutes keeps GitHub traffic tiny
// while a fresh release still shows up in the same work session.
const DEFAULT_TTL_MS = 10 * 60 * 1000
// 成功结果保留完整 TTL；失败结果只短缓存，避免瞬时抖动把提醒藏住 10 分钟，
// 同时重复失败仍有界。
const FAILURE_TTL_MS = 60 * 1000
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

/**
 * Build one update checker over its injected boundaries.
 *
 * `internals`: `fetch` (default `globalThis.fetch`, resolved per call so a host
 * or test can swap it), `now` (default `Date.now`), `ttlMs`, `failureTtlMs`,
 * `manifestUrl`, `timeoutMs`, `readLocalVersion`.
 *
 * `check({ refresh })` returns `{ current, latest, hasUpdate, checkedAt, error? }`.
 * Answers are cached on this instance: a successful one for `ttlMs`, a failed
 * one (carrying `error`) for `failureTtlMs`. That way a briefly offline Host
 * neither re-asks GitHub on every page mount nor loses a cached "no update"
 * answer, while a transient failure expires quickly enough to retry;
 * `{ refresh: true }` bypasses and rewrites either cache entry.
 */
export function createUpdateChecker(internals = {}) {
  const ttlMs = internals.ttlMs ?? DEFAULT_TTL_MS
  const failureTtlMs = internals.failureTtlMs ?? FAILURE_TTL_MS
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
      if (options?.refresh !== true && cached) {
        const entryTtlMs = cached.error === undefined ? ttlMs : failureTtlMs
        if (checkedAt - cached.checkedAt < entryTtlMs) return cached
      }
      const result = await probe(checkedAt)
      cached = result
      return result
    },
  }
}
