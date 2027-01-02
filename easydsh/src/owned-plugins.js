/**
 * Self-authored plugin registry helpers (`src/owned-plugins.js`).
 *
 * Shared by the admin HTTP layer (`src/admin.js`) and its tests:
 * - the profile dependency scan behind `GET /easydsh/api/plugins` and the
 *   update allowlist (only dependencies whose spec is `github:chenpey/...`),
 * - raw manifest URL derivation and latest-version checks for those plugins,
 * - the fail-closed DSH busy probe that refuses a plugin update while DSH is
 *   running a task, a background job or a scheduled reminder.
 *
 * Pure Node built-ins plus `scripts/lifecycle-core.mjs` constants and
 * `src/update-check.js` version helpers only, so the admin Host bundle can
 * inline it without Cordis or Host imports.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPackageName, readInstalledPackageVersion } from '../scripts/lifecycle-core.mjs'
import { compareVersions, VERSION_RE } from './update-check.js'

/** Owner whose repositories count as self-authored plugins. */
const OWNED_OWNER = 'chenpey'
const DEFAULT_TTL_MS = 60 * 1000
const DEFAULT_TIMEOUT_MS = 5000

/**
 * Dependency specs maintained in the user's own repositories. Anchored at the
 * start so a spec such as `https://evil.example/github:chenpey/x` never matches.
 * `shortcut: 只接受 github:chenpey/ 一种自写来源, 需要配置化白名单或其它来源时在单次校验边界扩展策略`.
 */
export const OWNED_SPEC_RE = new RegExp(`^github:${OWNED_OWNER}/`, 'iu')

/**
 * Plugins that maintain their own update reminder and update flow on their own
 * settings page. EasyDev is mounted through DSH's session preset, so an update
 * only takes effect after a full DSH restart; EasyDSH therefore neither lists
 * nor updates it here.
 */
const SELF_MANAGED_PACKAGES = new Set(['@local/easydev'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * List the profile's installed self-authored plugin dependencies: entries of the
 * profile `package.json` `dependencies` whose spec matches `github:chenpey/...`
 * (including subdirectory specs such as `github:chenpey/easysuite#main&path:/easydsh`)
 * and whose installed version is readable from
 * `<profile>/node_modules/<name>/package.json`.
 *
 * A dependency that is declared but not installed (or has no readable `version`)
 * is skipped: it is neither listed nor offered for update, so an uninstallable
 * target can never be reported as "up to date" through an empty before/after pair.
 *
 * @returns [{ name, version, spec }] sorted by package name.
 */
export function listOwnedPackages(profileDir, { exists = existsSync, readFile } = {}) {
  if (typeof profileDir !== 'string' || profileDir === '') return []
  const manifestFile = join(profileDir, 'package.json')
  if (!exists(manifestFile)) return []
  let manifest
  try {
    manifest = JSON.parse(typeof readFile === 'function' ? readFile(manifestFile) : readFileSync(manifestFile, 'utf8'))
  } catch {
    return []
  }
  if (!isRecord(manifest) || !isRecord(manifest.dependencies)) return []
  const packages = []
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec !== 'string' || !OWNED_SPEC_RE.test(spec.trim())) continue
    if (SELF_MANAGED_PACKAGES.has(name)) continue
    if (!isPackageName(name)) continue
    const version = readInstalledPackageVersion(profileDir, name)
    if (version === '') continue
    packages.push({ name, version, spec })
  }
  packages.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return packages
}

function readService(ctx, name) {
  return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]
}

/**
 * Fail-closed busy probe mirroring DSH's own quit-time inspection:
 * - a generating/tool-running agent or a queued inbox message (`nextTurn` / `nextStep`),
 * - a running or stopping background job (global roster and every live agent),
 * - an armed reminder (`kind === 'schedule'`) in a loaded session.
 * Missing services, malformed shapes and thrown probes all report `unknown`:
 * a plugin update must never interrupt work it could not rule out.
 * @returns 'idle' | 'busy' | 'unknown'.
 */
export async function probeDshBusy(ctx) {
  try {
    const agents = readService(ctx, 'agents')
    const jobs = readService(ctx, 'jobs')
    if (agents === undefined || agents === null || typeof agents.list !== 'function') return 'unknown'
    if (jobs === undefined || jobs === null || typeof jobs.list !== 'function') return 'unknown'
    if (typeof ctx?.waterfall !== 'function') return 'unknown'
    const liveAgents = await agents.list()
    if (!Array.isArray(liveAgents)) return 'unknown'
    for (const agent of liveAgents) {
      if (!isRecord(agent) || typeof agent.id !== 'string' || agent.id === '' || typeof agent.status !== 'string') return 'unknown'
      if (!isRecord(agent.inbox) || !Array.isArray(agent.inbox.nextTurn) || !Array.isArray(agent.inbox.nextStep)) return 'unknown'
    }
    if (liveAgents.some((agent) => agent.status === 'running'
      || agent.inbox.nextTurn.length > 0
      || agent.inbox.nextStep.length > 0)) return 'busy'
    for (const scope of [undefined, ...liveAgents.map((agent) => agent.id)]) {
      const roster = await jobs.list(scope)
      if (!Array.isArray(roster)) return 'unknown'
      for (const job of roster) {
        if (!isRecord(job) || typeof job.status !== 'string') return 'unknown'
        if (job.status === 'running' || job.status === 'stopping') return 'busy'
      }
    }
    for (const agent of liveAgents) {
      // DSH's waterfall expects a `next` provider callback as the third argument.
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]))
      if (!Array.isArray(activity)) return 'unknown'
      for (const entry of activity) {
        if (!isRecord(entry) || typeof entry.kind !== 'string') return 'unknown'
        if (entry.kind === 'schedule') return 'busy'
      }
    }
    return 'idle'
  } catch (error) {
    ctx?.logger?.warn?.('easydsh: 无法确认 DSH 是否空闲', error)
    return 'unknown'
  }
}

// Every segment that lands in a request URL must match this whitelist; anything
// else (whitespace, `#`, `?`, a stray `/`, percent escapes) fails closed.
const SAFE_SPEC_SEGMENT_RE = /^[0-9A-Za-z._-]+$/u

const isSafeSegment = (segment) => typeof segment === 'string'
  && segment !== ''
  && segment !== '.'
  && SAFE_SPEC_SEGMENT_RE.test(segment)

function shortMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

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
