/**
 * EasyDSH update check (`src/update-check.js`).
 *
 * Reads EasyDSH's `package.json` published on raw.githubusercontent.com (a
 * plain static file, no API rate limit) and compares its `version` with the
 * installed package version so the plugin Settings page can offer one-click
 * in-process update & hot-reload when a newer release exists.
 *
 * Every failure path — offline Host, GitHub hiccup, non-JSON body, malformed
 * version — degrades to a silent answer (`{ current, latest: null,
 * hasUpdate: false, checkedAt, error }`), never a throw: a check must never
 * turn into an error banner on page load.
 *
 * Answers are cached in the Host process for a single short TTL (60 seconds by
 * default), successful and failed alike; `{ refresh: true }` bypasses and
 * rewrites the cache entry.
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

function defaultReadLocalVersion() {
  const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  return String(manifest?.version ?? '')
}

function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

/**
 * Build one update checker over its injected boundaries.
 * `check({ refresh })` returns `{ current, latest, hasUpdate, checkedAt, error? }`.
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
      return failed(checkedAt, '', shortMessage(error))
    }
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
