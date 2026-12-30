import { spawn as spawnProcess, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_NAME = 'easydsh'

/** Longest valid npm package name (the registry's own limit). */
const MAX_PACKAGE_NAME_LENGTH = 214
/** Plain or scoped npm package name; also keeps `name` usable as a single argv token. */
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/iu

/**
 * Whether `value` is a syntactically valid npm package name.
 * The HTTP entry validates a requested update target once with this before it
 * reaches `pnpm update <name>` as a single argv token; downstream code trusts it.
 */
export function isPackageName(value) {
  return typeof value === 'string' && value.length <= MAX_PACKAGE_NAME_LENGTH && PACKAGE_NAME_RE.test(value)
}

/** `npm_execpath` basenames that are a pnpm JS entry runnable through node. */
export const PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu

/** Upper bound for `pnpm update easydsh`. */
export const UPDATE_TIMEOUT_MS = 120_000
const MAX_OUTPUT_CHARS = 2000

/** pnpm JS entries bundled with the DSH desktop runtime, relative to an ancestor of the node binary. */
const RUNTIME_PNPM_PATHS = [
  join('Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
  join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
]
const MAX_ANCESTOR_LEVELS = 8

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultReadPackage(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function truncateText(text, max) {
  const value = typeof text === 'string' ? text.trim() : ''
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function profilePackageFile(profileDir) {
  return join(profileDir, 'node_modules', PACKAGE_NAME, 'package.json')
}

/** Installed version of any package in the profile; '' when unreadable. */
export function readInstalledPackageVersion(profileDir, name) {
  try {
    const parsed = JSON.parse(readFileSync(join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}

export function readInstalledVersion(profileDir) {
  return readInstalledPackageVersion(profileDir, PACKAGE_NAME)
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
 * with `dsh.profile` and a `node_modules` directory.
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
 * Locate the pnpm JS entry bundled with the DSH desktop runtime by walking up
 * from the node executable (or the Electron binary acting as Node).
 * @returns absolute pnpm entry path or null.
 */
export function resolveBundledPnpm({ env = process.env, execPath = process.execPath, exists = existsSync } = {}) {
  const bases = []
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  if (override !== '') bases.push(override)
  if (typeof execPath === 'string' && execPath !== '') bases.push(execPath)
  for (const base of bases) {
    let dir = dirname(base)
    for (let level = 0; level < MAX_ANCESTOR_LEVELS; level += 1) {
      for (const relative of RUNTIME_PNPM_PATHS) {
        const candidate = join(dir, relative)
        if (exists(candidate)) return candidate
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const npmExec = typeof env?.npm_execpath === 'string' ? env.npm_execpath.trim() : ''
  if (npmExec !== '' && PNPM_JS_ENTRY_RE.test(basename(npmExec)) && exists(npmExec)) return npmExec
  return null
}

/** Copy the ambient env for pnpm: drop secrets, prepend node bin to PATH, run Electron as Node. */
export function sanitizePnpmEnv(ambient, { nodeExec } = {}) {
  const env = { ...(ambient ?? {}) }
  for (const key of Object.keys(env)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/iu.test(key)
      || /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PRIVATE_?KEY|AUTH)$/iu.test(key)) {
      delete env[key]
    }
  }
  if (typeof nodeExec === 'string' && nodeExec !== '') {
    const nodeDir = dirname(nodeExec)
    const currentPath = typeof env.PATH === 'string' ? env.PATH : ''
    const segments = currentPath === '' ? [] : currentPath.split(delimiter)
    if (!segments.includes(nodeDir)) {
      env.PATH = currentPath === '' ? nodeDir : `${nodeDir}${delimiter}${currentPath}`
    }
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

export function isPidAlive(pid, { kill = process.kill } = {}) {
  if (!Number.isSafeInteger(pid) || pid === 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function parsePidFromText(text) {
  const match = typeof text === 'string' ? text.trim().match(/^(\d+)$/) : null
  if (match === null) return null
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null
}

function pluginManagerRunFile(profileDir) {
  return join(profileDir, '.plugin-manager', 'run.json')
}

function recordPluginManagerRun(profileDir, pid, grouped) {
  if (typeof profileDir !== 'string' || profileDir === '') return false
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== 'boolean') return false
  const runFile = pluginManagerRunFile(profileDir)
  const dir = dirname(runFile)
  const tmpFile = `${runFile}.${process.pid}.${pid}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmpFile, `${JSON.stringify({ pid, grouped })}\n`, { mode: 0o600 })
    renameSync(tmpFile, runFile)
    return true
  } catch {
    try { unlinkSync(tmpFile) } catch {}
    return false
  }
}

function clearPluginManagerRunIfExited(profileDir, pid, grouped, { platform = process.platform, kill = process.kill } = {}) {
  if (typeof profileDir !== 'string' || profileDir === '') return
  if (grouped && platform !== 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    // Only remove run.json after confirming the entire POSIX process group is gone (ESRCH).
    try {
      kill(-pid, 0)
      return
    } catch (error) {
      if (error?.code !== 'ESRCH') return
    }
  }
  try {
    unlinkSync(pluginManagerRunFile(profileDir))
  } catch {}
}

/**
 * Check whether DSH plugin-manager (or EasyDSH) has a live `.plugin-manager/run.json` process.
 * Matches DSH's strict schema check (`pid`, `grouped`), probes `-pid` when `grouped` on POSIX,
 * and fails closed (returns `true`) if the file exists but is malformed.
 */
export function hasActivePluginManagerRun(profileDir, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const runFile = pluginManagerRunFile(profileDir)
  if (!existsSync(runFile)) return false
  try {
    const parsed = JSON.parse(readFileSync(runFile, 'utf8'))
    const pid = parsed?.pid
    const grouped = parsed?.grouped
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof grouped !== 'boolean') return true
    const target = grouped && platform !== 'win32' ? -pid : pid
    return isAlive(target)
  } catch {
    return true
  }
}

/**
 * Acquire DSH's shared `package.json.lock` in `profileDir` and verify no live
 * `.plugin-manager/run.json` run is active before mutating the profile.
 */
export async function withProfileLock(profileDir, operation, { isAlive = isPidAlive, platform = process.platform } = {}) {
  const lockPath = join(profileDir, 'package.json.lock')
  const makeBusyError = () => Object.assign(new Error('profile package.json.lock is held by another operation'), { code: 'profile-locked' })
  let acquired = false
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
      acquired = true
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        const holderPid = parsePidFromText(readFileSync(lockPath, 'utf8'))
        if (holderPid !== null && !isAlive(holderPid)) {
          await unlink(lockPath).catch(() => {})
          stale = true
        }
      } catch {
        stale = false
      }
      if (!stale || attempt === 1) throw makeBusyError()
    }
  }
  try {
    if (hasActivePluginManagerRun(profileDir, { isAlive, platform })) throw makeBusyError()
    return await operation()
  } finally {
    if (acquired) await unlink(lockPath).catch(() => {})
  }
}

function killProcessTree(child, signal, { platform = process.platform, kill = process.kill, spawnSyncFn = spawnSync } = {}) {
  const pid = child?.pid
  if (platform === 'win32') {
    if (signal === 'SIGKILL' && Number.isInteger(pid) && pid > 0) {
      try { spawnSyncFn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    }
    try { child?.kill?.(signal) } catch {}
    return
  }
  let groupKilled = false
  if (Number.isInteger(pid) && pid > 0) {
    try {
      kill(-pid, signal)
      groupKilled = true
    } catch {
      groupKilled = false
    }
  }
  if (!groupKilled) {
    try { child?.kill?.(signal) } catch {}
  }
}

/**
 * Run `pnpm update <packageName>` asynchronously inside the DSH Host without
 * blocking the event loop. Returns `{ ok: true, before, after }` or
 * `{ ok: false, code, detail }`.
 *
 * `packageName` is a single already-validated npm package name (single trust
 * boundary: the admin HTTP entry validates it with `isPackageName` and against
 * the profile's owned-plugin allowlist); this runner trusts it and never
 * re-checks syntax or the allowlist.
 */
export function runPnpmUpdateAsync({
  cwd,
  env = process.env,
  execPath = process.execPath,
  pnpmPath,
  packageName = PACKAGE_NAME,
  timeoutMs = UPDATE_TIMEOUT_MS,
  killGraceMs = 3_000,
  killSettleMs = 5_000,
  platform = process.platform,
  kill = process.kill,
  spawn = spawnProcess,
  readVersion,
} = {}) {
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  const nodeExec = override !== '' ? override : execPath
  // A caller-supplied reader receives the target name too, so one injected
  // reader can serve any package; the default reads the installed version of
  // exactly the package being updated.
  const readInstalled = typeof readVersion === 'function'
    ? (dir) => readVersion(dir, packageName)
    : (dir) => readInstalledPackageVersion(dir, packageName)
  const before = readInstalled(cwd)
  return new Promise((resolvePromise) => {
    let settled = false
    let timedOut = false
    let stdoutText = ''
    let stderrText = ''
    let timer = null
    let killTimer = null
    let settleTimer = null
    const timeoutResult = () => ({
      ok: false,
      code: 'update-timeout',
      detail: `更新超时（${Math.round(timeoutMs / 1000)} 秒）`,
    })
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      if (settleTimer !== null) clearTimeout(settleTimer)
      resolvePromise(result)
    }
    let child
    try {
      child = spawn(nodeExec, [pnpmPath, 'update', packageName], {
        cwd,
        env: sanitizePnpmEnv(env, { nodeExec }),
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ ok: false, code: 'update-failed', detail: error instanceof Error ? error.message : String(error) })
      return
    }
    if (child === null || typeof child !== 'object') {
      finish({ ok: false, code: 'update-failed', detail: 'spawn returned no child process' })
      return
    }
    const grouped = platform !== 'win32'
    const recordedRun = Number.isSafeInteger(child.pid) && child.pid > 0
      ? recordPluginManagerRun(cwd, child.pid, grouped)
      : false
    const escalateToKill = () => {
      killProcessTree(child, 'SIGKILL', { platform, kill })
      if (killSettleMs > 0) {
        settleTimer = setTimeout(() => { finish(timeoutResult()) }, killSettleMs)
      } else {
        finish(timeoutResult())
      }
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child, 'SIGTERM', { platform, kill })
        if (killGraceMs > 0) {
          killTimer = setTimeout(escalateToKill, killGraceMs)
        } else {
          escalateToKill()
        }
      }, timeoutMs)
    }
    child.stdout?.on?.('data', (chunk) => {
      if (stdoutText.length < MAX_OUTPUT_CHARS * 2) stdoutText += String(chunk)
    })
    child.stderr?.on?.('data', (chunk) => {
      if (stderrText.length < MAX_OUTPUT_CHARS * 2) stderrText += String(chunk)
    })
    child.on?.('error', (error) => {
      if (timedOut) {
        // Do not remove run.json on timedOut error: the process tree may still be alive.
        finish(timeoutResult())
        return
      }
      if (recordedRun) clearPluginManagerRunIfExited(cwd, child.pid, grouped, { platform, kill })
      finish({ ok: false, code: 'update-failed', detail: error instanceof Error ? error.message : String(error) })
    })
    child.on?.('close', (status) => {
      if (recordedRun) clearPluginManagerRunIfExited(cwd, child.pid, grouped, { platform, kill })
      if (timedOut) {
        finish(timeoutResult())
        return
      }
      if (status !== 0) {
        const err = truncateText(stderrText, MAX_OUTPUT_CHARS)
        const out = truncateText(stdoutText, MAX_OUTPUT_CHARS)
        const detail = err !== '' ? err : out
        finish({
          ok: false,
          code: 'update-failed',
          detail: detail === '' ? `退出码 ${status ?? 'null'}` : `退出码 ${status ?? 'null'}：${detail}`,
        })
        return
      }
      const after = readInstalled(cwd)
      finish({ ok: true, before, after })
    })
  })
}

export function runUpdate(argv = [], {
  cwd = process.cwd(),
  env = process.env,
  spawn = spawnSync,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
} = {}) {
  if (argv.length > 0) {
    stderr('usage: easydsh-update')
    return 2
  }
  const before = readInstalledVersion(cwd)
  const pnpm = env.npm_execpath
  if (!pnpm) {
    stderr('easydsh: run through `dsh plugin`')
    return 1
  }
  if (!PNPM_JS_ENTRY_RE.test(basename(pnpm))) {
    stderr(`easydsh: npm_execpath 不是 pnpm 的 JS 入口（${pnpm}）；请在 dsh plugin 环境中运行：dsh plugin --profile desktop exec easydsh-update`)
    return 1
  }
  const result = spawn(process.execPath, [pnpm, 'update', PACKAGE_NAME], {
    cwd,
    stdio: 'inherit',
    env,
  })
  if (result.error) {
    stderr(`easydsh: ${result.error.message}`)
    return 1
  }
  if (result.status !== 0) return result.status ?? 1

  const after = readInstalledVersion(cwd)
  if (after === '') stdout('EasyDSH 未安装')
  else if (before === after) stdout(`EasyDSH 版本未变化：${after}`)
  else stdout(`EasyDSH 已更新：${before || '未知'} → ${after}`)
  return 0
}
