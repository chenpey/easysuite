/**
 * Self-authored plugin registry helpers (`src/owned-plugins.js`).
 *
 * Shared by the admin HTTP layer (`src/admin.js`) and its tests:
 * - the profile dependency scan behind `GET /easydsh/api/plugins` and the
 *   update allowlist (only dependencies whose spec is `github:chenpey/...`),
 * - the fail-closed DSH busy probe that refuses an in-process plugin update
 *   while DSH is running a task, a background job or a scheduled reminder.
 *
 * Pure Node built-ins plus `scripts/lifecycle-core.mjs` constants only, so the
 * admin Host bundle can inline it without Cordis or Host imports.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isPackageName, readInstalledPackageVersion } from '../scripts/lifecycle-core.mjs'

/**
 * Dependency specs maintained in the user's own repositories. Anchored at the
 * start so a spec such as `https://evil.example/github:chenpey/x` never matches.
 * `shortcut: 只接受 github:chenpey/ 一种自写来源, 需要配置化白名单或其它来源时在单次校验边界扩展策略`.
 */
export const OWNED_SPEC_RE = /^github:chenpey\//iu

/**
 * Plugins that maintain their own update reminder and update flow on their own
 * settings page. EasyDev is mounted through DSH's session preset, so an update
 * only takes effect after a full DSH restart rather than an in-process HMR
 * reconcile; EasyDSH therefore neither lists nor updates it here.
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
 * an in-process plugin reload must never interrupt work it could not rule out.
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
