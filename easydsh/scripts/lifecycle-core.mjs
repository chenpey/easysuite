import { spawn as spawnProcess, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const PACKAGE_NAME = 'easydsh'

/** Desktop platforms the restart helper can quit and reopen DSH on. */
export const RESTART_PLATFORMS = ['darwin', 'win32', 'linux']

/** Longest npm package name accepted as an update target. */
const MAX_PACKAGE_NAME_LENGTH = 214
/**
 * npm package name accepted as a `pnpm update` target: plain or scoped, never
 * starting with `-` and free of whitespace or path separators, so a dependency
 * key from a profile manifest can never turn into a pnpm option or extra token.
 */
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/iu

export function isPackageName(value) {
  return typeof value === 'string' && value.length <= MAX_PACKAGE_NAME_LENGTH && PACKAGE_NAME_RE.test(value)
}

/** Bundle id of the DSH desktop app, read from its Info.plist. */
export const DSH_BUNDLE_ID = 'com.deepseek.dsh'

/** `npm_execpath` basenames that are a pnpm JS entry runnable through node. */
export const PNPM_JS_ENTRY_RE = /^pnpm(?:[-.]?\w+)?\.(?:c?js|mjs)$/iu

/** Profile-dir file the detached restart helper writes its output into. */
export const RESTART_LOG_FILENAME = 'easydsh-restart.log'
/** Profile-dir file the detached restart helper reports its phase into. */
export const RESTART_STATUS_FILENAME = 'easydsh-restart-status.json'
/** Profile-dir file the Host refreshes while it holds the restart lock. */
export const RESTART_BUSY_FILENAME = 'easydsh-restart-busy.json'
/**
 * Profile-dir file holding the outcome of the last restart regardless of the
 * Host boot, so the next Host process can still explain a restart that never
 * finished. Same whitelist as the status file, without `bootId`.
 */
export const RESTART_LAST_FILENAME = 'easydsh-restart-last.json'
/** Fixed startup settle so the HTTP 202 response flushes before any AppleEvent. */
export const HELPER_SETTLE_MS = 1500
/** Upper bound for `pnpm update easydsh` inside the helper. */
export const UPDATE_TIMEOUT_MS = 120_000
export const RESTART_STATUS_PHASES = ['updating', 'restarting', 'done', 'failed']
/** Fixed failure codes in the status file; never paths, commands or output. */
export const RESTART_STATUS_CODES = ['update-failed', 'pnpm-missing', 'automation-denied', 'quit-timeout', 'open-failed', 'busy-again', 'unknown']
/** Fixed `state` values of the Host's busy marker. */
export const RESTART_BUSY_STATES = ['idle', 'busy', 'unknown']
/** A busy marker older than this is stale, so the helper keeps the current state. */
export const RESTART_BUSY_STALE_MS = 30_000
const MAX_STDERR_CHARS = 2000

/** pnpm JS entries bundled with the DSH desktop runtime, relative to an ancestor of the node binary. */
const RUNTIME_PNPM_PATHS = [
  join('Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
  join('runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'),
]
const MAX_ANCESTOR_LEVELS = 8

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

// --- helper-side update, env, status ---------------------------------------

/**
 * Locate the pnpm JS entry bundled with the DSH desktop runtime by walking up
 * from the node executable (or the Electron binary acting as Node). The helper
 * never relies on `npm_execpath`, which only exists inside `dsh plugin exec`.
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

/** Copy the ambient env for the helper: drop Cloudflare/Tunnel secrets, run Electron as Node. */
export function sanitizeHelperEnv(ambient) {
  const env = { ...(ambient ?? {}) }
  for (const key of Object.keys(env)) {
    if (/^(?:TUNNEL_|CLOUDFLARE_)/iu.test(key)) delete env[key]
  }
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** Build the fixed-shape status payload written to `easydsh-restart-status.json`. */
export function buildRestartStatus({ bootId = '', phase, code, startedAt, finishedAt } = {}) {
  const payload = {
    bootId: typeof bootId === 'string' ? bootId : '',
    phase: RESTART_STATUS_PHASES.includes(phase) ? phase : 'failed',
  }
  if (typeof code === 'string' && RESTART_STATUS_CODES.includes(code)) payload.code = code
  if (Number.isFinite(startedAt)) payload.startedAt = startedAt
  if (Number.isFinite(finishedAt)) payload.finishedAt = finishedAt
  return payload
}

/**
 * Build the fixed-shape cross-boot summary written to `easydsh-restart-last.json`:
 * the same phase/code/time whitelist as the boot-scoped status file, minus
 * `bootId` (and never paths or output), so it stays meaningful across boots.
 */
export function buildRestartSummary({ phase, code, startedAt, finishedAt } = {}) {
  const payload = { phase: RESTART_STATUS_PHASES.includes(phase) ? phase : 'failed' }
  if (typeof code === 'string' && RESTART_STATUS_CODES.includes(code)) payload.code = code
  if (Number.isFinite(startedAt)) payload.startedAt = startedAt
  if (Number.isFinite(finishedAt)) payload.finishedAt = finishedAt
  return payload
}

/** Atomically replace one profile-dir JSON file (temp + rename) with mode 0o600. */
function writeAtomicJsonFile(dir, filename, payload) {
  const target = join(dir, filename)
  const temp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(payload)}\n`, { mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch {}
    renameSync(temp, target)
    try { chmodSync(target, 0o600) } catch {}
    return true
  } catch {
    try { unlinkSync(temp) } catch {}
    return false
  }
}

/** Atomically replace the status file (temp + rename) with mode 0o600. */
export function writeRestartStatus(dir, payload) {
  return writeAtomicJsonFile(dir, RESTART_STATUS_FILENAME, payload)
}

/** Atomically replace the last-restart summary (temp + rename) with mode 0o600. */
export function writeRestartSummary(dir, payload) {
  return writeAtomicJsonFile(dir, RESTART_LAST_FILENAME, payload)
}

/**
 * Build the fixed-shape busy marker the Host refreshes while it holds the
 * restart lock: only `bootId`, `state` and `at`, never paths or output.
 */
export function buildRestartBusyMarker({ bootId = '', state, at } = {}) {
  return {
    bootId: typeof bootId === 'string' ? bootId : '',
    state: RESTART_BUSY_STATES.includes(state) ? state : 'unknown',
    at: Number.isFinite(at) ? at : 0,
  }
}

/** Atomically replace the busy marker (temp + rename) with mode 0o600. */
export function writeRestartBusyMarker(dir, payload) {
  return writeAtomicJsonFile(dir, RESTART_BUSY_FILENAME, payload)
}

/**
 * Read the Host's busy marker; only `state` and `at` are trusted. An unreadable
 * or non-object file is null and an unknown `state` becomes `unknown`, so a
 * damaged marker can never read as idle. With an expected boot id, a marker
 * written by a previous Host process reads as null instead of being trusted.
 * @returns `{ state, at }` or null.
 */
export function readRestartBusyMarker(dir, readFile = (file) => readFileSync(file, 'utf8'), expectedBootId = '') {
  if (typeof dir !== 'string' || dir === '') return null
  let parsed
  try {
    parsed = JSON.parse(readFile(join(dir, RESTART_BUSY_FILENAME)))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (expectedBootId !== '' && parsed.bootId !== expectedBootId) return null
  return {
    state: RESTART_BUSY_STATES.includes(parsed.state) ? parsed.state : 'unknown',
    at: Number.isFinite(parsed.at) ? parsed.at : 0,
  }
}

function truncateText(text, max) {
  const value = typeof text === 'string' ? text.trim() : ''
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/**
 * Parse `EASYDSH_RESTART_PACKAGES`: comma-separated package names, trimmed and
 * deduplicated in order. Empty, whitespace-only or non-string values yield an
 * empty list, which means "do not update anything".
 */
export function parseRestartPackages(value) {
  if (typeof value !== 'string') return []
  const names = []
  for (const part of value.split(',')) {
    const name = part.trim()
    if (name === '' || names.includes(name)) continue
    names.push(name)
  }
  return names
}

/**
 * Update one or more installed plugins from inside the detached helper with a
 * single `pnpm update <names...>` run. `packages` defaults to EasyDSH itself;
 * an empty list spawns nothing. Unlike `runUpdate` (the `dsh plugin exec` CLI),
 * this resolves its own node and pnpm entry, captures the update output for the
 * restart log instead of inheriting stdio, and never throws: any failure
 * returns a fixed code so the caller can refuse to quit/open and report
 * `failed`.
 * @returns `{ ok: true, results: [{ name, before, after }] }` or `{ ok: false, code }`.
 */
export function runUpdateInHelper({
  packages = [PACKAGE_NAME],
  env = process.env,
  execPath = process.execPath,
  cwd = process.cwd(),
  exec = defaultExec,
  exists = existsSync,
  readVersion = readInstalledPackageVersion,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
} = {}) {
  const names = []
  for (const item of Array.isArray(packages) ? packages : []) {
    const name = typeof item === 'string' ? item.trim() : ''
    if (!isPackageName(name)) {
      stderr('easydsh: 更新目标不是有效的插件名')
      return { ok: false, code: 'update-failed' }
    }
    if (!names.includes(name)) names.push(name)
  }
  if (names.length === 0) return { ok: true, results: [] }
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  const nodeExec = override !== '' ? override : execPath
  const pnpmPath = resolveBundledPnpm({ env, execPath, exists })
  if (pnpmPath === null) {
    stderr('easydsh: 找不到随 DSH 安装的 pnpm 入口，无法自动更新插件')
    return { ok: false, code: 'pnpm-missing' }
  }
  const before = names.map((name) => ({ name, version: readVersion(cwd, name) }))
  const result = exec(nodeExec, [pnpmPath, 'update', ...names], {
    timeoutMs: UPDATE_TIMEOUT_MS,
    env: { ...(env ?? {}), ELECTRON_RUN_AS_NODE: '1' },
  })
  if (result.timedOut === true) {
    stderr(`easydsh: 更新插件超时（${Math.round(UPDATE_TIMEOUT_MS / 1000)} 秒）`)
    return { ok: false, code: 'update-failed' }
  }
  if (result.errorCode) {
    stderr(`easydsh: 无法启动更新命令（${result.errorCode}）`)
    return { ok: false, code: 'update-failed' }
  }
  if (result.status !== 0) {
    // pnpm prints several diagnostics (and sometimes the whole error) on stdout,
    // so keep the stderr tail and fall back to stdout when stderr says nothing.
    const errText = truncateText(String(result.stderr ?? ''), MAX_STDERR_CHARS)
    const outText = truncateText(String(result.stdout ?? ''), MAX_STDERR_CHARS)
    const output = errText !== '' ? errText : outText
    stderr(`easydsh: 更新插件失败（退出码 ${result.status ?? 'null'}）${output === '' ? '' : `：${output}`}`)
    return { ok: false, code: 'update-failed' }
  }
  const results = before.map(({ name, version }) => {
    const after = readVersion(cwd, name)
    if (after === '') stdout(`${name} 未安装`)
    else if (version === after) stdout(`${name} 版本未变化：${after}`)
    else stdout(`${name} 已更新：${version || '未知'} → ${after}`)
    return { name, before: version, after }
  })
  return { ok: true, results }
}

// --- restart -----------------------------------------------------------------

const OSASCRIPT = '/usr/bin/osascript'
const OPEN = '/usr/bin/open'
const PROBE_TIMEOUT_MS = 10_000
const QUIT_TIMEOUT_MS = 20_000
const OPEN_TIMEOUT_MS = 10_000
const ACTIVATE_TIMEOUT_MS = 10_000
const EXIT_POLL_INTERVAL_MS = 250
/**
 * Wall-clock budget for waiting until DSH really exited on macOS. The
 * LaunchServices view goes "not running" as soon as the app starts terminating,
 * while the process itself has been observed tearing down for well over a
 * minute, so the wait is measured on the process, not on that view.
 */
export const EXIT_WAIT_MS = 120_000
/** Poll budget of the macOS exit wait (EXIT_WAIT_MS at EXIT_POLL_INTERVAL_MS). */
const EXIT_WAIT_LIMIT = EXIT_WAIT_MS / EXIT_POLL_INTERVAL_MS
/**
 * Settle after DSH exited and before it is reopened, so LaunchServices, the
 * app's single-instance lock and its loopback port are released first.
 */
export const LAUNCH_SETTLE_MS = 1500
/** Poll cadence for verifying a relaunch (macOS, Windows, Linux). */
export const LAUNCH_VERIFY_INTERVAL_MS = 250
/** Poll budget for verifying a relaunch (macOS, Windows, Linux): 250 ms * 80 = 20 s. */
export const LAUNCH_VERIFY_LIMIT = 80
/**
 * Verification window of one macOS `open` attempt: 250 ms * 100 = 25 s, longer
 * than the 20×1 s Chromium devotes to notifying a previous instance before it
 * takes the lock over, so one attempt always gets its full chance.
 */
export const LAUNCH_ATTEMPT_LIMIT = 100
/**
 * Wall-clock budget for the macOS relaunch, counted from the first `open` call:
 * an `open` that exits 0 does not prove a start (LaunchServices may hand the
 * request to an app that is still quitting, and the new instance then loses the
 * single-instance race and exits silently), so the relaunch is retried across
 * this window. Retrying is safe: DSH takes its own single-instance lock, so a
 * second `open` can never run two instances.
 */
export const LAUNCH_RETRY_WINDOW_MS = 100_000
/** Attempts are capped independently of the wall clock, so a stopped clock can never loop. */
export const LAUNCH_MAX_ATTEMPTS = 4
/** Path segment that marks a macOS app executable inside its bundle. */
const MAC_BUNDLE_SUFFIX = '/Contents/MacOS/'
const NOT_AUTHORIZED_RE = /-1743|errAEEventNotPermitted|Not authorized/u
/** AppleScript cannot resolve the bundle id, so the app is not installed or not registered. */
const UNKNOWN_APPLICATION_RE = /-1728|Can['’]t get application/iu

/** Default synchronous command runner for `runRestart`; never throws. */
function defaultExec(file, args, { timeoutMs, env } = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: timeoutMs, env, stdio: ['ignore', 'pipe', 'pipe'] })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timedOut: result.error?.code === 'ETIMEDOUT',
    errorCode: result.error?.code ?? null,
  }
}

/** Default synchronous wait for `runRestart` (no event loop needed). */
function defaultSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Ask LaunchServices whether DSH runs right now.
 * A failed or timed-out probe is `unknown`, never `stopped`: the caller must not
 * reopen blindly, or `open` would only raise the instance that is still alive.
 * @returns 'running' | 'stopped' | 'unknown'.
 */
function probeDshState(exec, env) {
  const result = exec(OSASCRIPT, ['-e', `application id "${DSH_BUNDLE_ID}" is running`], { timeoutMs: PROBE_TIMEOUT_MS, env })
  if (result.timedOut === true || result.errorCode) return 'unknown'
  const printed = String(result.stdout ?? '').trim()
  if (result.status === 0 && printed === 'true') return 'running'
  if (result.status === 0 && printed === 'false') return 'stopped'
  if (UNKNOWN_APPLICATION_RE.test(String(result.stderr ?? ''))) return 'stopped'
  return 'unknown'
}

/**
 * Which pid currently holds the desktop app's Electron single-instance lock, or
 * null when nothing holds it. The lock is a symlink to `<hostname>-<pid>` in the
 * app's Electron userData directory, so its holder is exactly the instance that
 * would turn a relaunch into a silent exit.
 * shortcut: the userData directory name is the packaged product name of the app;
 * widen this lookup if DSH ever ships under another product name.
 */
export function readDshSingletonPid({ home = homedir(), readLink = readlinkSync } = {}) {
  try {
    const target = String(readLink(join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'SingletonLock')))
    const pid = Number.parseInt(target.slice(target.lastIndexOf('-') + 1), 10)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** Wait up to 20 s for DSH to exit after the quit AppleEvent, on the LaunchServices view alone. */
function waitForDshExit(exec, sleep, env) {
  for (let tick = 0; tick < LAUNCH_VERIFY_LIMIT; tick += 1) {
    sleep(EXIT_POLL_INTERVAL_MS)
    const state = probeDshState(exec, env)
    if (state === 'stopped') return 'stopped'
    if (state === 'unknown') return 'unknown'
  }
  return 'timeout'
}

/**
 * Whether the kernel still knows this pid. A missing pid (`ESRCH`) is the only
 * evidence that DSH really exited: the LaunchServices view flips to "not
 * running" while the app can still be tearing down for over a minute, and any
 * relaunch inside that window dies on the app's own single-instance lock.
 * A permission error means the pid exists, so it counts as running.
 */
function defaultIsProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/**
 * Wait for the macOS app process to really exit after the quit AppleEvent.
 * The Host hands its own parent (the app main process) over as
 * `EASYDSH_RESTART_PID`, and the Electron single-instance lock names the
 * instance that would reject a relaunch; the lock holder wins when the two
 * disagree, because a intermediate wrapper process can outlive or precede the
 * real main process. Without either pid the LaunchServices view is the only
 * signal available, and the caller keeps its old fail-closed handling of an
 * unreadable probe.
 * @returns `{ state: 'stopped' | 'timeout' | 'unknown', tracked, waitedMs }`.
 */
function waitForMacDshExit({ env, exec, sleep, now, isProcessAlive, readSingletonPid, stderr }) {
  const startedAt = now()
  const provided = parseRestartPid(typeof env?.EASYDSH_RESTART_PID === 'string' ? env.EASYDSH_RESTART_PID : '')
  const lockPid = readSingletonPid()
  let pid = provided ?? lockPid
  if (provided !== null && lockPid !== null && provided !== lockPid) {
    stderr(`easydsh: 宿主导入的进程 pid 与单实例锁持有进程不一致（${provided} ≠ ${lockPid}），按单实例锁为准`)
    pid = lockPid
  }
  if (pid === null) {
    return { state: waitForDshExit(exec, sleep, env), tracked: false, waitedMs: now() - startedAt }
  }
  const deadline = startedAt + EXIT_WAIT_MS
  for (let tick = 0; tick < EXIT_WAIT_LIMIT; tick += 1) {
    sleep(EXIT_POLL_INTERVAL_MS)
    if (isProcessAlive(pid) === false) return { state: 'stopped', tracked: true, waitedMs: now() - startedAt }
    if (now() >= deadline) break
  }
  return { state: 'timeout', tracked: true, waitedMs: now() - startedAt }
}

/**
 * Bundle directory (`.../X.app`) of a macOS app executable
 * (`.../X.app/Contents/MacOS/<binary>`); '' when the path is not inside such a
 * bundle or the bundle itself does not exist. `exists` is injectable so the
 * check stays testable off macOS.
 */
export function macBundlePath(appExecutable, { exists = existsSync } = {}) {
  if (typeof appExecutable !== 'string') return ''
  const trimmed = appExecutable.trim()
  const index = trimmed.lastIndexOf(MAC_BUNDLE_SUFFIX)
  if (index <= 0) return ''
  const bundle = trimmed.slice(0, index)
  return exists(bundle) ? bundle : ''
}

/**
 * Wait for a relaunched DSH to report running until `deadline` (wall clock, at
 * most `limit` polls). A single unreadable probe is retried (cold starts are
 * slow), and a window that ends while still unreadable reports `unknown` so the
 * caller never opens a second instance of an app it cannot see.
 * @returns 'running' | 'stopped' | 'unknown'.
 */
function waitForDshLaunch(exec, sleep, env, now, deadline, limit = LAUNCH_VERIFY_LIMIT) {
  let last = 'unknown'
  for (let tick = 0; tick < limit; tick += 1) {
    sleep(LAUNCH_VERIFY_INTERVAL_MS)
    last = probeDshState(exec, env)
    if (last === 'running') return 'running'
    if (now() >= deadline) break
  }
  return last === 'unknown' ? 'unknown' : 'stopped'
}

/** Replace absolute paths (and the app bundle we passed) with placeholders. */
function redactPathText(text, extra = []) {
  let redacted = String(text ?? '')
  for (const value of extra) {
    if (typeof value === 'string' && value !== '') redacted = redacted.split(value).join('<app>')
  }
  // Any remaining absolute path (open echoes the bundle path on failure).
  redacted = redacted.replace(/\/(?:Users|Applications|Volumes|private|opt|tmp)[^\s'"]*/gu, '<path>')
  return redacted
}

/** Why one `open` call failed, for the restart log; paths are redacted. */
function openFailureText(result, { bundlePath = '' } = {}) {
  if (result.timedOut === true) return `超时（${Math.round(OPEN_TIMEOUT_MS / 1000)} 秒）`
  if (result.errorCode) return `无法启动（${result.errorCode}）`
  const errText = truncateText(redactPathText(result.stderr, [bundlePath]), MAX_STDERR_CHARS)
  const outText = truncateText(redactPathText(result.stdout, [bundlePath]), MAX_STDERR_CHARS)
  const output = errText !== '' ? errText : outText
  return `退出码 ${result.status ?? 'null'}${output === '' ? '' : `：${output}`}`
}

/** Bring the reopened app to the front; a failure only goes to the log. */
function activateMacDsh(exec, env, stderr) {
  const result = exec(OSASCRIPT, ['-e', `tell application id "${DSH_BUNDLE_ID}" to activate`], {
    timeoutMs: ACTIVATE_TIMEOUT_MS,
    env,
  })
  if (result.timedOut === true || result.errorCode || result.status !== 0) {
    stderr('easydsh: DSH 已重新打开，但未能激活到前台')
  }
}

/**
 * Reopen DSH on macOS and confirm it is really running. `open` exiting 0 only
 * means LaunchServices accepted the request: it may just raise the instance
 * that is still quitting, or the new instance may exit at once on the old
 * instance's single-instance lock, so nothing is reported as a success until
 * the bundle probes as running. One `open` is therefore not enough: the app's
 * bundle path and its bundle id are retried alternately for
 * LAUNCH_RETRY_WINDOW_MS, each attempt verifying for up to LAUNCH_ATTEMPT_LIMIT polls,
 * and the restart only fails once that whole window never saw DSH running.
 * Retrying is safe because DSH takes its own single-instance lock, so a second
 * `open` can only raise the instance that is already there.
 * @returns 'running' | 'stopped' | 'unknown'; `unknown` never triggers another
 *   open, so the helper cannot start a second instance of an app it cannot see.
 */
function launchMacDsh({ env, exec, execPath, exists, sleep, stderr, now, readSingletonPid = readDshSingletonPid }) {
  if (LAUNCH_SETTLE_MS > 0) sleep(LAUNCH_SETTLE_MS)
  const override = typeof env?.DSH_DESKTOP_NODE_EXECUTABLE === 'string' ? env.DSH_DESKTOP_NODE_EXECUTABLE.trim() : ''
  const bundlePath = macBundlePath(override !== '' ? override : execPath, { exists })
  const attempts = bundlePath === ''
    ? [['-n', '-b', DSH_BUNDLE_ID]]
    : [['-n', bundlePath], ['-n', '-b', DSH_BUNDLE_ID]]
  const startedAt = now()
  const deadline = startedAt + LAUNCH_RETRY_WINDOW_MS
  for (let attempt = 0; attempt < LAUNCH_MAX_ATTEMPTS; attempt += 1) {
    const opened = exec(OPEN, attempts[attempt % attempts.length], { timeoutMs: OPEN_TIMEOUT_MS, env })
    if (opened.timedOut === true || opened.errorCode || opened.status !== 0) {
      // A rejected `open` says nothing about the other launch variant, so the
      // remaining attempts and the rest of the window are still used.
      stderr(`easydsh: 无法自动打开 DSH（${openFailureText(opened, { bundlePath })}）`)
      if (now() >= deadline) break
      continue
    }
    const verified = waitForDshLaunch(exec, sleep, env, now,
      Math.min(deadline, now() + LAUNCH_ATTEMPT_LIMIT * LAUNCH_VERIFY_INTERVAL_MS), LAUNCH_ATTEMPT_LIMIT)
    if (verified === 'running') {
      activateMacDsh(exec, env, stderr)
      return 'running'
    }
    if (verified === 'unknown') {
      stderr('easydsh: 已请求打开 DSH，但无法确认它是否已启动；请检查 DSH 或手动打开')
      return 'unknown'
    }
    // Which process holds the single-instance lock tells the next diagnosis
    // apart: a lock holder means a started instance exited on that lock, while
    // no holder means no instance got as far as taking it.
    const lockPid = readSingletonPid()
    const lockText = lockPid === null ? '无' : String(lockPid)
    stderr(`easydsh: 第 ${attempt + 1} 次打开请求后仍未确认 DSH 正在运行（已等待 ${Math.round((now() - startedAt) / 1000)} 秒，单实例锁持有进程：${lockText}）`)
    if (now() >= deadline) break
  }
  return 'stopped'
}

// --- non-macOS restart (Windows / Linux) ------------------------------------

/** Longest wait for one platform process command (probe, quit request, kill). */
const PLATFORM_COMMAND_TIMEOUT_MS = 10_000
/** Poll cadence and budget for waiting on the DSH PID: 250 ms * 40 = 10 s. */
const PLATFORM_EXIT_POLL_INTERVAL_MS = 250
const PLATFORM_EXIT_POLL_LIMIT = 40
const LINUX_KILL = '/bin/kill'
const MAX_ANCESTOR_STEPS = 32
/** Chromium child processes carry `--type=...` in their command line. */
const CHROMIUM_CHILD_ARG = '--type='

/**
 * Parse a positive decimal PID (env value or command output); null for empty,
 * non-numeric, zero, negative or out-of-range values.
 */
export function parseRestartPid(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^[1-9]\d*$/u.test(trimmed)) return null
  const pid = Number(trimmed)
  return Number.isSafeInteger(pid) ? pid : null
}

/** Parent PID from `/proc/<pid>/stat`; null when unreadable. */
function readProcParentPid(pid, readText = (file) => readFileSync(file, 'utf8')) {
  try {
    const stat = readText(`/proc/${pid}/stat`)
    // Field 2 (`comm`) may hold spaces or parentheses, so parse after the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ppid = Number(fields[1])
    return Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null
  } catch {
    return null
  }
}

/** Command line from `/proc/<pid>/cmdline` (NUL separated); null when unreadable. */
function readProcCmdline(pid, readText = (file) => readFileSync(file, 'utf8')) {
  try {
    return readText(`/proc/${pid}/cmdline`)
  } catch {
    return null
  }
}

/** This process and its ancestors: PIDs that Linux discovery must never pick. */
function restartAncestorPids({ startPid = process.pid, readStat = readProcParentPid } = {}) {
  const pids = new Set()
  let pid = startPid
  for (let step = 0; step < MAX_ANCESTOR_STEPS && Number.isSafeInteger(pid) && pid > 0 && !pids.has(pid); step += 1) {
    pids.add(pid)
    const parent = readStat(pid)
    pid = parent === null || parent === pid ? 0 : parent
  }
  return pids
}

/**
 * Absolute `%SystemRoot%\System32\<name>.exe` when it exists, else the bare
 * tool name. `exists` is injectable so the choice stays testable off Windows.
 */
function resolveWindowsSystemTool(name, { env, exists }) {
  const root = typeof env?.SystemRoot === 'string' ? env.SystemRoot.trim() : ''
  if (root === '') return name
  const candidate = join(root, 'System32', `${name}.exe`)
  return exists(candidate) ? candidate : name
}

/** Split one `tasklist /FO CSV` line; null when the line is not CSV. */
function parseTasklistCsvLine(line) {
  if (!line.startsWith('"')) return null
  const fields = []
  let field = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (!quoted) {
      if (char === '"') quoted = true
      else if (char === ',') { fields.push(field.trim()); field = '' }
      else field += char
    } else if (char !== '"') {
      field += char
    } else if (line[index + 1] === '"') {
      field += '"'
      index += 1
    } else {
      quoted = false
    }
  }
  fields.push(field.trim())
  return fields
}

/** Whether a `tasklist` row (table or CSV output) names this exact PID. */
function tasklistReportsPid(stdout, pid) {
  const wanted = String(pid)
  for (const raw of String(stdout ?? '').split(/\r?\n/u)) {
    const line = raw.trim()
    if (line === '') continue
    const fields = parseTasklistCsvLine(line)
    if (fields !== null) {
      if (fields.includes(wanted)) return true
      continue
    }
    if (line.split(/\s+/u).includes(wanted)) return true
  }
  return false
}

/**
 * Whether a DSH PID is still alive, read from the platform process table
 * (`tasklist` on Windows) or signal 0 (`kill -0` on Linux). A failed or
 * timed-out probe is `unknown`, never `stopped`: the caller must not relaunch
 * over an instance it could not inspect.
 * @returns 'running' | 'stopped' | 'unknown'.
 */
function probePlatformPid(platform, pid, { env, exec, exists }) {
  if (platform === 'win32') {
    const tool = resolveWindowsSystemTool('tasklist', { env, exists })
    const result = exec(tool, ['/FI', `PID eq ${pid}`, '/NH'], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
    if (result.timedOut === true || result.errorCode || result.status !== 0) return 'unknown'
    return tasklistReportsPid(result.stdout, pid) ? 'running' : 'stopped'
  }
  const result = exec(LINUX_KILL, ['-0', String(pid)], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
  if (result.timedOut === true || result.errorCode || typeof result.status !== 'number') return 'unknown'
  return result.status === 0 ? 'running' : 'stopped'
}

/**
 * Find the running DSH main process when no PID was handed over. The answer is
 * three-state so a failed or ambiguous probe is never mistaken for "not
 * running": exactly one candidate is `found`, none is `stopped`, and two or
 * more (or any command failure) is `unknown`, which fails closed.
 * - Windows lists `tasklist` CSV rows for the image name and drops this process.
 * - Linux matches the regex-escaped `execPath` with `pgrep -f`, drops this
 *   process and its ancestors, and drops Chromium child processes (`--type=`).
 * @returns `{ state: 'found', pid }` | `{ state: 'stopped' }` | `{ state: 'unknown' }`.
 */
function discoverDshPid(platform, { env, exec, execPath, exists, readStat, readCmdline }) {
  return platform === 'win32'
    ? discoverWindowsDshPid({ env, exec, execPath, exists })
    : discoverLinuxDshPid({ env, exec, execPath, readStat, readCmdline })
}

/** One candidate is found, none is stopped, several cannot be told apart. */
function discoveryResult(pids) {
  if (pids.length === 0) return { state: 'stopped' }
  if (pids.length === 1) return { state: 'found', pid: pids[0] }
  return { state: 'unknown' }
}

function discoverWindowsDshPid({ env, exec, execPath, exists }) {
  const imageName = typeof execPath === 'string' && execPath !== '' ? basename(execPath) : ''
  if (imageName === '') return { state: 'unknown' }
  const tool = resolveWindowsSystemTool('tasklist', { env, exists })
  const result = exec(tool, ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
    env,
  })
  if (result.timedOut === true || result.errorCode || result.status !== 0) return { state: 'unknown' }
  const pids = new Set()
  for (const raw of String(result.stdout ?? '').split(/\r?\n/u)) {
    const fields = parseTasklistCsvLine(raw.trim())
    if (fields === null) continue
    const pid = parseRestartPid(fields[1] ?? '')
    // The helper itself matches the image name when it runs under that binary.
    if (pid !== null && pid !== process.pid) pids.add(pid)
  }
  return discoveryResult([...pids])
}

/** Escape regex metacharacters so an absolute path matches literally in `pgrep -f`. */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function discoverLinuxDshPid({ env, exec, execPath, readStat, readCmdline }) {
  if (typeof execPath !== 'string' || execPath === '') return { state: 'unknown' }
  const result = exec('pgrep', ['-f', escapeRegex(execPath)], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
  if (result.timedOut === true || result.errorCode) return { state: 'unknown' }
  // pgrep exits 0 with matches and 1 without; any other status is a probe failure.
  if (result.status !== 0 && result.status !== 1) return { state: 'unknown' }
  const excluded = restartAncestorPids({ readStat })
  const pids = new Set()
  for (const line of String(result.stdout ?? '').split(/\r?\n/u)) {
    const pid = parseRestartPid(line)
    if (pid === null || excluded.has(pid)) continue
    const cmdline = readCmdline(pid)
    // A candidate whose command line cannot be read cannot be told apart from a
    // Chromium child, so discovery fails closed instead of guessing.
    if (typeof cmdline !== 'string') return { state: 'unknown' }
    if (cmdline.includes(CHROMIUM_CHILD_ARG)) continue
    pids.add(pid)
  }
  return discoveryResult([...pids])
}

/**
 * Target DSH main process: the Host-provided `EASYDSH_RESTART_PID` when it is a
 * valid positive decimal, otherwise process discovery.
 * @returns `{ state: 'found', pid }` | `{ state: 'stopped' }` | `{ state: 'unknown' }`.
 */
function resolveRestartTarget(platform, { env, exec, execPath, exists, readStat, readCmdline }) {
  const provided = parseRestartPid(typeof env?.EASYDSH_RESTART_PID === 'string' ? env.EASYDSH_RESTART_PID : '')
  if (provided !== null) return { state: 'found', pid: provided }
  return discoverDshPid(platform, { env, exec, execPath, exists, readStat, readCmdline })
}

/** Basenames of Node/Electron runtimes that are never the DSH desktop app itself. */
const NODE_RUNTIME_BASENAMES = new Set(['node', 'node.exe', 'nodejs', 'nodejs.exe', 'electron', 'electron.exe'])

/**
 * Whether a path names a desktop app binary rather than a Node/Electron
 * runtime: relaunching the runtime alone would start an empty Node process that
 * exits at once while DSH stays closed.
 */
export function looksLikeDesktopApp(file) {
  if (typeof file !== 'string') return false
  const trimmed = file.trim()
  if (trimmed === '') return false
  const name = trimmed.split(/[\\/]/u).pop().toLowerCase()
  return !NODE_RUNTIME_BASENAMES.has(name)
}

/**
 * Executable used to relaunch DSH: the Linux AppImage when the app runs from
 * one (its mount path is temporary), then the app the Host injected for the
 * helper, then the desktop node executable and the helper's own executable.
 * Only a desktop-app-looking binary qualifies, so a terminal CLI run under
 * `node` never relaunches an empty Node; null when none qualifies.
 */
export function resolveAppExecutable({ platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  const candidates = []
  if (platform === 'linux') candidates.push(env?.APPIMAGE)
  candidates.push(env?.EASYDSH_RESTART_APP, env?.DSH_DESKTOP_NODE_EXECUTABLE, execPath)
  for (const candidate of candidates) {
    if (looksLikeDesktopApp(candidate)) return candidate.trim()
  }
  return null
}

/**
 * Environment for the relaunched app: the sanitized helper env minus
 * `ELECTRON_RUN_AS_NODE` and every `EASYDSH_RESTART_*` control variable, so DSH
 * starts as the desktop app instead of as a Node script.
 */
export function buildLaunchEnv(env) {
  const launchEnv = sanitizeHelperEnv(env)
  delete launchEnv.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(launchEnv)) {
    if (/^EASYDSH_RESTART_/u.test(key)) delete launchEnv[key]
  }
  return launchEnv
}

/** Ask the DSH main process to quit; Windows has no `/F` here on purpose. */
function requestPlatformQuit(platform, pid, { env, exec, exists }) {
  if (platform === 'win32') {
    const tool = resolveWindowsSystemTool('taskkill', { env, exists })
    return exec(tool, ['/PID', String(pid)], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
  }
  return exec(LINUX_KILL, ['-TERM', String(pid)], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
}

/**
 * Force-end only the DSH main process, never its children: the Host finishes
 * itself gracefully on `disconnect`. Windows must not pass `/T` for the same
 * reason (spawned children are outside Chromium's Job Object anyway).
 */
function forcePlatformKill(platform, pid, { env, exec, exists }) {
  if (platform === 'win32') {
    const tool = resolveWindowsSystemTool('taskkill', { env, exists })
    return exec(tool, ['/PID', String(pid), '/F'], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
  }
  return exec(LINUX_KILL, ['-KILL', String(pid)], { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
}

/** Poll up to 10 s for the PID to disappear; `unknown` on the first unclear probe. */
function waitForPlatformExit(platform, pid, { env, exec, exists, sleep }) {
  for (let tick = 0; tick < PLATFORM_EXIT_POLL_LIMIT; tick += 1) {
    sleep(PLATFORM_EXIT_POLL_INTERVAL_MS)
    const state = probePlatformPid(platform, pid, { env, exec, exists })
    if (state === 'stopped') return 'stopped'
    if (state === 'unknown') return 'unknown'
  }
  return 'timeout'
}

/** Trimmed string value of an env-like field; '' for anything else. */
function trimmedText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** A Linux AppImage relaunch cannot be matched by its own path once it runs. */
const APPIMAGE_SUFFIX_RE = /\.appimage$/iu

/**
 * How to ask the platform whether a relaunched DSH is alive, or null when no
 * trustworthy probe can be built:
 * - Windows lists the `tasklist` CSV rows of the launched image name.
 * - Linux matches the launched executable path with `pgrep -f`.
 * An AppImage relaunch cannot be verified from here: every start mounts a new
 * random directory and exports its own `$APPDIR`, so the `$APPDIR` inherited
 * from the old instance never matches the new one. The probe is therefore null
 * and the caller logs the start as unverified instead of guessing (and never
 * starts a second instance).
 */
function buildLivenessProbe(platform, { env, exists, launchExec, execPath }) {
  const target = trimmedText(launchExec) !== '' ? trimmedText(launchExec) : trimmedText(execPath)
  if (target === '') return null
  if (platform === 'win32') {
    const image = target.split(/[\\/]/u).pop()
    if (image === '') return null
    return {
      tool: resolveWindowsSystemTool('tasklist', { env, exists }),
      args: ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'],
    }
  }
  // shortcut: an AppImage start stays unverified; upgrade by reading the new
  // mount directory from the started process's own logs or a health endpoint.
  if (APPIMAGE_SUFFIX_RE.test(target) || (trimmedText(env?.APPIMAGE) !== '' && trimmedText(env?.APPIMAGE) === target)) return null
  return { tool: 'pgrep', args: ['-f', escapeRegex(target)] }
}

/**
 * Whether a relaunched DSH is alive, read from the platform process table
 * (`tasklist` CSV rows on Windows, `pgrep -f` on Linux). Every process in
 * `excludePids` — the old DSH main process, the helper itself and its ancestors
 * — is ignored, so a lingering old instance or the helper can never pose as a
 * fresh launch. A probe that cannot be built, times out or fails is `unknown`,
 * never `stopped`: the caller must not launch again over an instance it cannot
 * see. Shortcut: no child filtering here (Chromium renderers carry the same
 * image name and the same mount directory), upgrade if a leftover child of the
 * old instance ever reads as a fresh launch.
 * @returns 'running' | 'stopped' | 'unknown'.
 */
export function probeAppLiveness(platform, {
  env, exec, exists = existsSync, execPath = '', launchExec = '', excludePids,
} = {}) {
  const probe = buildLivenessProbe(platform, { env, exists, launchExec, execPath })
  if (probe === null) return 'unknown'
  const result = exec(probe.tool, probe.args, { timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS, env })
  if (result.timedOut === true || result.errorCode) return 'unknown'
  // pgrep exits 0 with matches and 1 without; tasklist exits 0 on a clean
  // listing. Any other status (or a missing one) is a probe failure.
  const okStatuses = platform === 'win32' ? [0] : [0, 1]
  if (!okStatuses.includes(result.status)) return 'unknown'
  const excluded = new Set(excludePids ?? [])
  excluded.add(process.pid)
  for (const raw of String(result.stdout ?? '').split(/\r?\n/u)) {
    const line = raw.trim()
    if (line === '') continue
    let pid = null
    if (platform === 'win32') {
      const fields = parseTasklistCsvLine(line)
      if (fields === null) continue
      pid = parseRestartPid(fields[1] ?? '')
    } else {
      pid = parseRestartPid(line)
    }
    if (pid !== null && !excluded.has(pid)) return 'running'
  }
  return 'stopped'
}

/**
 * Wait up to 20 s for a relaunched DSH to show up in the process table.
 * The budget is a wall-clock deadline, not just a tick count: one probe may
 * itself wait PLATFORM_COMMAND_TIMEOUT_MS, so 80 slow probes would otherwise
 * last minutes. A single unreadable probe is retried inside the same window (a
 * cold start is slow), and a window that ends unreadable reports `unknown` so
 * the caller never launches a second instance of an app it cannot see.
 * @returns 'running' | 'stopped' | 'unknown'.
 */
export function waitForAppLaunch(platform, {
  env, exec, exists, execPath, launchExec, excludePids, sleep, now,
}) {
  let last = 'unknown'
  const deadline = now() + LAUNCH_VERIFY_LIMIT * LAUNCH_VERIFY_INTERVAL_MS
  for (let tick = 0; tick < LAUNCH_VERIFY_LIMIT; tick += 1) {
    sleep(LAUNCH_VERIFY_INTERVAL_MS)
    last = probeAppLiveness(platform, { env, exec, exists, execPath, launchExec, excludePids })
    if (last === 'running') return 'running'
    if (now() >= deadline) break
  }
  return last === 'unknown' ? 'unknown' : 'stopped'
}

/**
 * Relaunch DSH detached and confirm it is really running; false when no desktop
 * app executable is known, the spawn fails or the app never shows up.
 *
 * `spawn` exiting is not a launch: the new process can die at once on the old
 * instance's single-instance lock or loopback port, on an AppImage that fails
 * to mount or on a session without a display. Sequence: settle, spawn, poll for
 * up to 20 s. `running` succeeds; `stopped` settles again and retries the spawn
 * exactly once, and a second `stopped` fails. An unreadable probe (`unknown`)
 * fails closed without a second spawn, because it cannot be told apart from an
 * instance that is already up. When no trustworthy probe can be built at all
 * (every Linux AppImage relaunch mounts a new random directory, so the inherited
 * `$APPDIR` never matches) one log line records that the start stayed unverified
 * and the launch is accepted, so such a start is never blocked:
 * shortcut: unverified AppImage launches count as started, upgrade once an
 * AppImage instance can be identified from the outside (health endpoint, lock
 * file or a mount directory the app reports itself).
 *
 * A spawn failure (e.g. ENOENT) is also reported asynchronously as `error`, so
 * the listener turns it into `open-failed` instead of crashing the helper.
 */
function launchPlatformDsh(platform, {
  env, exec, execPath, exists, excludePids, spawn, sleep, stderr, now, onAsyncError,
}) {
  const launchExec = resolveAppExecutable({ platform, env, execPath })
  if (launchExec === null) {
    stderr('easydsh: 无法确定 DSH 桌面应用可执行文件，请手动启动 DSH')
    return false
  }
  const probe = buildLivenessProbe(platform, { env, exists, launchExec, execPath })
  const spawnOnce = () => {
    try {
      const child = spawn(launchExec, [], { detached: true, stdio: 'ignore', env: buildLaunchEnv(env) })
      if (typeof child?.on === 'function') child.on('error', () => { onAsyncError?.() })
      if (child === null || typeof child !== 'object' || child.pid === undefined) throw new Error('spawn returned no child process')
      if (typeof child.unref === 'function') child.unref()
      return true
    } catch {
      stderr('easydsh: 无法自动重新打开 DSH，请手动启动 DSH 应用')
      return false
    }
  }
  if (LAUNCH_SETTLE_MS > 0) sleep(LAUNCH_SETTLE_MS)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      stderr('easydsh: 启动后未确认 DSH 正在运行，稍候重试一次')
      if (LAUNCH_SETTLE_MS > 0) sleep(LAUNCH_SETTLE_MS)
    }
    if (!spawnOnce()) return false
    if (probe === null) {
      // Degradation: no trustworthy process probe exists, so the start stays
      // unverified and is accepted as done (logged once, never silently).
      stderr('easydsh: 未验证启动（当前环境无法确认 DSH 进程状态），按已启动继续')
      return true
    }
    const verified = waitForAppLaunch(platform, {
      env, exec, exists, execPath, launchExec, excludePids, sleep, now,
    })
    if (verified === 'running') return true
    if (verified === 'unknown') {
      stderr('easydsh: 无法确认 DSH 是否已启动；请检查或手动启动')
      return false
    }
  }
  stderr('easydsh: 已请求启动 DSH，但未能确认它正在运行；请检查或手动启动 DSH')
  return false
}

/**
 * Staged restart for Windows and Linux: request quit -> wait -> force-end only
 * the parent process -> wait -> relaunch. Both platforms lack an external
 * equivalent of a menu Quit, so this is the documented fallback; every step is
 * logged to stderr (captured in the restart log). `busyAgain` re-reads the
 * Host's busy marker right before the quit request and again before the forced
 * end, so tasks started during a long update are never interrupted.
 * @returns process exit code.
 */
function runPlatformRestart(platform, {
  env, exec, execPath, exists, readStat, readCmdline, sleep, spawn, stdout, stderr, now, report, busyAgain, abortBusyAgain,
}) {
  // Without a desktop app executable the relaunch could only start a Node
  // process, so never quit the running DSH for nothing: fail closed first.
  if (resolveAppExecutable({ platform, env, execPath }) === null) {
    stderr('easydsh: 无法确定 DSH 桌面应用可执行文件，请手动启动 DSH')
    report('failed', 'open-failed')
    return 1
  }
  const target = resolveRestartTarget(platform, { env, exec, execPath, exists, readStat, readCmdline })
  if (target.state === 'unknown') {
    stderr('easydsh: 无法唯一定位 DSH 主进程；请从设置页重启或手动退出后重新打开 DSH')
    report('failed', 'unknown')
    return 1
  }
  const pid = target.state === 'found' ? target.pid : null
  let wasRunning = false
  if (pid !== null) {
    const state = probePlatformPid(platform, pid, { env, exec, exists })
    if (state === 'unknown') {
      stderr('easydsh: 无法确认 DSH 是否在运行（进程探测失败）；请重试或手动退出后重新打开 DSH')
      report('failed', 'unknown')
      return 1
    }
    wasRunning = state === 'running'
  }
  if (wasRunning) {
    if (busyAgain()) return abortBusyAgain()
    stderr(`easydsh: 已请求 DSH 退出（优雅请求，PID ${pid}）`)
    requestPlatformQuit(platform, pid, { env, exec, exists })
    let exit = waitForPlatformExit(platform, pid, { env, exec, exists, sleep })
    if (exit === 'unknown') {
      stderr('easydsh: 无法确认 DSH 是否已退出（进程探测失败）；请重试或手动退出后重新打开 DSH')
      report('failed', 'unknown')
      return 1
    }
    if (exit !== 'stopped') {
      if (busyAgain()) return abortBusyAgain()
      stderr('easydsh: 优雅请求超时，已强制结束 DSH 主进程，依赖 Host 自行收尾')
      forcePlatformKill(platform, pid, { env, exec, exists })
      exit = waitForPlatformExit(platform, pid, { env, exec, exists, sleep })
      if (exit === 'unknown') {
        stderr('easydsh: 无法确认 DSH 是否已退出（进程探测失败）；请重试或手动退出后重新打开 DSH')
        report('failed', 'unknown')
        return 1
      }
      if (exit !== 'stopped') {
        stderr('easydsh: 强制结束 DSH 主进程后 DSH 仍在运行；请手动结束 DSH 后重新打开')
        report('failed', 'quit-timeout')
        return 1
      }
    }
    stdout('EasyDSH: 已退出 DSH，正在重新打开…')
  }
  // Launch verification must never count the old DSH process (which may take a
  // moment to disappear), the helper itself or the helper's ancestors as a
  // freshly started app.
  const excludePids = new Set(pid === null ? [] : [pid])
  if (platform !== 'win32') {
    for (const ancestor of restartAncestorPids({ readStat })) excludePids.add(ancestor)
  }
  if (!launchPlatformDsh(platform, {
    env, exec, execPath, exists, excludePids, spawn, sleep, stderr, now, onAsyncError: () => {
      stderr('easydsh: 无法自动重新打开 DSH，请手动启动 DSH 应用')
      report('failed', 'open-failed')
    },
  })) {
    report('failed', 'open-failed')
    return 1
  }
  stdout(wasRunning ? 'EasyDSH: DSH 已重新启动' : 'EasyDSH: DSH 未在运行，已打开')
  report('done')
  return 0
}

/**
 * Restart the DSH desktop app: quit it, wait until the old process is really
 * gone, then reopen it.
 *
 * macOS sends the quit AppleEvent, waits for the app process to really exit
 * (`EASYDSH_RESTART_PID` until the kernel reports it gone, because the
 * LaunchServices `is running` view flips to false while the process still tears
 * down), then reopens it with `open` (by bundle path when the app executable is
 * known, else by bundle id) and only reports success once the bundle probes as
 * running; the relaunch is retried across LAUNCH_RETRY_WINDOW_MS, and when it
 * still never comes up the run reports `open-failed` and asks for a manual
 * start. DSH is never force-quit there, so a quit that does not complete within
 * EXIT_WAIT_MS reports `quit-timeout` and never starts a doomed instance.
 * Windows and Linux have no external equivalent of a
 * menu Quit, so they follow the staged path: request quit (Windows
 * `taskkill` without `/F`, Linux `kill -TERM`), poll the PID for up to 10 s,
 * force-end only the parent process when it is still alive (the Host child
 * shuts itself down on `disconnect`), poll again, and relaunch detached. The
 * relaunch is verified like the macOS one (`tasklist`/`pgrep` instead of
 * `osascript`): a launch is only reported as done once the app shows up in the
 * process table, a stopped app is retried once, and an unreadable probe fails
 * closed instead of launching a second instance.
 *
 * Every `report` writes the boot-scoped status file and the boot-independent
 * `easydsh-restart-last.json` summary side by side.
 *
 * `mode: 'update-and-restart'` first runs one `pnpm update <names...>` in `cwd`
 * for the package names in `EASYDSH_RESTART_PACKAGES` (comma separated, trimmed;
 * an empty list skips the update and only restarts); a failed update never
 * quits or reopens DSH. Both modes settle once before any quit attempt so the
 * Host's HTTP 202 response can flush.
 *
 * A helper started by the Host (`EASYDSH_RESTART_BOOT_ID` non-empty) re-reads
 * the Host's busy marker right before it asks DSH to quit and again right
 * before a forced end: a marker that is not `idle`, is older than
 * `RESTART_BUSY_STALE_MS` or cannot be read aborts with `busy-again` and
 * neither kills nor relaunches DSH. A terminal run has no marker and skips it.
 * @returns process exit code (0 restarted/opened, 1 failure, 2 usage).
 */
export function runRestart(argv = [], {
  platform = process.platform,
  env = process.env,
  exec = defaultExec,
  sleep = defaultSleep,
  spawn = spawnProcess,
  stdout = (...args) => console.log(...args),
  stderr = (...args) => console.error(...args),
  mode = 'restart',
  cwd = process.cwd(),
  execPath = process.execPath,
  exists = existsSync,
  readVersion = readInstalledPackageVersion,
  readStat = readProcParentPid,
  readCmdline = readProcCmdline,
  writeStatus = (payload) => writeRestartStatus(cwd, payload),
  writeSummary = (payload) => writeRestartSummary(cwd, payload),
  readBusyMarker = (dir, expectedBootId) => readRestartBusyMarker(dir, undefined, expectedBootId),
  isProcessAlive = defaultIsProcessAlive,
  readSingletonPid = readDshSingletonPid,
  now = Date.now,
} = {}) {
  if (argv.length > 0) {
    stderr('usage: easydsh-restart')
    return 2
  }
  if (!RESTART_PLATFORMS.includes(platform)) {
    stderr('easydsh: 重启命令目前可在 macOS、Windows 与 Linux 上使用；请在 DSH 菜单里退出后重新打开应用')
    return 1
  }
  const bootId = typeof env?.EASYDSH_RESTART_BOOT_ID === 'string' ? env.EASYDSH_RESTART_BOOT_ID : ''
  const packages = parseRestartPackages(env?.EASYDSH_RESTART_PACKAGES)
  const updating = mode === 'update-and-restart' && packages.length > 0
  const startedAt = now()
  const report = (phase, code) => {
    const finishedAt = phase === 'done' || phase === 'failed' ? now() : undefined
    // Status reporting is auxiliary: a failed write must never abort a restart.
    try {
      writeStatus(buildRestartStatus({ bootId, phase, code, startedAt, finishedAt }))
    } catch {}
    // The boot-independent summary is written next to the boot-scoped status so
    // the next Host process can still explain a restart that never finished.
    try {
      writeSummary(buildRestartSummary({ phase, code, startedAt, finishedAt }))
    } catch {}
  }
  // Only a Host-spawned helper has a busy marker; a terminal run has none.
  const busyAgain = () => {
    if (bootId === '') return false
    const marker = readBusyMarker(cwd, bootId)
    if (marker === null || marker.state !== 'idle') return true
    return !(Number.isFinite(marker.at) && now() - marker.at <= RESTART_BUSY_STALE_MS)
  }
  const abortBusyAgain = () => {
    stderr('easydsh: 复查发现 DSH 又有任务在运行，已保持当前状态')
    report('failed', 'busy-again')
    return 1
  }
  report(updating ? 'updating' : 'restarting')
  if (HELPER_SETTLE_MS > 0) sleep(HELPER_SETTLE_MS)
  if (updating) {
    const updated = runUpdateInHelper({ packages, env, execPath, cwd, exec, exists, readVersion, stdout, stderr })
    if (!updated.ok) {
      report('failed', updated.code)
      return 1
    }
    report('restarting')
  }
  if (platform !== 'darwin') {
    return runPlatformRestart(platform, {
      env, exec, execPath, exists, readStat, readCmdline, sleep, spawn, stdout, stderr, now, report, busyAgain, abortBusyAgain,
    })
  }
  const state = probeDshState(exec, env)
  if (state === 'unknown') {
    stderr('easydsh: 无法确认 DSH 是否在运行（osascript 探测失败）；请重试或手动退出后重新打开 DSH')
    report('failed', 'unknown')
    return 1
  }
  const wasRunning = state === 'running'
  if (wasRunning) {
    if (busyAgain()) return abortBusyAgain()
    const quit = exec(OSASCRIPT, ['-e', `quit app id "${DSH_BUNDLE_ID}"`], { timeoutMs: QUIT_TIMEOUT_MS, env })
    if (NOT_AUTHORIZED_RE.test(String(quit.stderr ?? ''))) {
      stderr(bootId === ''
        ? 'easydsh: 未获得自动化授权；请打开 系统设置 → 隐私与安全性 → 自动化，为当前终端勾选「DeepSeek Harness」后重试'
        : 'easydsh: 未获得自动化授权；请在 系统设置 → 隐私与安全性 → 自动化 中允许发起本次重启的应用控制「DeepSeek Harness」后重试')
      report('failed', 'automation-denied')
      return 1
    }
    // A quit timeout only gives up on osascript; the wait below still checks
    // whether DSH actually exited, on the process rather than the LS view.
    const exit = waitForMacDshExit({ env, exec, sleep, now, isProcessAlive, readSingletonPid, stderr })
    if (exit.state === 'unknown') {
      stderr('easydsh: 无法确认 DSH 是否已退出（osascript 探测失败）；请重试或手动退出后重新打开 DSH')
      report('failed', 'unknown')
      return 1
    }
    if (exit.state !== 'stopped') {
      stderr(`easydsh: DSH 仍在退出中（已等待 ${Math.round(exit.waitedMs / 1000)} 秒，旧进程尚未结束）；本次不会强制结束 DSH，请稍后重试或手动打开`)
      report('failed', 'quit-timeout')
      return 1
    }
    // The real exit is the number that matters for the next diagnosis: it tells
    // a slow DSH shutdown apart from a relaunch that never reached the app.
    if (exit.tracked) stderr(`easydsh: 旧进程在 ${Math.round(exit.waitedMs / 1000)} 秒后退出`)
    stdout('EasyDSH: 已退出 DSH，正在重新打开…')
  }
  const launched = launchMacDsh({ env, exec, execPath, exists, sleep, stderr, now, readSingletonPid })
  if (launched !== 'running') {
    stderr('easydsh: DSH 未能自动重新打开，请手动启动 DSH')
    report('failed', 'open-failed')
    return 1
  }
  stdout(wasRunning ? 'EasyDSH: DSH 已重新启动' : 'EasyDSH: DSH 未在运行，已打开')
  report('done')
  return 0
}
