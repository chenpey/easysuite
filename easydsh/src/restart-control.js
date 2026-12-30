/**
 * Host-side restart/update control helpers (`src/restart-control.js`).
 *
 * Shared by the admin HTTP layer (`src/admin.js`) and its tests:
 * - the module-level single-flight lock with a TTL and a short cooldown,
 * - the fail-closed DSH busy probe mirroring DSH's own quit-time predicate,
 * - profile-directory and helper-script resolution that survives a pnpm update
 *   pruning the old `.pnpm` store,
 * - the profile dependency scan behind `GET /easydsh/api/maintenance`,
 * - status-file and last-restart summary reading with whitelist sanitizing for
 *   the maintenance/config APIs.
 *
 * Pure Node built-ins and constants from `scripts/lifecycle-core.mjs` only, so
 * the admin Host bundle can inline it without Cordis or Host imports.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isPackageName,
  RESTART_LAST_FILENAME,
  RESTART_STATUS_CODES,
  RESTART_STATUS_FILENAME,
  RESTART_STATUS_PHASES,
} from '../scripts/lifecycle-core.mjs'

/** Request bodies accepted by `POST /easydsh/api/restart`. */
export const RESTART_MODES = ['restart', 'update-and-restart']
/** Dependency specs maintained in the Easy Suite repository (`github:chenpey/...`). */
const OWNED_SPEC_RE = /github:chenpey\//iu
/** Single-flight lock TTL per mode: always released eventually even if the helper dies. */
export const RESTART_LOCK_TTL_MS = 60_000
export const UPDATE_RESTART_LOCK_TTL_MS = 180_000
/** Short cooldown after a spawn (and after the helper exits) to absorb double clicks. */
export const RESTART_COOLDOWN_MS = 15_000

/** Module-level single-flight state; tests inject their own via `options.state`. */
export const defaultRestartState = { inFlight: false, lockExpiresAt: 0, cooldownUntil: 0, token: 0 }

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a restart/update currently blocks another attempt and settings writes. */
export function restartLockActive(state, now = Date.now()) {
  if (!isRecord(state)) return false
  if (state.inFlight === true && now < Number(state.lockExpiresAt ?? 0)) return true
  return now < Number(state.cooldownUntil ?? 0)
}

/** Take the single-flight lock synchronously (before the first await). */
export function acquireRestartLock(state, mode, now = Date.now()) {
  state.token = (Number.isFinite(state.token) ? state.token : 0) + 1
  state.inFlight = true
  state.lockExpiresAt = now + (mode === 'update-and-restart' ? UPDATE_RESTART_LOCK_TTL_MS : RESTART_LOCK_TTL_MS)
  return state.token
}

/** Release a lock taken by an attempt that failed before spawning (no cooldown). */
export function abortRestartLock(state, token) {
  if (state.token !== token) return false
  state.inFlight = false
  state.lockExpiresAt = 0
  return true
}

/** Release after the helper exited: refresh the short cooldown, bounded by nothing else. */
export function releaseRestartLock(state, token, now = Date.now()) {
  if (state.token !== token) return false
  state.inFlight = false
  state.lockExpiresAt = 0
  state.cooldownUntil = Math.max(Number(state.cooldownUntil ?? 0), now + RESTART_COOLDOWN_MS)
  return true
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
 * the remote owner cannot click a native quit dialog on the Mac.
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

function defaultReadPackage(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function defaultReadText(file) {
  return readFileSync(file, 'utf8')
}

function installedPackageVersion(profileDir, name, { exists, readFile }) {
  const file = join(profileDir, 'node_modules', name, 'package.json')
  if (exists !== undefined && !exists(file)) return null
  try {
    const parsed = JSON.parse(readFile(file))
    return isRecord(parsed) && typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : null
  } catch {
    return null
  }
}

/**
 * List the profile's own Easy Suite plugin dependencies: entries of the profile
 * `package.json` `dependencies` whose spec matches `github:chenpey/...`
 * (including subdirectory specs such as
 * `github:chenpey/easysuite#main&path:/easydsh`). Each package reports the
 * installed version read from `<profile>/node_modules/<name>/package.json`
 * (`null` when unreadable) and `updatable` (only an installed package is
 * offered for update). Sorted by package name; dependency names that are not
 * valid npm package names are skipped so a manifest key can never reach
 * `pnpm update` as an option.
 * @returns [{ name, version, spec, updatable }]
 */
export function listOwnedPackages(profileDir, {
  exists,
  readFile = defaultReadText,
} = {}) {
  if (typeof profileDir !== 'string' || profileDir === '') return []
  const manifestFile = join(profileDir, 'package.json')
  if (exists !== undefined && !exists(manifestFile)) return []
  let manifest
  try {
    manifest = JSON.parse(readFile(manifestFile))
  } catch {
    return []
  }
  if (!isRecord(manifest) || !isRecord(manifest.dependencies)) return []
  const packages = []
  for (const [name, spec] of Object.entries(manifest.dependencies)) {
    if (typeof spec !== 'string' || !OWNED_SPEC_RE.test(spec)) continue
    if (!isPackageName(name)) continue
    const version = installedPackageVersion(profileDir, name, { exists, readFile })
    packages.push({ name, version, spec, updatable: version !== null })
  }
  packages.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return packages
}

function looksLikeProfileDir(dir, { exists, readPackage }) {
  const packageFile = join(dir, 'package.json')
  if (!exists(packageFile)) return false
  if (!exists(join(dir, 'node_modules'))) return false
  try {
    const parsed = readPackage(packageFile)
    return isRecord(parsed) && isRecord(parsed.dsh) && Object.hasOwn(parsed.dsh, 'profile')
  } catch {
    return false
  }
}

/**
 * Walk up from a module file (e.g. `.../node_modules/.pnpm/easydsh@<v>/node_modules/easydsh/dist/admin.js`)
 * to the DSH profile root: the nearest ancestor that carries `package.json`
 * with `dsh.profile` and a `node_modules` directory. Ancestors pass straight
 * through `node_modules/.pnpm/<pkg>/node_modules`, so a pnpm layout resolves.
 */
export function profileDirFromModuleFile(moduleFile, {
  exists = existsSync,
  readPackage = defaultReadPackage,
} = {}) {
  if (typeof moduleFile !== 'string' || moduleFile === '') return null
  let dir = dirname(moduleFile)
  for (let level = 0; level < 12; level += 1) {
    if (looksLikeProfileDir(dir, { exists, readPackage })) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Resolve the DSH profile directory: first from the running module's location,
 * then `$DSH_HOME/profiles/desktop` (default `~/.dsh/profiles/desktop`) when its
 * `package.json` exists.
 * @returns absolute directory or null.
 */
export function resolveProfileDir({
  moduleUrl = import.meta.url,
  env = process.env,
  exists = existsSync,
  readPackage = defaultReadPackage,
  home = homedir(),
} = {}) {
  let moduleFile = ''
  try {
    moduleFile = fileURLToPath(moduleUrl)
  } catch {
    moduleFile = ''
  }
  const fromModule = profileDirFromModuleFile(moduleFile, { exists, readPackage })
  if (fromModule !== null) return fromModule
  const dshHome = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(home, '.dsh')
  const fallback = join(dshHome, 'profiles', 'desktop')
  return exists(join(fallback, 'package.json')) ? fallback : null
}

/**
 * Resolve the detached helper script: the freshly installed package first
 * (a pnpm update may prune the `.pnpm` directory this Host was loaded from),
 * then the module-relative path, and the `.bin` shim last (that shim may be a
 * shell wrapper rather than a JS symlink, so it must never win over real files).
 * @returns absolute script path or null.
 */
export function resolveHelperScript(profileDir, { moduleUrl = import.meta.url, exists = existsSync } = {}) {
  const candidates = []
  if (typeof profileDir === 'string' && profileDir !== '') {
    candidates.push(join(profileDir, 'node_modules', 'easydsh', 'scripts', 'easydsh-restart.mjs'))
  }
  try {
    candidates.push(fileURLToPath(new URL('../scripts/easydsh-restart.mjs', moduleUrl)))
  } catch {}
  if (typeof profileDir === 'string' && profileDir !== '') {
    candidates.push(join(profileDir, 'node_modules', '.bin', 'easydsh-restart'))
  }
  for (const candidate of candidates) {
    if (candidate !== '' && exists(candidate)) return candidate
  }
  return null
}

/** Read the helper status file; a missing or malformed file is null. */
export function readRestartStatusFile(profileDir, readFile = defaultReadText) {
  if (typeof profileDir !== 'string' || profileDir === '') return null
  try {
    const parsed = JSON.parse(readFile(join(profileDir, RESTART_STATUS_FILENAME)))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Expose only the whitelisted status fields and only when the status belongs to
 * the current Host boot: a status written before a real restart never leaks
 * into the new process.
 * @returns `{ phase, code }` or null.
 */
export function sanitizeRestartStatus(raw, bootId) {
  if (!isRecord(raw)) return null
  if (typeof bootId !== 'string' || bootId === '') return null
  if (typeof raw.bootId !== 'string' || raw.bootId !== bootId) return null
  if (!RESTART_STATUS_PHASES.includes(raw.phase)) return null
  const code = typeof raw.code === 'string' && RESTART_STATUS_CODES.includes(raw.code) ? raw.code : null
  return { phase: raw.phase, code }
}

/**
 * Whitelist the boot-independent last-restart summary: a fixed phase, one of
 * the fixed failure codes when present, and a finite `startedAt`. Anything else
 * in the file (a boot id, a path, output) is dropped. A record without
 * `startedAt` is damaged and reported as null, while a missing `finishedAt`
 * keeps the unfinished phase — that is what an interrupted restart leaves.
 * @returns `{ phase, code?, startedAt, finishedAt? }` or null.
 */
export function sanitizeRestartSummary(raw) {
  if (!isRecord(raw)) return null
  if (!RESTART_STATUS_PHASES.includes(raw.phase)) return null
  // `finishedAt` is absent when the helper was interrupted mid-restart: the
  // summary then still reports the unfinished phase so the next visit can say so.
  if (!Number.isFinite(raw.startedAt)) return null
  const summary = { phase: raw.phase, startedAt: raw.startedAt }
  if (typeof raw.code === 'string' && RESTART_STATUS_CODES.includes(raw.code)) summary.code = raw.code
  if (Number.isFinite(raw.finishedAt)) summary.finishedAt = raw.finishedAt
  return summary
}

/**
 * Read the helper's last-restart summary (`easydsh-restart-last.json`), which
 * is not scoped to a Host boot: a missing, unreadable or damaged file is null.
 * @returns `{ phase, code?, startedAt, finishedAt? }` or null.
 */
export function readRestartSummary(profileDir, readFile = defaultReadText) {
  if (typeof profileDir !== 'string' || profileDir === '') return null
  let parsed
  try {
    parsed = JSON.parse(readFile(join(profileDir, RESTART_LAST_FILENAME)))
  } catch {
    return null
  }
  return sanitizeRestartSummary(parsed)
}
