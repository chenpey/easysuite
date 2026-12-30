import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod as chmodAsync, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildLaunchEnv,
  buildRestartBusyMarker,
  buildRestartStatus,
  buildRestartSummary,
  DSH_BUNDLE_ID,
  EXIT_WAIT_MS,
  HELPER_SETTLE_MS,
  isPackageName,
  LAUNCH_ATTEMPT_LIMIT,
  LAUNCH_MAX_ATTEMPTS,
  LAUNCH_RETRY_WINDOW_MS,
  LAUNCH_SETTLE_MS,
  LAUNCH_VERIFY_INTERVAL_MS,
  LAUNCH_VERIFY_LIMIT,
  looksLikeDesktopApp,
  macBundlePath,
  parseRestartPackages,
  parseRestartPid,
  probeAppLiveness,
  readDshSingletonPid,
  readRestartBusyMarker,
  RESTART_BUSY_FILENAME,
  RESTART_BUSY_STALE_MS,
  RESTART_LAST_FILENAME,
  RESTART_LOG_FILENAME,
  RESTART_STATUS_FILENAME,
  resolveAppExecutable,
  resolveBundledPnpm,
  runRestart,
  runUpdateInHelper,
  sanitizeHelperEnv,
  UPDATE_TIMEOUT_MS,
  waitForAppLaunch,
  writeRestartBusyMarker,
  writeRestartStatus,
  writeRestartSummary,
} from '../scripts/lifecycle-core.mjs'

const cli = fileURLToPath(new URL('../scripts/easydsh-restart.mjs', import.meta.url))
const OSASCRIPT = '/usr/bin/osascript'
const OPEN = '/usr/bin/open'
const PROBE_QUERY = `application id "${DSH_BUNDLE_ID}" is running`
const QUIT_SCRIPT = `quit app id "${DSH_BUNDLE_ID}"`
const ACTIVATE_SCRIPT = `tell application id "${DSH_BUNDLE_ID}" to activate`
const PROBE_TIMEOUT_MS = 10_000
const QUIT_TIMEOUT_MS = 20_000
const ACTIVATE_TIMEOUT_MS = 10_000
/** Budget of the AppleScript-only exit wait, used when the Host provides no pid. */
const APPLE_SCRIPT_EXIT_WAIT_MS = 20_000
const POLL_INTERVAL_MS = 250
const POLL_LIMIT = 80
const PLATFORM_POLL_INTERVAL_MS = 250
const PLATFORM_POLL_LIMIT = 40
const PLATFORM_COMMAND_TIMEOUT_MS = 10_000
const LINUX_KILL = '/bin/kill'
const LINUX_NODE = '/opt/dsh/runtime/bin/node'
const LINUX_APP = '/opt/DeepSeek Harness/deepseek-harness'
const WIN_APP = 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe'
const WIN_IMAGE = 'DeepSeek Harness.exe'
const WIN_ROOT = 'C:\\Windows'
const WIN_TASKLIST = join(WIN_ROOT, 'System32', 'tasklist.exe')
const WIN_TASKKILL = join(WIN_ROOT, 'System32', 'taskkill.exe')
const APP_BUNDLE = '/Applications/DeepSeek Harness.app'
const APP_NODE = `${APP_BUNDLE}/Contents/MacOS/DeepSeek Harness`
const APP_PNPM = `${APP_BUNDLE}/Contents/Resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`

function osascriptResult({ stdout = '', stderr = '', status = 0, timedOut = false, errorCode = null } = {}) {
  return { stdout, stderr, status, timedOut, errorCode }
}

function openResult({ stdout = '', stderr = '', status = 0, timedOut = false, errorCode = null } = {}) {
  return { stdout, stderr, status, timedOut, errorCode }
}

/** Run `runRestart` with fake exec/sleep/status/output; never touches the OS. */
function run({
  argv = [],
  platform = 'darwin',
  mode = 'restart',
  env = {},
  exec,
  exists,
  execPath,
  readVersion,
  cwd,
  readStat,
  readCmdline,
  readBusyMarker,
  now,
  isProcessAlive,
  readSingletonPid,
  spawn: spawnImpl,
}) {
  const stdout = []
  const stderr = []
  const sleeps = []
  const statuses = []
  const summaries = []
  const spawns = []
  const spawn = (file, args, options) => {
    spawns.push({ file, args, options })
    if (spawnImpl !== undefined) return spawnImpl(file, args, options)
    return { pid: 4242, unrefed: false, unref() { this.unrefed = true } }
  }
  // Wall-clock-sensitive phases (the macOS relaunch retries over a 75 s window)
  // need time to advance with each sleep; tests that inject their own `now`
  // keep full control of the clock.
  let virtualNow = 1_000_000
  const clock = now ?? (() => virtualNow)
  const code = runRestart(argv, {
    platform,
    env,
    exec,
    mode,
    spawn,
    now: clock,
    // A Host-spawned helper always finds a fresh idle marker; tests that care
    // about the marker inject their own reader.
    readBusyMarker: readBusyMarker ?? (() => ({ state: 'idle', at: clock() })),
    ...(exists === undefined ? {} : { exists }),
    ...(execPath === undefined ? {} : { execPath }),
    ...(readVersion === undefined ? {} : { readVersion }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(readStat === undefined ? {} : { readStat }),
    ...(readCmdline === undefined ? {} : { readCmdline }),
    ...(isProcessAlive === undefined ? {} : { isProcessAlive }),
    // Neither probe may touch the machine running the tests: by default no
    // instance holds a lock and every pid counts as alive, so tests that care
    // about the exit wait inject their own readers.
    readSingletonPid: readSingletonPid ?? (() => null),
    isProcessAlive: isProcessAlive ?? (() => true),
    sleep: (ms) => {
      sleeps.push(ms)
      virtualNow += ms
    },
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    writeStatus: (payload) => {
      statuses.push(payload)
    },
    // The boot-independent summary is written next to the status file; capture
    // it instead of dropping files into the repository.
    writeSummary: (payload) => {
      summaries.push(payload)
    },
  })
  return { code, stdout, stderr, sleeps, statuses, summaries, spawns }
}

/** Fake exec that records every call and answers from `handlers`. */
function recorder(handlers) {
  const calls = []
  const envs = []
  const exec = (file, args, options = {}) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs })
    envs.push(options.env)
    const script = file === OSASCRIPT ? args[1] : undefined
    if (file === OSASCRIPT && script === PROBE_QUERY) return handlers.probe()
    if (file === OSASCRIPT && script === QUIT_SCRIPT) return handlers.quit?.() ?? osascriptResult()
    if (file === OSASCRIPT && script === ACTIVATE_SCRIPT) return handlers.activate?.() ?? osascriptResult()
    if (file === OPEN) return handlers.open?.(file, args, options) ?? openResult()
    if (args[1] === 'update') return handlers.update?.(file, args, options) ?? osascriptResult()
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`)
  }
  return { exec, calls, envs }
}

function appExists(candidate) {
  return candidate === APP_PNPM
}

/** Fake `exists` for the app bundle: the `.app` directory is there, nothing else is asked for. */
function bundleExists(candidate) {
  return candidate === APP_BUNDLE
}

/** Generic command result for the platform fakes. */
function commandResult({ stdout = '', stderr = '', status = 0, timedOut = false, errorCode = null } = {}) {
  return { stdout, stderr, status, timedOut, errorCode }
}

/** Fake exec for the Windows/Linux flows: answers by tool basename and records every call. */
function platformExec(handlers = {}) {
  const calls = []
  const envs = []
  const exec = (file, args, options = {}) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs })
    envs.push(options.env)
    const tool = basename(file)
    if (tool === 'tasklist' || tool === 'tasklist.exe') return handlers.tasklist?.(args) ?? commandResult({ stdout: '' })
    if (tool === 'taskkill' || tool === 'taskkill.exe') return handlers.taskkill?.(args) ?? commandResult()
    if (tool === 'kill') return handlers.kill?.(args) ?? commandResult()
    if (tool === 'pgrep') return handlers.pgrep?.(args) ?? commandResult({ status: 1 })
    if (args[1] === 'update') return handlers.update?.(file, args, options) ?? commandResult()
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`)
  }
  return { exec, calls, envs }
}

function tasklistRunning(pid) {
  return commandResult({ stdout: `"${WIN_IMAGE}","${pid}","Console","1","123,456 K"\r\n` })
}

function tasklistEmpty() {
  return commandResult({ stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' })
}

test('easydsh-restart rejects arguments before touching the OS', () => {
  assert.equal(DSH_BUNDLE_ID, 'com.deepseek.dsh')
  for (const argv of [['--help'], ['--version'], ['restart'], ['--update'], ['--delay=500']]) {
    const { exec, calls } = recorder({
      probe: () => {
        throw new Error('probe must not run for rejected arguments')
      },
    })
    const result = run({ argv, exec })
    assert.equal(result.code, 2)
    assert.deepEqual(result.stderr, ['usage: easydsh-restart'])
    assert.deepEqual(result.stdout, [])
    assert.deepEqual(result.sleeps, [])
    assert.deepEqual(result.statuses, [])
    assert.equal(calls.length, 0)
  }
  // The real CLI exits on arguments before any OS call, so this stays side-effect free.
  const spawned = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(spawned.status, 2)
  assert.equal(spawned.stderr.trim(), 'usage: easydsh-restart')
  assert.equal(spawned.stdout, '')
})

test('easydsh-restart reports the desktop platforms on other systems and runs no command there', () => {
  for (const platform of ['freebsd', 'sunos']) {
    const { exec, calls } = recorder({
      probe: () => {
        throw new Error('probe must not run on other platforms')
      },
    })
    const result = run({ platform, exec })
    assert.equal(result.code, 1, platform)
    assert.deepEqual(result.stdout, [], platform)
    assert.deepEqual(result.sleeps, [], platform)
    assert.deepEqual(result.statuses, [], platform)
    assert.equal(calls.length, 0, platform)
    assert.match(result.stderr.join('\n'), /macOS、Windows 与 Linux/, platform)
    assert.doesNotMatch(result.stderr.join('\n'), /不支持/, platform)
  }
})

test('easydsh-restart opens DSH directly when it is not running', () => {
  const probes = [
    () => osascriptResult({ stdout: 'false\n' }),
    () => osascriptResult({ status: 1, stderr: 'execution error: Can’t get application id "com.deepseek.dsh". (-1728)\n' }),
  ]
  for (const first of probes) {
    let probeCount = 0
    const { exec, calls } = recorder({
      probe: () => {
        probeCount += 1
        // The relaunch is only reported once the bundle probes as running.
        return probeCount === 1 ? first() : osascriptResult({ stdout: 'true\n' })
      },
    })
    const result = run({ exec })
    assert.equal(result.code, 0)
    assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
    assert.deepEqual(result.stderr, [])
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, LAUNCH_SETTLE_MS, LAUNCH_VERIFY_INTERVAL_MS])
    assert.deepEqual(calls, [
      { file: OSASCRIPT, args: ['-e', PROBE_QUERY], timeoutMs: PROBE_TIMEOUT_MS },
      { file: OPEN, args: ['-n', '-b', DSH_BUNDLE_ID], timeoutMs: calls[1].timeoutMs },
      { file: OSASCRIPT, args: ['-e', PROBE_QUERY], timeoutMs: PROBE_TIMEOUT_MS },
      { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS },
    ])
    assert.ok(calls[1].timeoutMs > 0)
  }
})

test('easydsh-restart refuses to reopen when the first probe cannot tell whether DSH runs', () => {
  const unreadable = [
    osascriptResult({ stdout: '', timedOut: true }),
    osascriptResult({ status: null, stderr: '', errorCode: 'ENOENT' }),
    osascriptResult({ status: 1, stderr: 'execution error: osascript is not allowed assistive access\n' }),
  ]
  for (const probe of unreadable) {
    const { exec, calls } = recorder({ probe: () => probe })
    const result = run({ exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS])
    assert.match(result.stderr.join('\n'), /无法确认 DSH 是否在运行/)
    assert.equal(calls.length, 1)
    assert.equal(calls.some((call) => call.file === OPEN), false)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
    assert.equal(result.statuses.at(-1).code, 'unknown')
  }
})

test('easydsh-restart refuses to reopen when a poll cannot confirm the exit', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      if (probes === 1) return osascriptResult({ stdout: 'true\n' })
      return osascriptResult({ stdout: '', timedOut: true })
    },
  })
  const result = run({ exec })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [])
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, POLL_INTERVAL_MS])
  assert.match(result.stderr.join('\n'), /无法确认 DSH 是否已退出/)
  assert.equal(calls.some((call) => call.file === OPEN), false)
  assert.equal(result.statuses.at(-1).code, 'unknown')
})

test('easydsh-restart quits, waits for DSH to exit, reopens and verifies DSH is running', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      // The 4th probe confirms the old process is gone; the 5th verifies the relaunch.
      return osascriptResult({ stdout: probes === 4 ? 'false\n' : 'true\n' })
    },
  })
  const result = run({ exec })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.deepEqual(result.stderr, [])
  assert.deepEqual(result.sleeps, [
    HELPER_SETTLE_MS,
    POLL_INTERVAL_MS,
    POLL_INTERVAL_MS,
    POLL_INTERVAL_MS,
    LAUNCH_SETTLE_MS,
    LAUNCH_VERIFY_INTERVAL_MS,
  ])
  assert.deepEqual(calls[0], { file: OSASCRIPT, args: ['-e', PROBE_QUERY], timeoutMs: PROBE_TIMEOUT_MS })
  assert.deepEqual(calls[1], { file: OSASCRIPT, args: ['-e', QUIT_SCRIPT], timeoutMs: QUIT_TIMEOUT_MS })
  assert.equal(calls.length, 8)
  for (const call of calls.slice(2, 5)) {
    assert.deepEqual(call, { file: OSASCRIPT, args: ['-e', PROBE_QUERY], timeoutMs: PROBE_TIMEOUT_MS })
  }
  assert.equal(calls[5].file, OPEN)
  assert.deepEqual(calls[5].args, ['-n', '-b', DSH_BUNDLE_ID])
  assert.ok(calls[5].timeoutMs > 0)
  assert.deepEqual(calls[6], { file: OSASCRIPT, args: ['-e', PROBE_QUERY], timeoutMs: PROBE_TIMEOUT_MS })
  assert.deepEqual(calls[7], { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
})

test('easydsh-restart keeps waiting when the quit AppleEvent itself times out', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      // 1: DSH runs, 2: it exited, 3: the relaunch is confirmed running.
      return osascriptResult({ stdout: probes === 2 ? 'false\n' : 'true\n' })
    },
    quit: () => osascriptResult({ status: null, timedOut: true }),
  })
  const result = run({ exec })
  assert.equal(result.code, 0)
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, POLL_INTERVAL_MS, LAUNCH_SETTLE_MS, LAUNCH_VERIFY_INTERVAL_MS])
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.deepEqual(result.stderr, [])
  const openCalls = calls.filter((call) => call.file === OPEN)
  assert.equal(openCalls.length, 1)
  assert.deepEqual(openCalls[0].args, ['-n', '-b', DSH_BUNDLE_ID])
  assert.ok(openCalls[0].timeoutMs > 0)
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
})

test('easydsh-restart gives up without reopening when DSH stays in the quit confirmation dialog', () => {
  const { exec, calls } = recorder({
    probe: () => osascriptResult({ stdout: 'true\n' }),
  })
  const result = run({ exec })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [])
  assert.equal(result.stderr.length, 1)
  assert.match(result.stderr[0], /DSH 仍在退出中/)
  assert.match(result.stderr[0], /旧进程尚未结束/)
  assert.match(result.stderr[0], /不会强制结束 DSH/)
  assert.equal(result.sleeps.length, POLL_LIMIT + 1)
  assert.equal(result.sleeps[0], HELPER_SETTLE_MS)
  assert.equal(result.sleeps.slice(1).every((ms) => ms === POLL_INTERVAL_MS), true)
  assert.ok(result.sleeps.slice(1).reduce((sum, ms) => sum + ms, 0) <= APPLE_SCRIPT_EXIT_WAIT_MS)
  assert.equal(calls.length, 2 + POLL_LIMIT)
  assert.equal(calls.some((call) => call.file === OPEN), false)
  assert.deepEqual(calls[1], { file: OSASCRIPT, args: ['-e', QUIT_SCRIPT], timeoutMs: QUIT_TIMEOUT_MS })
  assert.equal(result.statuses.at(-1).code, 'quit-timeout')
})

test('easydsh-restart waits for the app process to really exit before reopening', () => {
  // The LaunchServices view flips to "not running" at once (probes 2+ below),
  // while the process keeps tearing down for another ~10 s. Only the kernel
  // signal may decide that DSH exited, so no relaunch happens until it is gone.
  const polls = [0]
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      // DSH runs, is asked to quit, and reports running again once relaunched.
      return osascriptResult({ stdout: 'true\n' })
    },
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PID: '4242' },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
    isProcessAlive: () => {
      polls[0] += 1
      return polls[0] <= 40
    },
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  // 41 polls × 250 ms = 10.25 s of waiting on the process before the first open.
  assert.equal(polls[0], 41)
  assert.deepEqual(result.sleeps.slice(0, 2), [HELPER_SETTLE_MS, POLL_INTERVAL_MS], 'settle, then the exit wait')
  assert.equal(result.sleeps.slice(1, 42).every((ms) => ms === POLL_INTERVAL_MS), true, 'only the exit wait sleeps here')
  assert.equal(result.sleeps[42], LAUNCH_SETTLE_MS, 'the relaunch only starts once the process is gone')
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', APP_BUNDLE]], 'one verified launch')
  // The LS view is only read once (to learn whether DSH was running at all).
  assert.equal(probes, 2, 'the exit is decided on the process, not on the repeated LS query')
  assert.match(result.stderr.join('\n'), /旧进程在 10 秒后退出/u, 'the real exit duration is logged for the next diagnosis')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('easydsh-restart reports quit-timeout and never reopens while the process keeps tearing down', () => {
  // The AppleEvent was accepted and the LS view even says stopped, but the
  // process never goes away inside the wait budget: DSH is still shutting down,
  // so opening another instance would only be swallowed by its own lock.
  const { exec, calls } = recorder({
    probe: () => osascriptResult({ stdout: 'true\n' }),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PID: '4242' },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
    isProcessAlive: () => true,
  })
  assert.equal(result.code, 1)
  assert.equal(calls.some((call) => call.file === OPEN), false, 'no instance is opened while the old one is alive')
  assert.equal(result.sleeps.filter((ms) => ms === POLL_INTERVAL_MS).length, EXIT_WAIT_MS / POLL_INTERVAL_MS)
  assert.match(result.stderr.join('\n'), /DSH 仍在退出中（已等待 120 秒，旧进程尚未结束）/u)
  assert.equal(result.statuses.at(-1).code, 'quit-timeout')
})

test('easydsh-restart tracks the single-instance lock holder when the Host pid disagrees', () => {
  // The Host reports a pid that is not the app main process (a wrapping process
  // that outlives it). The lock holder is the instance that would reject the
  // relaunch, so waiting on it is what keeps the quit wait from ending early.
  const polls = [0]
  const queried = []
  const { exec } = recorder({
    probe: () => osascriptResult({ stdout: 'true\n' }),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PID: '999' },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
    readSingletonPid: () => 4242,
    isProcessAlive: (pid) => {
      queried.push(pid)
      assert.equal(pid, 4242, 'only the lock holder is polled')
      polls[0] += 1
      return polls[0] <= 8
    },
  })
  assert.equal(result.code, 0)
  assert.equal(queried.length, 9)
  assert.match(result.stderr.join('\n'), /宿主导入的进程 pid 与单实例锁持有进程不一致（999 ≠ 4242），按单实例锁为准/u)
  assert.match(result.stderr.join('\n'), /旧进程在 2 秒后退出/u)
})

test('readDshSingletonPid reads the pid out of the Electron lock symlink', async () => {
  const home = await mkdtemp(join(tmpdir(), 'easydsh-singleton-'))
  try {
    const userData = join(home, 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop')
    await mkdir(userData, { recursive: true })
    await symlink('nova.local-17912', join(userData, 'SingletonLock'))
    assert.equal(readDshSingletonPid({ home }), 17912, 'the trailing pid is read from `<host>-<pid>`')
    assert.equal(readDshSingletonPid({ home: join(home, 'missing') }), null, 'a missing lock is not a pid')
    await rm(join(userData, 'SingletonLock'))
    assert.equal(readDshSingletonPid({ home }), null, 'a released lock is not a pid')
    await symlink('nova.local', join(userData, 'SingletonLock'))
    assert.equal(readDshSingletonPid({ home }), null, 'a lock without a pid is rejected')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('easydsh-restart explains the Automation permission when osascript is not authorized', () => {
  const denials = [
    'execution error: Not authorized to send Apple events to DeepSeek Harness. (-1743)\n',
    'execution error: errAEEventNotPermitted (-1743)\n',
  ]
  for (const denial of denials) {
    const { exec, calls } = recorder({
      probe: () => osascriptResult({ stdout: 'true\n' }),
      quit: () => osascriptResult({ status: 1, stderr: denial }),
    })
    const result = run({ exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS])
    assert.match(result.stderr.join('\n'), /自动化/)
    assert.match(result.stderr.join('\n'), /隐私与安全性/)
    assert.match(result.stderr.join('\n'), /DeepSeek Harness/)
    assert.equal(calls.some((call) => call.file === OPEN), false)
    assert.equal(result.statuses.at(-1).code, 'automation-denied')
  }
})

test('easydsh-restart reports open-failed with a manual-start hint when open never succeeds', () => {
  const failures = [
    { open: openResult({ status: 1, stderr: 'Unable to find application\n' }), reason: /退出码 1：Unable to find application/u },
    { open: openResult({ status: null, timedOut: true }), reason: /超时/u },
    { open: openResult({ status: null, stderr: '', errorCode: 'ENOENT' }), reason: /ENOENT/u },
  ]
  for (const failure of failures) {
    const { exec, calls } = recorder({
      probe: () => osascriptResult({ stdout: 'false\n' }),
      open: () => failure.open,
    })
    const result = run({ exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, LAUNCH_SETTLE_MS])
    const log = result.stderr.join('\n')
    assert.match(log, failure.reason, 'the log keeps the open failure for diagnosis')
    assert.match(log, /DSH 未能自动重新打开，请手动启动 DSH/)
    assert.doesNotMatch(log, /已重新启动|已打开/)
    assert.equal(log.includes('/Applications'), false, 'the log never records absolute paths')
    assert.equal(log.includes(OPEN), false, 'the log never records absolute paths')
    assert.equal(calls.at(-1).file, OPEN)
    assert.deepEqual(calls.at(-1).args, ['-n', '-b', DSH_BUNDLE_ID])
    assert.equal(result.statuses.map((status) => status.phase).at(-1), 'failed')
    assert.equal(result.statuses.at(-1).code, 'open-failed')
  }
})

test('macBundlePath derives the bundle directory only from an executable inside a bundle', () => {
  assert.equal(macBundlePath(APP_NODE, { exists: () => true }), APP_BUNDLE)
  assert.equal(macBundlePath(` ${APP_NODE} `, { exists: () => true }), APP_BUNDLE)
  assert.equal(macBundlePath(APP_NODE, { exists: bundleExists }), APP_BUNDLE)
  assert.equal(macBundlePath(APP_NODE, { exists: () => false }), '', 'a missing bundle is not opened by path')
  for (const value of [
    '/usr/bin/node',
    'node',
    '',
    '   ',
    `${APP_BUNDLE}/Contents/MacOS`,
    'Contents/MacOS/DeepSeek Harness',
    '/Contents/MacOS/bin',
    `${APP_BUNDLE}/Contents/Resources/runtime/bin/node`,
    undefined,
    null,
    42,
  ]) {
    assert.equal(macBundlePath(value, { exists: () => true }), '', JSON.stringify(value))
  }
})

test('easydsh-restart keeps retrying the bundle and the bundle id until the relaunch window ends', () => {
  // DSH is not running and no attempt ever probes as running: the helper must
  // keep alternating bundle path and bundle id for the whole relaunch window
  // instead of giving up after one round, and must never claim success unverified.
  const { exec, calls } = recorder({
    probe: () => osascriptResult({ stdout: 'false\n' }),
    open: () => openResult(),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [], 'no opened/restarted line is printed without a verified launch')
  const opens = calls.filter((call) => call.file === OPEN).map((call) => call.args)
  assert.equal(opens.length, LAUNCH_MAX_ATTEMPTS, 'the whole window is retried')
  assert.deepEqual(opens, Array.from({ length: LAUNCH_MAX_ATTEMPTS }, (_, index) => (
    index % 2 === 0 ? ['-n', APP_BUNDLE] : ['-n', '-b', DSH_BUNDLE_ID]
  )), 'the bundle path and the bundle id alternate')
  assert.equal(calls.some((call) => call.args[1] === ACTIVATE_SCRIPT), false, 'nothing is activated on failure')
  // The window is bounded by the wall clock, not by the attempt count alone:
  // six full 12 s attempts, then the remainder of the 75 s window.
  const attemptTicks = LAUNCH_ATTEMPT_LIMIT
  const tailTicks = (LAUNCH_RETRY_WINDOW_MS - (LAUNCH_MAX_ATTEMPTS - 1) * attemptTicks * LAUNCH_VERIFY_INTERVAL_MS) / LAUNCH_VERIFY_INTERVAL_MS
  const verifyTicks = (LAUNCH_MAX_ATTEMPTS - 1) * attemptTicks + tailTicks
  assert.equal(calls.filter((call) => call.args[1] === PROBE_QUERY).length, 1 + verifyTicks)
  assert.deepEqual(result.sleeps, [
    HELPER_SETTLE_MS,
    LAUNCH_SETTLE_MS,
    ...Array.from({ length: verifyTicks }, () => LAUNCH_VERIFY_INTERVAL_MS),
  ])
  const log = result.stderr.join('\n')
  assert.match(log, /第 4 次打开请求后仍未确认 DSH 正在运行/u, 'each failed attempt is logged with its ordinal')
  assert.match(log, /未能自动重新打开，请手动启动 DSH/)
  assert.doesNotMatch(log, /已重新启动|已打开/)
  assert.equal(log.includes(APP_BUNDLE), false, 'the bundle path never reaches the log')
  assert.equal(log.includes('/Applications'), false, 'the log never records absolute paths')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'open-failed')
})

test('easydsh-restart reports success when DSH only comes up late in the relaunch window', () => {
  // The machine that motivated the retry window: the first launch attempts are
  // swallowed (the previous instance still held its single-instance lock) and
  // DSH only reports running about a minute after the quit, which is the third
  // `open` call here. Reporting that as `open-failed` left DSH closed.
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      if (probes === 1) return osascriptResult({ stdout: 'true\n' })
      if (probes === 2) return osascriptResult({ stdout: 'false\n' })
      // Two full attempts never see DSH, the third one does.
      return osascriptResult({ stdout: probes > 2 + 2 * LAUNCH_ATTEMPT_LIMIT ? 'true\n' : 'false\n' })
    },
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
    readSingletonPid: () => 4242,
    // The lock holder is the tracked process here; it is gone at once, so the
    // exit wait does not add time to this test.
    isProcessAlive: () => false,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  const opens = calls.filter((call) => call.file === OPEN).map((call) => call.args)
  assert.equal(opens.length, 3, 'the relaunch is retried until DSH reports running')
  assert.deepEqual(opens, [
    ['-n', APP_BUNDLE],
    ['-n', '-b', DSH_BUNDLE_ID],
    ['-n', APP_BUNDLE],
  ], 'the bundle path and the bundle id alternate on every retry')
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
  const log = result.stderr.join('\n')
  assert.match(log, /第 2 次打开请求后仍未确认 DSH 正在运行（已等待 50 秒/u, 'the swallowed attempts are logged with their ordinals')
  assert.match(log, /单实例锁持有进程：4242/u, 'the log names the process that rejected the relaunch')
  assert.doesNotMatch(log, /未能自动重新打开/u)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('easydsh-restart reports success once the bundle-id fallback brings DSH up', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      // 1: DSH runs, 2: it exited, 3..82: the bundle attempt never comes up,
      // 83: the fallback attempt is verified running.
      if (probes === 1) return osascriptResult({ stdout: 'true\n' })
      if (probes === 2) return osascriptResult({ stdout: 'false\n' })
      return osascriptResult({ stdout: probes > 2 + LAUNCH_ATTEMPT_LIMIT ? 'true\n' : 'false\n' })
    },
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [
    ['-n', APP_BUNDLE],
    ['-n', '-b', DSH_BUNDLE_ID],
  ])
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
  assert.match(result.stderr.join('\n'), /未确认 DSH 正在运行/, 'the failed bundle attempt is logged')
  assert.equal(result.stderr.join('\n').includes(APP_BUNDLE), false, 'the bundle path never reaches the log')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
  assert.equal(Object.hasOwn(result.statuses.at(-1), 'code'), false)
})

test('easydsh-restart skips the bundle attempt when the executable is not inside an existing app bundle', () => {
  for (const scenario of [
    { label: 'node execPath', env: {}, execPath: '/usr/bin/node', exists: () => true },
    { label: 'missing bundle', env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE }, execPath: '/usr/bin/node', exists: () => false },
    { label: 'bare app binary', env: { DSH_DESKTOP_NODE_EXECUTABLE: '/opt/DeepSeek Harness/DeepSeek Harness' }, execPath: '/usr/bin/node', exists: () => true },
    { label: 'blank override', env: { DSH_DESKTOP_NODE_EXECUTABLE: '   ' }, execPath: '/usr/bin/node', exists: () => true },
  ]) {
    let probeCount = 0
    const { exec, calls } = recorder({
      probe: () => {
        probeCount += 1
        return osascriptResult({ stdout: probeCount === 1 ? 'false\n' : 'true\n' })
      },
    })
    const result = run({
      env: scenario.env,
      execPath: scenario.execPath,
      exists: scenario.exists,
      exec,
    })
    assert.equal(result.code, 0, scenario.label)
    assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'], scenario.label)
    assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', '-b', DSH_BUNDLE_ID]], scenario.label)
  }
})

test('easydsh-restart logs a failed open and still succeeds when the next attempt brings DSH up', () => {
  for (const failure of [
    { label: 'timeout', open: openResult({ status: null, timedOut: true }), reason: /超时/u },
    { label: 'non-zero exit', open: openResult({ status: 1, stderr: 'Unable to find application\n' }), reason: /退出码 1/u },
  ]) {
    let opens = 0
    let probeCount = 0
    const { exec, calls } = recorder({
      probe: () => {
        probeCount += 1
        return osascriptResult({ stdout: probeCount === 1 ? 'false\n' : 'true\n' })
      },
      open: () => {
        opens += 1
        return opens === 1 ? failure.open : openResult()
      },
    })
    const result = run({
      env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
      execPath: '/usr/bin/node',
      exists: bundleExists,
      exec,
    })
    assert.equal(result.code, 0, failure.label)
    assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'], failure.label)
    assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [
      ['-n', APP_BUNDLE],
      ['-n', '-b', DSH_BUNDLE_ID],
    ], failure.label)
    // A failed open is never followed by verification polling of that attempt.
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, LAUNCH_SETTLE_MS, LAUNCH_VERIFY_INTERVAL_MS], failure.label)
    const log = result.stderr.join('\n')
    assert.match(log, failure.reason, failure.label)
    assert.equal(log.includes(APP_BUNDLE), false, failure.label)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'], failure.label)
  }
})

test('easydsh-restart keeps retrying the working variant while the other keeps failing', () => {
  // The bundle path is rejected by LaunchServices every time while the bundle id
  // opens fine but is swallowed twice: the failing variant must not cut the
  // working one's window short.
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      if (probes === 1) return osascriptResult({ stdout: 'false\n' })
      // Every bundle-id attempt is swallowed until the second one.
      return osascriptResult({ stdout: probes > 2 + LAUNCH_ATTEMPT_LIMIT ? 'true\n' : 'false\n' })
    },
    open: (file, args) => (args[1] === APP_BUNDLE
      ? openResult({ status: 1, stderr: 'Unable to find application\n' })
      : openResult()),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [
    ['-n', APP_BUNDLE],
    ['-n', '-b', DSH_BUNDLE_ID],
    ['-n', APP_BUNDLE],
    ['-n', '-b', DSH_BUNDLE_ID],
  ], 'the rejected bundle path never stops the bundle-id retries')
  const log = result.stderr.join('\n')
  assert.equal((log.match(/无法自动打开 DSH/g) ?? []).length, 2, 'every rejected open is still logged')
  assert.match(log, /第 2 次打开请求后仍未确认 DSH 正在运行/u, 'the swallowed bundle-id attempt is logged too')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('easydsh-restart retries an unreadable probe instead of opening a second instance', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      if (probes === 1) return osascriptResult({ stdout: 'false\n' })
      if (probes === 2) return osascriptResult({ stdout: '', timedOut: true })
      return osascriptResult({ stdout: 'true\n' })
    },
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  // The unreadable probe is retried inside the same window, so no second open.
  assert.equal(probes, 3)
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, LAUNCH_SETTLE_MS, LAUNCH_VERIFY_INTERVAL_MS, LAUNCH_VERIFY_INTERVAL_MS])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', APP_BUNDLE]])
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('easydsh-restart never opens a second instance when the probe stays unreadable', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      if (probes === 1) return osascriptResult({ stdout: 'false\n' })
      return osascriptResult({ stdout: '', timedOut: true })
    },
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', APP_BUNDLE]])
  assert.match(result.stderr.join('\n'), /无法确认它是否已启动/)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'open-failed')
})

test('easydsh-restart redacts bundle paths from the open failure log', () => {
  const { exec } = recorder({
    probe: () => osascriptResult({ stdout: 'false\n' }),
    open: () => openResult({ status: 1, stderr: `The application ${APP_BUNDLE} cannot be opened.\n` }),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
  })
  assert.equal(result.code, 1)
  const log = result.stderr.join('\n')
  assert.match(log, /无法自动打开 DSH/)
  assert.equal(log.includes(APP_BUNDLE), false, 'the bundle path never reaches the log')
  assert.equal(log.includes('/Applications'), false, 'the log never records absolute paths')
  assert.match(log, /<path>|<app>/, 'the failure keeps a redacted trace')
})

test('easydsh-restart logs an activation failure without changing the restart result', () => {
  let probes = 0
  const { exec } = recorder({
    probe: () => {
      probes += 1
      return osascriptResult({ stdout: probes === 1 ? 'false\n' : 'true\n' })
    },
    activate: () => osascriptResult({ status: 1, stderr: 'execution error: Not authorized to send Apple events\n' }),
  })
  const result = run({ exec })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.match(result.stderr.join('\n'), /未能激活到前台/)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('easydsh-restart settles before the probe and before launch, verifies DSH runs and reports phases for the boot', () => {
  const events = []
  const statuses = []
  const summaries = []
  let stamp = 1000
  let probes = 0
  const exec = (file, args) => {
    if (file !== OSASCRIPT) {
      events.push('open')
      return osascriptResult()
    }
    if (args[1] === PROBE_QUERY) {
      probes += 1
      events.push(`osascript:probe:${probes}`)
      return osascriptResult({ stdout: probes === 1 ? 'false\n' : 'true\n' })
    }
    events.push(args[1] === QUIT_SCRIPT ? 'osascript:quit' : 'osascript:activate')
    return osascriptResult()
  }
  const code = runRestart([], {
    platform: 'darwin',
    env: { EASYDSH_RESTART_BOOT_ID: 'boot-1' },
    exec,
    sleep: (ms) => {
      events.push(`sleep:${ms}`)
    },
    stdout: () => {},
    stderr: () => {},
    writeStatus: (payload) => {
      statuses.push(payload)
    },
    writeSummary: (payload) => {
      summaries.push(payload)
    },
    readBusyMarker: () => ({ state: 'idle', at: 1000 }),
    now: () => {
      stamp += 10
      return stamp
    },
  })
  assert.equal(code, 0)
  assert.deepEqual(events, [
    `sleep:${HELPER_SETTLE_MS}`,
    'osascript:probe:1',
    `sleep:${LAUNCH_SETTLE_MS}`,
    'open',
    `sleep:${LAUNCH_VERIFY_INTERVAL_MS}`,
    'osascript:probe:2',
    'osascript:activate',
  ])
  assert.deepEqual(statuses.map((status) => status.phase), ['restarting', 'done'])
  assert.equal(statuses[0].bootId, 'boot-1')
  assert.equal(statuses[0].startedAt, 1010)
  assert.equal(Object.hasOwn(statuses[0], 'finishedAt'), false)
  assert.equal(statuses[1].bootId, 'boot-1')
  assert.equal(statuses[1].startedAt, 1010)
  assert.ok(statuses[1].finishedAt >= statuses[1].startedAt + 10, 'the deadline check costs a clock read')
  assert.equal(Object.hasOwn(statuses[1], 'code'), false)
  // The same phases land in the boot-independent summary, without the boot id.
  assert.deepEqual(summaries, [
    { phase: 'restarting', startedAt: 1010 },
    { phase: 'done', startedAt: 1010, finishedAt: statuses[1].finishedAt },
  ])
})

test('easydsh-restart caps verification by wall clock when every probe times out', () => {
  let clock = 0
  const probes = []
  let first = true
  const { exec, calls } = recorder({
    probe: () => {
      probes.push(clock)
      if (first) {
        first = false
        return osascriptResult({ stdout: 'false\n' })
      }
      return osascriptResult({ stdout: '', timedOut: true })
    },
    open: () => openResult(),
  })
  const result = run({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    exists: bundleExists,
    exec,
    now: () => {
      clock += 2_000
      return clock
    },
  })
  assert.equal(result.code, 1)
  assert.equal(calls.filter((call) => call.file === OPEN).length, 1, 'a single attempt, no second instance')
  // One 25 s attempt window at 2 s clock steps = at most a handful of probes.
  assert.ok(probes.length <= 14, `verification stopped on the wall clock (${probes.length} probes)`)
  assert.match(result.stderr.join('\n'), /无法确认它是否已启动/)
  assert.equal(result.statuses.at(-1).code, 'open-failed')
})

test('the helper updates the requested packages through the bundled pnpm, then quits and reopens', () => {
  let version = '0.11.12'
  let probes = 0
  const { exec, calls, envs } = recorder({
    probe: () => {
      probes += 1
      // 1: DSH runs, 2: it exited, 3: the relaunch is confirmed running.
      return osascriptResult({ stdout: probes === 2 ? 'false\n' : 'true\n' })
    },
    update: () => {
      version = '0.11.13'
      return osascriptResult()
    },
  })
  const result = run({
    mode: 'update-and-restart',
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PACKAGES: 'easydsh' },
    execPath: '/usr/bin/node',
    exists: appExists,
    readVersion: () => version,
    cwd: '/tmp/easydsh-profile-fixture',
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(calls[0], { file: APP_NODE, args: [APP_PNPM, 'update', 'easydsh'], timeoutMs: UPDATE_TIMEOUT_MS })
  assert.equal(envs[0].ELECTRON_RUN_AS_NODE, '1')
  assert.match(result.stdout.join('\n'), /0\.11\.12 → 0\.11\.13/)
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, POLL_INTERVAL_MS, LAUNCH_SETTLE_MS, LAUNCH_VERIFY_INTERVAL_MS])
  assert.equal(calls[1].file, OSASCRIPT)
  assert.deepEqual(calls[1].args, ['-e', PROBE_QUERY])
  assert.equal(calls[2].file, OSASCRIPT)
  assert.deepEqual(calls[2].args, ['-e', QUIT_SCRIPT])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', '-b', DSH_BUNDLE_ID]])
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
  assert.deepEqual(result.statuses.map((status) => status.phase), ['updating', 'restarting', 'done'])
})

test('the helper updates every named package in one pnpm call and trims the env list', () => {
  let probes = 0
  const versions = new Map([['alpha', '1.0.0'], ['@scope/plugin', '2.0.0']])
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      return osascriptResult({ stdout: probes === 2 ? 'false\n' : 'true\n' })
    },
    update: (file, args) => {
      for (const name of args.slice(2)) versions.set(name, `${name === 'alpha' ? '1.1.0' : '2.1.0'}`)
      return osascriptResult()
    },
  })
  const result = run({
    mode: 'update-and-restart',
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PACKAGES: ' alpha , @scope/plugin , , alpha ' },
    execPath: '/usr/bin/node',
    exists: appExists,
    readVersion: (dir, name) => versions.get(name) ?? '',
    cwd: '/tmp/easydsh-profile-fixture',
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(calls[0], { file: APP_NODE, args: [APP_PNPM, 'update', 'alpha', '@scope/plugin'], timeoutMs: UPDATE_TIMEOUT_MS })
  assert.equal(calls.filter((call) => call.args[1] === 'update').length, 1, 'one pnpm call for all packages')
  assert.match(result.stdout.join('\n'), /alpha 已更新：1\.0\.0 → 1\.1\.0/)
  assert.match(result.stdout.join('\n'), /@scope\/plugin 已更新：2\.0\.0 → 2\.1\.0/)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['updating', 'restarting', 'done'])
  assert.deepEqual(calls.filter((call) => call.file === OPEN).map((call) => call.args), [['-n', '-b', DSH_BUNDLE_ID]])
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
})

test('the helper only restarts when the package list is empty or the mode is restart', () => {
  for (const scenario of [
    { label: 'empty list', mode: 'update-and-restart', env: { EASYDSH_RESTART_PACKAGES: '' } },
    { label: 'blank list', mode: 'update-and-restart', env: { EASYDSH_RESTART_PACKAGES: '  ,  ' } },
    { label: 'missing variable', mode: 'update-and-restart', env: {} },
    { label: 'restart mode with names', mode: 'restart', env: { EASYDSH_RESTART_PACKAGES: 'easydsh' } },
  ]) {
    let probes = 0
    const { exec, calls } = recorder({
      probe: () => {
        probes += 1
        // 1: not running, 2: the relaunch is confirmed running.
        return osascriptResult({ stdout: probes === 1 ? 'false\n' : 'true\n' })
      },
    })
    const result = run({
      mode: scenario.mode,
      env: scenario.env,
      execPath: APP_NODE,
      exists: appExists,
      cwd: '/tmp/easydsh-profile-fixture',
      exec,
    })
    assert.equal(result.code, 0, scenario.label)
    assert.equal(calls.some((call) => call.args[1] === 'update'), false, `${scenario.label} must not run pnpm update`)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'], scenario.label)
    assert.deepEqual(
      calls.filter((call) => call.file === OPEN).map((call) => call.args),
      [['-n', '-b', DSH_BUNDLE_ID]],
      scenario.label,
    )
    assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS }, scenario.label)
  }
})

test('the helper never quits or opens when pnpm is missing, fails or times out', () => {
  const scenarios = [
    { label: 'missing pnpm', exists: () => false, update: undefined, code: 'pnpm-missing', stderr: /pnpm/ },
    { label: 'non-zero exit', exists: appExists, update: () => osascriptResult({ status: 1, stderr: 'ERR_PNPM_NO_MATCHING_VERSION' }), code: 'update-failed', stderr: /ERR_PNPM_NO_MATCHING_VERSION/ },
    { label: 'timeout', exists: appExists, update: () => osascriptResult({ status: null, timedOut: true }), code: 'update-failed', stderr: /超时/ },
    { label: 'spawn error', exists: appExists, update: () => osascriptResult({ status: null, errorCode: 'ENOENT' }), code: 'update-failed', stderr: /ENOENT/ },
  ]
  for (const scenario of scenarios) {
    const calls = []
    const exec = (file, args, options = {}) => {
      calls.push({ file, args, timeoutMs: options.timeoutMs })
      if (args[1] === 'update') return scenario.update?.() ?? osascriptResult()
      throw new Error(`must not run ${file} ${args.join(' ')}`)
    }
    const result = run({
      mode: 'update-and-restart',
      env: { EASYDSH_RESTART_PACKAGES: 'easydsh' },
      execPath: APP_NODE,
      exists: scenario.exists,
      readVersion: () => '0.11.12',
      cwd: '/tmp/easydsh-profile-fixture',
      exec,
    })
    assert.equal(result.code, 1, scenario.label)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['updating', 'failed'], scenario.label)
    assert.equal(result.statuses.at(-1).code, scenario.code, scenario.label)
    assert.match(result.stderr.join('\n'), scenario.stderr, scenario.label)
    assert.equal(result.stdout.length, 0, scenario.label)
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS], scenario.label)
    assert.equal(calls.some((call) => call.file === OSASCRIPT || call.file === OPEN), false, scenario.label)
    if (scenario.label === 'missing pnpm') assert.equal(calls.length, 0)
  }
})

test('the helper rejects invalid package names before spawning pnpm and never quits or opens', () => {
  for (const packages of ['--global', '-g', 'easydsh --global', '../escape', '@scope/', 'a\nb']) {
    const { exec, calls } = recorder({
      probe: () => {
        throw new Error('must not probe osascript for an invalid package list')
      },
    })
    const result = run({
      mode: 'update-and-restart',
      env: { EASYDSH_RESTART_PACKAGES: packages },
      execPath: APP_NODE,
      exists: appExists,
      cwd: '/tmp/easydsh-profile-fixture',
      exec,
    })
    assert.equal(result.code, 1, packages)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['updating', 'failed'], packages)
    assert.equal(result.statuses.at(-1).code, 'update-failed', packages)
    assert.match(result.stderr.join('\n'), /不是有效的插件名/, packages)
    assert.equal(calls.length, 0, packages)
  }
})

test('the helper truncates long update stderr before writing it to the log', () => {
  const long = 'x'.repeat(5000)
  const exec = (file, args) => {
    if (args[1] === 'update') return osascriptResult({ status: 1, stderr: long })
    throw new Error('must not run osascript after a failed update')
  }
  const result = run({
    mode: 'update-and-restart',
    env: { EASYDSH_RESTART_PACKAGES: 'easydsh' },
    execPath: APP_NODE,
    exists: appExists,
    readVersion: () => '0.11.12',
    cwd: '/tmp/easydsh-profile-fixture',
    exec,
  })
  assert.equal(result.code, 1)
  const line = result.stderr.join('\n')
  assert.ok(line.includes('x'.repeat(100)), 'stderr keeps the beginning of the update output')
  assert.ok(line.length < 2200, `stderr line must stay bounded, got ${line.length}`)
})

test('runUpdateInHelper resolves its own node and pnpm entry without npm_execpath', () => {
  const calls = []
  const exec = (file, args, options = {}) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs, env: options.env })
    return osascriptResult()
  }
  let version = '1.0.0'
  const result = runUpdateInHelper({
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, PATH: '/usr/bin' },
    execPath: '/usr/bin/node',
    cwd: '/tmp/easydsh-profile-fixture',
    exec,
    exists: appExists,
    readVersion: () => {
      version = version === '1.0.0' ? '1.1.0' : version
      return version
    },
    stdout: () => {},
    stderr: () => {},
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls[0].args, [APP_PNPM, 'update', 'easydsh'])
  assert.equal(calls[0].file, APP_NODE)
  assert.equal(calls[0].timeoutMs, UPDATE_TIMEOUT_MS)
  assert.equal(calls[0].env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(calls[0].env.PATH, '/usr/bin')

  const missing = runUpdateInHelper({
    env: {},
    execPath: '/usr/bin/node',
    exists: () => false,
    exec: () => {
      throw new Error('must not spawn without pnpm')
    },
    stdout: () => {},
    stderr: () => {},
  })
  assert.deepEqual(missing, { ok: false, code: 'pnpm-missing' })
})

test('runUpdateInHelper updates an explicit package list in one call and reports per-package versions', () => {
  const calls = []
  const versions = new Map([['alpha', '1.0.0'], ['beta', '2.0.0']])
  const out = []
  const result = runUpdateInHelper({
    packages: [' alpha ', 'beta', 'alpha'],
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    execPath: '/usr/bin/node',
    cwd: '/tmp/easydsh-profile-fixture',
    exec: (file, args, options = {}) => {
      calls.push({ file, args, timeoutMs: options.timeoutMs })
      for (const name of args.slice(2)) versions.set(name, name === 'alpha' ? '1.1.0' : '2.0.0')
      return osascriptResult()
    },
    exists: appExists,
    readVersion: (dir, name) => versions.get(name) ?? '',
    stdout: (line) => out.push(line),
    stderr: () => {},
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, [APP_PNPM, 'update', 'alpha', 'beta'])
  assert.deepEqual(result, {
    ok: true,
    results: [
      { name: 'alpha', before: '1.0.0', after: '1.1.0' },
      { name: 'beta', before: '2.0.0', after: '2.0.0' },
    ],
  })
  assert.match(out.join('\n'), /alpha 已更新：1\.0\.0 → 1\.1\.0/)
  assert.match(out.join('\n'), /beta 版本未变化：2\.0\.0/)

  const empty = runUpdateInHelper({
    packages: [],
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    exec: () => {
      throw new Error('must not spawn without packages')
    },
    exists: appExists,
  })
  assert.deepEqual(empty, { ok: true, results: [] })

  const invalid = runUpdateInHelper({
    packages: ['easydsh', '--global'],
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE },
    exec: () => {
      throw new Error('must not spawn with an invalid package name')
    },
    exists: appExists,
    stderr: () => {},
  })
  assert.deepEqual(invalid, { ok: false, code: 'update-failed' })
})

test('win32: tasklist probe, graceful taskkill without /F, forced parent kill, then detached relaunch', () => {
  const pid = 4321
  let probes = 0
  const { exec, calls } = platformExec({
    tasklist: (args) => {
      if (args[1] === `IMAGENAME eq ${WIN_IMAGE}`) {
        // Discovery never runs with EASYDSH_RESTART_PID set: this is the
        // post-launch liveness probe naming the launched image.
        assert.deepEqual(args, ['/FI', `IMAGENAME eq ${WIN_IMAGE}`, '/FO', 'CSV', '/NH'])
        return tasklistRunning(5150)
      }
      assert.deepEqual(args, ['/FI', `PID eq ${pid}`, '/NH'])
      probes += 1
      // Initial probe plus the 40 graceful polls still see the PID; the first
      // poll after the forced kill reports it gone.
      return probes <= 1 + PLATFORM_POLL_LIMIT ? tasklistRunning(pid) : tasklistEmpty()
    },
  })
  const env = {
    SystemRoot: WIN_ROOT,
    EASYDSH_RESTART_PID: String(pid),
    PATH: '/usr/bin',
    ELECTRON_RUN_AS_NODE: '1',
    EASYDSH_RESTART_MODE: 'restart',
    EASYDSH_RESTART_PACKAGES: '',
    EASYDSH_RESTART_BOOT_ID: 'boot-win',
    TUNNEL_TOKEN: 'secret',
    CLOUDFLARE_API_TOKEN: 'secret2',
    KEEP_ME: 'yes',
  }
  const result = run({
    platform: 'win32',
    env,
    execPath: WIN_APP,
    exists: (candidate) => candidate === WIN_TASKLIST || candidate === WIN_TASKKILL,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.ok(result.stderr.some((line) => /优雅请求/.test(line)), 'logs the graceful request step')
  assert.ok(result.stderr.some((line) => line.includes('已强制结束 DSH 主进程，依赖 Host 自行收尾')), 'logs the forced parent kill')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
  assert.equal(result.sleeps.length, 1 + PLATFORM_POLL_LIMIT + 1 + 1 + 1)
  assert.equal(result.sleeps[0], HELPER_SETTLE_MS)
  assert.equal(result.sleeps.slice(1, 1 + PLATFORM_POLL_LIMIT + 1).every((ms) => ms === PLATFORM_POLL_INTERVAL_MS), true)
  assert.equal(result.sleeps.at(-2), LAUNCH_SETTLE_MS, 'settles once before the relaunch')
  assert.equal(result.sleeps.at(-1), LAUNCH_VERIFY_INTERVAL_MS, 'polls once to confirm the relaunch')

  const tasklistCalls = calls.filter((call) => call.file === WIN_TASKLIST)
  const taskkillCalls = calls.filter((call) => call.file === WIN_TASKKILL)
  assert.equal(tasklistCalls.length, 1 + PLATFORM_POLL_LIMIT + 1 + 1, 'plus the launch liveness probe')
  assert.equal(tasklistCalls.every((call) => call.timeoutMs === PLATFORM_COMMAND_TIMEOUT_MS), true)
  assert.deepEqual(taskkillCalls.map((call) => call.args), [['/PID', String(pid)], ['/PID', String(pid), '/F']])
  assert.equal(taskkillCalls.every((call) => !call.args.includes('/T')), true, 'never kills the child tree')
  assert.equal(taskkillCalls[0].args.includes('/F'), false, 'graceful request must not force')
  // Command order: probe -> graceful taskkill -> 40 probes -> forced taskkill -> probe
  // -> image-name liveness probe after the relaunch.
  assert.equal(calls[0].file, WIN_TASKLIST)
  assert.equal(calls[1].file, WIN_TASKKILL)
  assert.deepEqual(calls[1].args, ['/PID', String(pid)])
  assert.equal(calls[2 + PLATFORM_POLL_LIMIT].file, WIN_TASKKILL)
  assert.deepEqual(calls[2 + PLATFORM_POLL_LIMIT].args, ['/PID', String(pid), '/F'])
  assert.deepEqual(calls.at(-1), {
    file: WIN_TASKLIST,
    args: ['/FI', `IMAGENAME eq ${WIN_IMAGE}`, '/FO', 'CSV', '/NH'],
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
  })
  assert.equal(calls.length, 2 + PLATFORM_POLL_LIMIT + 2 + 1)

  assert.equal(result.spawns.length, 1)
  const launch = result.spawns[0]
  assert.equal(launch.file, WIN_APP)
  assert.deepEqual(launch.args, [])
  assert.equal(launch.options.detached, true)
  assert.equal(launch.options.stdio, 'ignore')
  const launchEnv = launch.options.env
  assert.equal(Object.hasOwn(launchEnv, 'ELECTRON_RUN_AS_NODE'), false)
  assert.equal(Object.keys(launchEnv).some((key) => key.startsWith('EASYDSH_RESTART_')), false)
  assert.equal(launchEnv.TUNNEL_TOKEN, undefined)
  assert.equal(launchEnv.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(launchEnv.KEEP_ME, 'yes')
  assert.equal(launchEnv.PATH, '/usr/bin')
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1', 'the input env is not mutated')
})

test('win32: a graceful exit never forces the process and uses bare tool names without SystemRoot', () => {
  const pid = 2468
  let probes = 0
  const { exec, calls } = platformExec({
    tasklist: (args) => {
      if (args[1] === `IMAGENAME eq ${WIN_IMAGE}`) return tasklistRunning(5150)
      probes += 1
      assert.deepEqual(args, ['/FI', `PID eq ${pid}`, '/NH'])
      return probes <= 3 ? tasklistRunning(pid) : tasklistEmpty()
    },
  })
  const result = run({
    platform: 'win32',
    env: { EASYDSH_RESTART_PID: String(pid), PATH: '/usr/bin' },
    execPath: WIN_APP,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, 250, 250, 250, LAUNCH_SETTLE_MS, 250])
  assert.equal(result.stderr.some((line) => /优雅请求/.test(line)), true)
  assert.equal(result.stderr.some((line) => /强制/.test(line)), false)
  assert.equal(calls.every((call) => call.file === 'tasklist' || call.file === 'taskkill'), true)
  const taskkillCalls = calls.filter((call) => call.file === 'taskkill')
  assert.deepEqual(taskkillCalls.map((call) => call.args), [['/PID', String(pid)]])
  assert.equal(calls.some((call) => call.args.includes('/F')), false)
  assert.equal(result.spawns.length, 1)
})

test('win32: SystemRoot taskkill/tasklist paths are used only when present', () => {
  let listings = 0
  const { exec, calls } = platformExec({
    tasklist: (args) => {
      if (args[1] === `IMAGENAME eq ${WIN_IMAGE}`) {
        listings += 1
        // Discovery names the old PID 3100; the listing after the relaunch
        // names the freshly started process instead.
        const listed = listings === 1 ? '3100' : '5150'
        return commandResult({ stdout: `"${WIN_IMAGE}","${listed}","Console","1","1 K"\r\n` })
      }
      return tasklistEmpty()
    },
  })
  const result = run({
    platform: 'win32',
    env: { SystemRoot: WIN_ROOT, PATH: '/usr/bin' },
    execPath: WIN_APP,
    exists: () => false,
    exec,
  })
  assert.equal(result.code, 0)
  assert.equal(calls[0].file, 'tasklist')
  assert.equal(calls[1].file, 'tasklist')
  assert.deepEqual(calls[1].args, ['/FI', 'PID eq 3100', '/NH'])
  assert.equal(result.spawns.length, 1)
})

test('win32: unreadable probes fail closed without killing or relaunching', () => {
  for (const probe of [
    commandResult({ timedOut: true }),
    commandResult({ status: null, errorCode: 'ENOENT' }),
    commandResult({ status: 1, stdout: 'ERROR: Invalid argument/option\r\n' }),
  ]) {
    const { exec, calls } = platformExec({ tasklist: () => probe })
    const result = run({ platform: 'win32', env: { EASYDSH_RESTART_PID: '77' }, execPath: WIN_APP, exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.match(result.stderr.join('\n'), /无法确认 DSH 是否在运行/)
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS])
    assert.equal(calls.length, 1)
    assert.equal(calls.some((call) => basename(call.file).startsWith('taskkill')), false)
    assert.equal(result.spawns.length, 0)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
    assert.equal(result.statuses.at(-1).code, 'unknown')
  }
})

test('win32: a poll that cannot confirm the exit fails closed without forcing or relaunching', () => {
  let probes = 0
  const { exec, calls } = platformExec({
    tasklist: () => {
      probes += 1
      return probes === 1 ? tasklistRunning(99) : commandResult({ timedOut: true })
    },
  })
  const result = run({ platform: 'win32', env: { EASYDSH_RESTART_PID: '99' }, execPath: WIN_APP, exec })
  assert.equal(result.code, 1)
  assert.match(result.stderr.join('\n'), /无法确认 DSH 是否已退出/)
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, 250])
  // Only the graceful request was sent; the poll failure stops before any force kill.
  assert.deepEqual(
    calls.filter((call) => basename(call.file).startsWith('taskkill')).map((call) => call.args),
    [['/PID', '99']],
  )
  assert.equal(result.spawns.length, 0)
  assert.equal(result.statuses.at(-1).code, 'unknown')
})

test('win32: missing or invalid EASYDSH_RESTART_PID falls back to image-name discovery', () => {
  for (const pidEnv of [undefined, '', 'not-a-pid', '-5', '0', '12.5']) {
    const label = String(pidEnv)
    let listings = 0
    const { exec, calls } = platformExec({
      tasklist: (args) => {
        if (args[0] === '/FI' && args[1] === `IMAGENAME eq ${WIN_IMAGE}`) {
          listings += 1
          if (listings > 1) {
            // After the relaunch the listing shows the new process; the old
            // candidate 2000 is gone.
            return commandResult({ stdout: `"${WIN_IMAGE}","5150","Console","1","123,456 K"\r\n` })
          }
          return commandResult({
            stdout: [
              // The helper itself matches the image name and is dropped.
              `"${WIN_IMAGE}","${process.pid}","Console","1","10,000 K"`,
              `"${WIN_IMAGE}","2000","Console","1","123,456 K"`,
              '',
            ].join('\r\n'),
          })
        }
        // The single remaining candidate (2000) is already gone.
        assert.deepEqual(args, ['/FI', 'PID eq 2000', '/NH'])
        return tasklistEmpty()
      },
    })
    const result = run({
      platform: 'win32',
      env: pidEnv === undefined ? {} : { EASYDSH_RESTART_PID: pidEnv },
      execPath: WIN_APP,
      exec,
    })
    assert.equal(result.code, 0, label)
    assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'], label)
    assert.deepEqual(calls[0], {
      file: 'tasklist',
      args: ['/FI', `IMAGENAME eq ${WIN_IMAGE}`, '/FO', 'CSV', '/NH'],
      timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
    }, label)
    assert.deepEqual(calls[1], {
      file: 'tasklist',
      args: ['/FI', 'PID eq 2000', '/NH'],
      timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
    }, label)
    assert.equal(result.spawns.length, 1, label)
    assert.equal(result.spawns[0].file, WIN_APP, label)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'], label)
  }
})

test('win32: two or more matching processes cannot be told apart and fail closed', () => {
  const { exec, calls } = platformExec({
    tasklist: () => commandResult({
      stdout: [
        `"${WIN_IMAGE}","2000","Console","1","123,456 K"`,
        `"${WIN_IMAGE}","1111","Console","1","99,999 K"`,
        '',
      ].join('\r\n'),
    }),
  })
  const result = run({ platform: 'win32', env: {}, execPath: WIN_APP, exec })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [])
  assert.match(result.stderr.join('\n'), /无法唯一定位 DSH 主进程/)
  assert.match(result.stderr.join('\n'), /从设置页重启或手动退出后重新打开 DSH/)
  // Only the discovery command ran: nothing is probed, killed or relaunched.
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[1], `IMAGENAME eq ${WIN_IMAGE}`)
  assert.equal(result.spawns.length, 0)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'unknown')
})

test('win32: discovery failures fail closed while an empty listing means not running', () => {
  for (const discovery of [
    commandResult({ timedOut: true }),
    commandResult({ status: null, errorCode: 'ENOENT' }),
    commandResult({ status: 1, stdout: 'ERROR: Invalid argument/option\r\n' }),
  ]) {
    const { exec, calls } = platformExec({ tasklist: () => discovery })
    const result = run({ platform: 'win32', env: {}, execPath: WIN_APP, exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.match(result.stderr.join('\n'), /无法唯一定位 DSH 主进程/)
    assert.equal(calls.length, 1)
    assert.equal(calls.some((call) => /^taskkill/u.test(basename(call.file))), false)
    assert.equal(result.spawns.length, 0)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
    assert.equal(result.statuses.at(-1).code, 'unknown')
  }
  // No matching task at all is a definite "stopped", so DSH is opened; the
  // relaunch is then confirmed by the same image-name listing showing the new
  // process.
  let listings = 0
  const { exec, calls } = platformExec({
    tasklist: () => {
      listings += 1
      return listings === 1
        ? commandResult({ stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' })
        : tasklistRunning(5150)
    },
  })
  const result = run({ platform: 'win32', env: {}, execPath: WIN_APP, exec })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.equal(calls.some((call) => /^taskkill/u.test(basename(call.file))), false)
  assert.equal(result.spawns.length, 1)
  assert.equal(listings, 2, 'discovery listing, then the launch verification listing')
})

test('linux: kill -0 probe, kill -TERM, forced parent kill -KILL, then detached relaunch', () => {
  const pid = 900
  let probes = 0
  const signals = []
  const { exec, calls } = platformExec({
    kill: (args) => {
      if (args[0] === '-0') {
        probes += 1
        // Initial probe + 40 graceful polls still alive; gone after -KILL.
        return commandResult({ status: probes <= 1 + PLATFORM_POLL_LIMIT ? 0 : 1 })
      }
      signals.push(args)
      return commandResult()
    },
    pgrep: (args) => {
      // Launch verification: the relaunched app binary is in the process table.
      assert.deepEqual(args, ['-f', LINUX_APP])
      return commandResult({ stdout: '951\n' })
    },
  })
  const result = run({
    platform: 'linux',
    env: {
      EASYDSH_RESTART_PID: String(pid),
      EASYDSH_RESTART_APP: LINUX_APP,
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      EASYDSH_RESTART_MODE: 'restart',
      EASYDSH_RESTART_PACKAGES: '',
      EASYDSH_RESTART_BOOT_ID: 'boot-linux',
      TUNNEL_TOKEN: 'secret',
      KEEP_ME: 'yes',
    },
    execPath: LINUX_NODE,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.ok(result.stderr.some((line) => line.includes('已强制结束 DSH 主进程，依赖 Host 自行收尾')))
  assert.equal(result.sleeps.length, 1 + PLATFORM_POLL_LIMIT + 1 + 1 + 1)
  assert.equal(result.sleeps[0], HELPER_SETTLE_MS)
  assert.equal(result.sleeps.slice(1, 1 + PLATFORM_POLL_LIMIT + 1).every((ms) => ms === PLATFORM_POLL_INTERVAL_MS), true)
  assert.equal(result.sleeps.at(-2), LAUNCH_SETTLE_MS, 'settles once before the relaunch')
  assert.equal(result.sleeps.at(-1), LAUNCH_VERIFY_INTERVAL_MS, 'polls once to confirm the relaunch')
  assert.deepEqual(signals, [['-TERM', String(pid)], ['-KILL', String(pid)]])
  assert.deepEqual(calls[0], { file: LINUX_KILL, args: ['-0', String(pid)], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  assert.deepEqual(calls[1], { file: LINUX_KILL, args: ['-TERM', String(pid)], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  const killCall = calls.find((call) => call.args[0] === '-KILL')
  assert.deepEqual(killCall, { file: LINUX_KILL, args: ['-KILL', String(pid)], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  assert.deepEqual(calls.at(-1), {
    file: 'pgrep',
    args: ['-f', LINUX_APP],
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
  }, 'the relaunch is verified through pgrep -f')
  assert.equal(calls.length, 1 + 1 + PLATFORM_POLL_LIMIT + 1 + 1 + 1)
  assert.equal(result.spawns.length, 1)
  assert.equal(result.spawns[0].file, LINUX_APP)
  assert.deepEqual(result.spawns[0].args, [])
  assert.equal(result.spawns[0].options.detached, true)
  assert.equal(result.spawns[0].options.stdio, 'ignore')
  const launchEnv = result.spawns[0].options.env
  assert.equal(Object.hasOwn(launchEnv, 'ELECTRON_RUN_AS_NODE'), false)
  assert.equal(Object.keys(launchEnv).some((key) => key.startsWith('EASYDSH_RESTART_')), false)
  assert.equal(launchEnv.TUNNEL_TOKEN, undefined)
  assert.equal(launchEnv.KEEP_ME, 'yes')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('linux: a SIGTERM exit skips the forced kill', () => {
  let probes = 0
  const { exec, calls } = platformExec({
    kill: (args) => {
      if (args[0] !== '-0') return commandResult()
      probes += 1
      return commandResult({ status: probes <= 3 ? 0 : 1 })
    },
    pgrep: () => commandResult({ stdout: '951\n' }),
  })
  const result = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_PID: '901', EASYDSH_RESTART_APP: LINUX_APP },
    execPath: LINUX_NODE,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, 250, 250, 250, LAUNCH_SETTLE_MS, 250])
  assert.ok(result.stderr.some((line) => /优雅请求/.test(line)))
  assert.equal(result.stderr.some((line) => /强制/.test(line)), false)
  assert.equal(calls.some((call) => call.args.includes('-KILL')), false)
  assert.deepEqual(calls.filter((call) => call.args[0] === '-TERM'), [
    { file: LINUX_KILL, args: ['-TERM', '901'], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS },
  ])
  assert.equal(result.spawns.length, 1)
  assert.equal(result.spawns[0].file, LINUX_APP)
})

test('linux: relaunch prefers $APPIMAGE and falls back to the app binary, cleaning the env', () => {
  for (const scenario of [
    {
      label: 'AppImage without APPDIR',
      env: { APPIMAGE: '/home/user/Apps/EasyDSH-0.11.13.AppImage', DSH_DESKTOP_NODE_EXECUTABLE: '/opt/DeepSeek Harness/DeepSeek Harness' },
      expected: '/home/user/Apps/EasyDSH-0.11.13.AppImage',
      // The AppImage runtime replaces its own command line with the inner
      // binary under $APPDIR, so without APPDIR nothing reliable is left to
      // match: the start stays unverified and is logged instead of probed.
      probe: null,
    },
    {
      label: 'AppImage inside its mount directory',
      env: { APPIMAGE: '/home/user/Apps/EasyDSH-0.11.13.AppImage', APPDIR: '/tmp/.mount_EasyDSabcd' },
      expected: '/home/user/Apps/EasyDSH-0.11.13.AppImage',
      // Each AppImage start mounts a new random directory, so the inherited
      // APPDIR can never match the relaunched instance: stay unverified.
      probe: null,
    },
    {
      label: 'Host-injected app',
      env: { EASYDSH_RESTART_APP: LINUX_APP, DSH_DESKTOP_NODE_EXECUTABLE: '/opt/DeepSeek Harness/DeepSeek Harness' },
      expected: LINUX_APP,
      probe: LINUX_APP,
    },
    {
      label: 'override binary',
      env: { DSH_DESKTOP_NODE_EXECUTABLE: '/opt/DeepSeek Harness/DeepSeek Harness' },
      expected: '/opt/DeepSeek Harness/DeepSeek Harness',
      probe: '/opt/DeepSeek Harness/DeepSeek Harness',
    },
    {
      label: 'execPath',
      env: {},
      execPath: LINUX_APP,
      expected: LINUX_APP,
      probe: LINUX_APP,
    },
  ]) {
    const pgrepCalls = []
    const { exec } = platformExec({
      kill: () => commandResult({ status: 1 }),
      pgrep: (args) => {
        pgrepCalls.push(args)
        return commandResult({ stdout: '951\n' })
      },
    })
    const result = run({
      platform: 'linux',
      env: { EASYDSH_RESTART_PID: '902', ELECTRON_RUN_AS_NODE: '1', ...scenario.env },
      execPath: scenario.execPath ?? LINUX_NODE,
      exec,
    })
    assert.equal(result.code, 0, scenario.label)
    assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'], scenario.label)
    assert.equal(result.spawns.length, 1, scenario.label)
    assert.equal(result.spawns[0].file, scenario.expected, scenario.label)
    assert.deepEqual(result.spawns[0].args, [], scenario.label)
    assert.equal(result.spawns[0].options.detached, true, scenario.label)
    assert.equal(result.spawns[0].options.stdio, 'ignore', scenario.label)
    const launchEnv = result.spawns[0].options.env
    assert.equal(Object.hasOwn(launchEnv, 'ELECTRON_RUN_AS_NODE'), false, scenario.label)
    assert.equal(Object.keys(launchEnv).some((key) => key.startsWith('EASYDSH_RESTART_')), false, scenario.label)
    assert.equal(launchEnv.APPIMAGE, scenario.env.APPIMAGE, scenario.label)
    assert.deepEqual(pgrepCalls, scenario.probe === null ? [] : [['-f', scenario.probe]], scenario.label)
    if (scenario.probe === null) {
      assert.ok(result.stderr.some((line) => line.includes('未验证启动')), scenario.label)
      assert.equal(result.stderr.join('\n').includes('/home/user'), false, 'the degradation log carries no path')
    }
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'], scenario.label)
  }
})

test('linux: discovery runs pgrep -f, drops self, ancestors and Chromium children, then relaunches', () => {
  const ancestorChain = new Map([[process.pid, 900800], [900800, 900801], [900801, null]])
  const { exec, calls } = platformExec({
    pgrep: (args) => {
      if (args[1] === LINUX_NODE) {
        assert.deepEqual(args, ['-f', LINUX_NODE])
        return commandResult({
          stdout: [process.pid, 900800, 900801, 441, 442, 'not-a-pid', ''].join('\n'),
        })
      }
      // Launch verification after the relaunch: the app binary is running.
      assert.deepEqual(args, ['-f', LINUX_APP])
      return commandResult({ stdout: '443\n' })
    },
    kill: () => commandResult({ status: 1 }),
  })
  const result = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_APP: LINUX_APP },
    execPath: LINUX_NODE,
    exec,
    readStat: (pid) => ancestorChain.get(pid) ?? null,
    readCmdline: (pid) => (pid === 442 ? `${LINUX_NODE}\0--type=renderer\0` : `${LINUX_NODE}\0`),
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.deepEqual(calls[0], { file: 'pgrep', args: ['-f', LINUX_NODE], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  // The Chromium renderer child (442) is dropped, so 441 is the only candidate.
  assert.deepEqual(calls[1], { file: LINUX_KILL, args: ['-0', '441'], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  assert.deepEqual(calls.at(-1), { file: 'pgrep', args: ['-f', LINUX_APP], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  assert.equal(result.spawns.length, 1)
  assert.equal(result.spawns[0].file, LINUX_APP)
})

test('linux: discovery regex-escapes the executable path and fails closed on ambiguity or probe errors', () => {
  // Metacharacters in the app path must reach pgrep as a literal pattern.
  const dotted = '/opt/DeepSeek.Harness/bin/deepseek-harness'
  const escaped = '/opt/DeepSeek\\.Harness/bin/deepseek-harness'
  const single = platformExec({
    pgrep: (args) => {
      assert.deepEqual(args, ['-f', escaped])
      // Discovery sees the old candidate 441; the listing after the relaunch
      // shows the freshly started process 443 instead.
      return commandResult({ stdout: single.calls.length <= 1 ? '441\n' : '443\n' })
    },
    kill: () => commandResult({ status: 1 }),
  })
  const relaunched = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_APP: dotted },
    execPath: dotted,
    exec: single.exec,
    readStat: () => null,
    readCmdline: () => `${dotted}\0`,
  })
  assert.equal(relaunched.code, 0)
  assert.deepEqual(single.calls[0].args, ['-f', escaped])
  assert.deepEqual(single.calls[1], { file: LINUX_KILL, args: ['-0', '441'], timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS })
  assert.deepEqual(single.calls[2].args, ['-f', escaped], 'the relaunch is verified with the same literal pattern')

  const failClosed = [
    {
      label: 'two candidates',
      pgrep: () => commandResult({ stdout: '441\n442\n' }),
      readCmdline: () => `${LINUX_NODE}\0`,
    },
    {
      label: 'unreadable command line',
      pgrep: () => commandResult({ stdout: '441\n' }),
      readCmdline: () => null,
    },
    { label: 'pgrep timed out', pgrep: () => commandResult({ timedOut: true }), readCmdline: () => `${LINUX_NODE}\0` },
    { label: 'pgrep spawn error', pgrep: () => commandResult({ status: null, errorCode: 'ENOENT' }), readCmdline: () => `${LINUX_NODE}\0` },
    { label: 'pgrep exit 2', pgrep: () => commandResult({ status: 2 }), readCmdline: () => `${LINUX_NODE}\0` },
  ]
  for (const scenario of failClosed) {
    const { exec, calls } = platformExec({ pgrep: scenario.pgrep, kill: () => commandResult({ status: 1 }) })
    const result = run({
      platform: 'linux',
      env: { EASYDSH_RESTART_APP: LINUX_APP },
      execPath: LINUX_NODE,
      exec,
      readStat: () => null,
      readCmdline: scenario.readCmdline,
    })
    assert.equal(result.code, 1, scenario.label)
    assert.deepEqual(result.stdout, [], scenario.label)
    assert.match(result.stderr.join('\n'), /无法唯一定位 DSH 主进程/, scenario.label)
    assert.equal(calls.some((call) => call.file === LINUX_KILL), false, scenario.label)
    assert.equal(result.spawns.length, 0, scenario.label)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'], scenario.label)
    assert.equal(result.statuses.at(-1).code, 'unknown', scenario.label)
  }
})

test('linux: kill -0 probe failures fail closed without killing or relaunching', () => {
  for (const probe of [commandResult({ timedOut: true }), commandResult({ status: null, errorCode: 'ENOENT' })]) {
    const { exec, calls } = platformExec({ kill: (args) => (args[0] === '-0' ? probe : commandResult()) })
    const result = run({ platform: 'linux', env: { EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_PID: '903' }, execPath: LINUX_NODE, exec })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.match(result.stderr.join('\n'), /无法确认 DSH 是否在运行/)
    assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].args[0], '-0')
    assert.equal(result.spawns.length, 0)
    assert.equal(result.statuses.at(-1).code, 'unknown')
  }
})

test('linux: a poll that cannot confirm the exit fails closed', () => {
  let probes = 0
  const { exec, calls } = platformExec({
    kill: (args) => {
      if (args[0] !== '-0') return commandResult()
      probes += 1
      return probes === 1 ? commandResult({ status: 0 }) : commandResult({ timedOut: true })
    },
  })
  const result = run({ platform: 'linux', env: { EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_PID: '904' }, execPath: LINUX_NODE, exec })
  assert.equal(result.code, 1)
  assert.match(result.stderr.join('\n'), /无法确认 DSH 是否已退出/)
  assert.deepEqual(result.sleeps, [HELPER_SETTLE_MS, 250])
  assert.equal(calls.some((call) => call.args[0] === '-KILL'), false)
  assert.equal(result.spawns.length, 0)
  assert.equal(result.statuses.at(-1).code, 'unknown')
})

test('linux: a process still alive after the forced kill reports quit-timeout and never relaunches', () => {
  const { exec, calls } = platformExec({ kill: () => commandResult({ status: 0 }) })
  const result = run({ platform: 'linux', env: { EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_PID: '905' }, execPath: LINUX_NODE, exec })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [])
  assert.match(result.stderr.join('\n'), /强制结束 DSH 主进程后 DSH 仍在运行/)
  assert.equal(result.sleeps.length, 1 + PLATFORM_POLL_LIMIT + PLATFORM_POLL_LIMIT)
  assert.equal(result.sleeps.slice(1).every((ms) => ms === PLATFORM_POLL_INTERVAL_MS), true)
  assert.equal(calls.filter((call) => call.args[0] === '-TERM').length, 1)
  assert.equal(calls.filter((call) => call.args[0] === '-KILL').length, 1)
  assert.equal(result.spawns.length, 0)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'quit-timeout')
})

test('win32: a relaunch the process table does not list is retried once and then succeeds', () => {
  let launches = 0
  const { exec, calls } = platformExec({
    tasklist: (args) => {
      // The old PID is gone; the image-name listing only finds the app after
      // the second spawn attempt.
      if (args[1] === 'PID eq 4321') return tasklistEmpty()
      return launches >= 2 ? tasklistRunning(5150) : tasklistEmpty()
    },
  })
  const result = run({
    platform: 'win32',
    env: { EASYDSH_RESTART_PID: '4321' },
    execPath: WIN_APP,
    exec,
    spawn: () => {
      launches += 1
      return { pid: 4000 + launches, unref() {} }
    },
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.equal(result.spawns.length, 2, 'the relaunch is tried exactly once more')
  assert.equal(result.spawns[0].file, WIN_APP)
  assert.equal(result.spawns[1].file, WIN_APP)
  // A full verification window of listings, then the retry's first probe.
  assert.equal(calls.filter((call) => call.args[1] === `IMAGENAME eq ${WIN_IMAGE}`).length, LAUNCH_VERIFY_LIMIT + 1)
  // Settle, spawn and poll a full window, settle again, retry and confirm.
  assert.deepEqual(result.sleeps, [
    HELPER_SETTLE_MS,
    LAUNCH_SETTLE_MS,
    ...Array.from({ length: LAUNCH_VERIFY_LIMIT }, () => LAUNCH_VERIFY_INTERVAL_MS),
    LAUNCH_SETTLE_MS,
    LAUNCH_VERIFY_INTERVAL_MS,
  ])
  assert.ok(result.stderr.some((line) => line.includes('启动后未确认 DSH 正在运行，稍候重试一次')))
  assert.equal(result.stderr.join('\n').includes('C:/Program Files'), false, 'the log never records the app path')
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('win32: two relaunch attempts that never show up fail closed with open-failed', () => {
  const { exec, calls } = platformExec({ tasklist: () => tasklistEmpty() })
  const result = run({
    platform: 'win32',
    env: { EASYDSH_RESTART_PID: '4321' },
    execPath: WIN_APP,
    exec,
  })
  assert.equal(result.code, 1)
  assert.deepEqual(result.stdout, [], 'no opened/restarted line is printed without a verified launch')
  const log = result.stderr.join('\n')
  assert.match(log, /已请求启动 DSH，但未能确认它正在运行；请检查或手动启动 DSH/)
  assert.doesNotMatch(log, /已重新启动|已打开|不支持/)
  assert.equal(log.includes(WIN_APP), false, 'the log never records the app path')
  assert.equal(result.spawns.length, 2)
  assert.equal(calls.filter((call) => call.args[1] === `IMAGENAME eq ${WIN_IMAGE}`).length, 2 * LAUNCH_VERIFY_LIMIT)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'open-failed')
  // The boot-scoped status keeps the boot id; the summary stays boot-independent.
  assert.deepEqual(result.summaries, [
    { phase: 'restarting', startedAt: result.statuses[0].startedAt },
    {
      phase: 'failed',
      code: 'open-failed',
      startedAt: result.statuses[0].startedAt,
      finishedAt: result.statuses[1].finishedAt,
    },
  ])
})

test('an unreadable launch probe fails closed without a second spawn', () => {
  for (const scenario of [
    {
      label: 'win32 tasklist timeout',
      platform: 'win32',
      env: { EASYDSH_RESTART_PID: '4321' },
      execPath: WIN_APP,
      handlers: { tasklist: (args) => (args[1] === 'PID eq 4321' ? tasklistEmpty() : commandResult({ timedOut: true })) },
      probeCount: (calls) => calls.filter((call) => call.args[1] === `IMAGENAME eq ${WIN_IMAGE}`).length,
    },
    {
      label: 'linux pgrep missing',
      platform: 'linux',
      env: { EASYDSH_RESTART_PID: '4321', EASYDSH_RESTART_APP: LINUX_APP },
      execPath: LINUX_NODE,
      handlers: {
        kill: () => commandResult({ status: 1 }),
        pgrep: () => commandResult({ status: null, errorCode: 'ENOENT' }),
      },
      probeCount: (calls) => calls.filter((call) => call.file === 'pgrep').length,
    },
  ]) {
    const { exec, calls } = platformExec(scenario.handlers)
    const result = run({
      platform: scenario.platform,
      env: scenario.env,
      execPath: scenario.execPath,
      exec,
    })
    assert.equal(result.code, 1, scenario.label)
    assert.deepEqual(result.stdout, [], scenario.label)
    assert.match(result.stderr.join('\n'), /无法确认 DSH 是否已启动；请检查或手动启动/, scenario.label)
    assert.doesNotMatch(result.stderr.join('\n'), /不支持|已重新启动|已打开/, scenario.label)
    assert.equal(result.spawns.length, 1, `${scenario.label}: an unreadable probe never spawns a second instance`)
    assert.equal(scenario.probeCount(calls), LAUNCH_VERIFY_LIMIT, scenario.label)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'], scenario.label)
    assert.equal(result.statuses.at(-1).code, 'open-failed', scenario.label)
    assert.equal(result.summaries.at(-1).code, 'open-failed', scenario.label)
  }
})

test('linux: an AppImage relaunch without APPDIR logs one unverified-start line and keeps going', () => {
  const appImage = '/home/user/Apps/EasyDSH-0.11.13.AppImage'
  const { exec, calls } = platformExec({
    kill: () => commandResult({ status: 1 }),
    pgrep: () => {
      throw new Error('no process probe may run when no pattern can be built')
    },
  })
  const result = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_PID: '4321', APPIMAGE: appImage },
    execPath: LINUX_NODE,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: DSH 未在运行，已打开'])
  assert.equal(result.spawns.length, 1)
  assert.equal(result.spawns[0].file, appImage)
  const unverified = result.stderr.filter((line) => line.includes('未验证启动'))
  assert.equal(unverified.length, 1, 'the degradation is logged exactly once')
  assert.match(unverified[0], /按已启动继续/)
  assert.equal(result.stderr.join('\n').includes('/home/user'), false, 'the degradation log carries no path')
  assert.equal(calls.some((call) => call.file === 'pgrep'), false)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
  assert.deepEqual(result.summaries, [
    { phase: 'restarting', startedAt: result.statuses[0].startedAt },
    { phase: 'done', startedAt: result.statuses[0].startedAt, finishedAt: result.statuses[1].finishedAt },
  ])
})

test('probeAppLiveness reads the Windows listing and fails closed on probe errors', () => {
  const probe = (result, options = {}) => {
    const calls = []
    const state = probeAppLiveness('win32', {
      env: { SystemRoot: WIN_ROOT },
      exists: () => true,
      launchExec: WIN_APP,
      excludePids: new Set([4321]),
      exec: (file, args, execOptions) => {
        calls.push({ file, args, timeoutMs: execOptions.timeoutMs })
        return result
      },
      ...options,
    })
    return { state, calls }
  }
  const listing = ['/FI', `IMAGENAME eq ${WIN_IMAGE}`, '/FO', 'CSV', '/NH']
  const running = probe(tasklistRunning(5150))
  assert.equal(running.state, 'running')
  assert.deepEqual(running.calls, [{ file: WIN_TASKLIST, args: listing, timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS }])
  // The helper itself and the old main process match the image name too.
  assert.equal(probe(tasklistRunning(process.pid)).state, 'stopped')
  assert.equal(probe(tasklistRunning(4321)).state, 'stopped')
  assert.equal(probe(commandResult({ stdout: `"${WIN_IMAGE}","5150","Console","1","1 K"\r\n"${WIN_IMAGE}","4321","Console","1","1 K"\r\n` })).state, 'running')
  // A clean listing without rows, an INFO line or unparseable rows mean stopped.
  for (const empty of [
    commandResult({ stdout: '' }),
    tasklistEmpty(),
    commandResult({ stdout: 'not csv at all\r\n' }),
    commandResult({ stdout: `"${WIN_IMAGE}","not-a-pid","Console","1","1 K"\r\n` }),
  ]) {
    assert.equal(probe(empty).state, 'stopped', JSON.stringify(empty.stdout))
  }
  // Every unreadable probe is unknown, never stopped.
  for (const failure of [
    commandResult({ timedOut: true }),
    commandResult({ status: null, errorCode: 'ENOENT' }),
    commandResult({ status: 1, stdout: 'ERROR: Invalid argument/option\r\n' }),
    commandResult({ status: null }),
  ]) {
    assert.equal(probe(failure).state, 'unknown', JSON.stringify(failure))
  }
  // Without a SystemRoot tasklist.exe the bare tool name is used.
  assert.equal(probe(tasklistRunning(5150), { env: {}, exists: () => false }).calls[0].file, 'tasklist')
  // No launch target and no execPath: no probe can be built.
  const unbuildable = probe(tasklistRunning(5150), { launchExec: '', execPath: '' })
  assert.equal(unbuildable.state, 'unknown')
  assert.deepEqual(unbuildable.calls, [])
})

test('probeAppLiveness matches the Linux app with pgrep -f and fails closed on probe errors', () => {
  const probe = (result, options = {}) => {
    const calls = []
    const state = probeAppLiveness('linux', {
      env: {},
      launchExec: LINUX_APP,
      excludePids: new Set([4321]),
      exec: (file, args, execOptions) => {
        calls.push({ file, args, timeoutMs: execOptions.timeoutMs })
        return result
      },
      ...options,
    })
    return { state, calls }
  }
  const running = probe(commandResult({ stdout: '951\n' }))
  assert.equal(running.state, 'running')
  assert.deepEqual(running.calls, [{
    file: 'pgrep',
    args: ['-f', LINUX_APP],
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
  }])
  // The helper itself, its ancestors and the old main process never count.
  assert.equal(probe(commandResult({ stdout: `${process.pid}\n4321\n` })).state, 'stopped')
  assert.equal(probe(commandResult({ status: 1, stdout: '' })).state, 'stopped')
  assert.equal(probe(commandResult({ stdout: '951\nnot-a-pid\n' })).state, 'running')
  for (const failure of [
    commandResult({ timedOut: true }),
    commandResult({ status: null, errorCode: 'ENOENT' }),
    commandResult({ status: 2 }),
  ]) {
    assert.equal(probe(failure).state, 'unknown', JSON.stringify(failure))
  }
  // Regex metacharacters in the path reach pgrep as a literal pattern.
  const dotted = '/opt/DeepSeek.Harness/bin/deepseek-harness'
  assert.deepEqual(probe(commandResult({ stdout: '951\n' }), { launchExec: dotted }).calls[0].args, [
    '-f',
    '/opt/DeepSeek\\.Harness/bin/deepseek-harness',
  ])
  // An AppImage start gets a fresh mount directory, so the inherited APPDIR
  // never matches: no probe is built, with or without it.
  const appImage = '/home/user/Apps/EasyDSH-0.11.13.AppImage'
  const appDir = probe(commandResult({ stdout: '951\n' }), {
    env: { APPIMAGE: appImage, APPDIR: '/tmp/.mount_EasyDSabcd' },
    launchExec: appImage,
  })
  assert.equal(appDir.state, 'unknown')
  assert.deepEqual(appDir.calls, [])
  // Without APPDIR an AppImage start cannot be verified either.
  const unverifiable = probe(commandResult({ stdout: '951\n' }), { env: { APPIMAGE: appImage }, launchExec: appImage })
  assert.equal(unverifiable.state, 'unknown')
  assert.deepEqual(unverifiable.calls, [])
})

test('waitForAppLaunch caps the verification window by wall clock and reports unreadable probes', () => {
  let clock = 0
  const probes = []
  const state = waitForAppLaunch('win32', {
    env: { SystemRoot: WIN_ROOT },
    exists: () => true,
    launchExec: WIN_APP,
    excludePids: new Set(),
    sleep: () => {},
    now: () => {
      clock += 2_000
      return clock
    },
    exec: (file, args) => {
      probes.push({ file, args })
      return commandResult({ timedOut: true })
    },
  })
  assert.equal(state, 'unknown')
  assert.deepEqual(probes[0], { file: WIN_TASKLIST, args: ['/FI', `IMAGENAME eq ${WIN_IMAGE}`, '/FO', 'CSV', '/NH'] })
  // 20 s budget at 2 s clock steps: a handful of probes, not the full 80 ticks.
  assert.ok(probes.length <= 12, `verification stopped on the wall clock (${probes.length} probes)`)

  // A running app ends the wait on the very first probe.
  let ticks = 0
  const confirmed = waitForAppLaunch('linux', {
    env: {},
    launchExec: LINUX_APP,
    excludePids: new Set(),
    sleep: () => {},
    now: () => 1000,
    exec: () => {
      ticks += 1
      return commandResult({ stdout: '951\n' })
    },
  })
  assert.equal(confirmed, 'running')
  assert.equal(ticks, 1)
})

test('relaunch failures report open-failed without throwing', () => {
  for (const spawnImpl of [
    () => { throw new Error('spawn EACCES') },
    () => ({ unref() {} }),
  ]) {
    const { exec } = platformExec({ kill: () => commandResult({ status: 1 }) })
    const result = run({
      platform: 'linux',
      env: { EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_PID: '906', EASYDSH_RESTART_APP: LINUX_APP },
      execPath: LINUX_NODE,
      exec,
      spawn: spawnImpl,
    })
    assert.equal(result.code, 1)
    assert.deepEqual(result.stdout, [])
    assert.match(result.stderr.join('\n'), /无法自动重新打开 DSH/)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'])
    assert.equal(result.statuses.at(-1).code, 'open-failed')
  }
})

test('relaunch fails closed when no desktop app executable can be determined', () => {
  for (const env of [
    { EASYDSH_RESTART_PID: '907' },
    { EASYDSH_RESTART_PID: '907', EASYDSH_RESTART_APP: '/opt/dsh/runtime/bin/node' },
    { EASYDSH_RESTART_PID: '907', DSH_DESKTOP_NODE_EXECUTABLE: '/opt/dsh/runtime/bin/node' },
    { EASYDSH_RESTART_PID: '907', APPIMAGE: '/opt/electron/electron' },
  ]) {
    const { exec } = platformExec({ kill: () => commandResult({ status: 1 }) })
    const result = run({
      platform: 'linux',
      env,
      execPath: LINUX_NODE,
      exec,
    })
    assert.equal(result.code, 1, JSON.stringify(env))
    assert.deepEqual(result.stdout, [], JSON.stringify(env))
    assert.match(result.stderr.join('\n'), /无法确定 DSH 桌面应用可执行文件，请手动启动 DSH/, JSON.stringify(env))
    assert.equal(result.spawns.length, 0, JSON.stringify(env))
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'], JSON.stringify(env))
    assert.equal(result.statuses.at(-1).code, 'open-failed', JSON.stringify(env))
  }
})

test('a running DSH is never quit when the desktop executable cannot be determined', () => {
  for (const [platform, execPath] of [['linux', LINUX_NODE], ['win32', 'C:/Program Files/DSH/resources/runtime/bin/node.exe']]) {
    const calls = []
    const exec = (file, args) => {
      calls.push({ file, args })
      return commandResult({ status: 0 })
    }
    const result = run({
      platform,
      env: { EASYDSH_RESTART_PID: '911' },
      execPath,
      exec,
    })
    assert.equal(result.code, 1, platform)
    assert.deepEqual(result.stdout, [], platform)
    assert.match(result.stderr.join('\n'), /无法确定 DSH 桌面应用可执行文件，请手动启动 DSH/, platform)
    assert.deepEqual(calls, [], `${platform} must not probe, quit or kill anything`)
    assert.equal(result.spawns.length, 0, platform)
    assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'failed'], platform)
    assert.equal(result.statuses.at(-1).code, 'open-failed', platform)
  }
})

test('a busy marker written by a previous boot is never trusted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-busy-boot-'))
  try {
    const at = 5000
    await writeFile(join(dir, RESTART_BUSY_FILENAME), JSON.stringify({ bootId: 'boot-old', state: 'idle', at }))
    assert.equal(readRestartBusyMarker(dir, undefined, 'boot-new'), null)
    assert.deepEqual(readRestartBusyMarker(dir, undefined, 'boot-old'), { state: 'idle', at })

    // Drive runRestart without overriding the busy reader: the default reader
    // plus the boot id passed by `busyAgain` is what this test pins down.
    const calls = []
    const exec = (file, args) => {
      calls.push({ file, args })
      if (Array.isArray(args) && args[0] === '-0') return commandResult({ status: 0 })
      return commandResult()
    }
    const stderr = []
    const code = runRestart([], {
      platform: 'linux',
      env: { EASYDSH_RESTART_PID: '912', EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_BOOT_ID: 'boot-new' },
      exec,
      execPath: LINUX_NODE,
      cwd: dir,
      now: () => at,
      sleep: () => {},
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      writeStatus: () => {},
      writeSummary: () => {},
      spawn: () => ({ pid: 1, unref() {} }),
    })
    assert.equal(code, 1)
    assert.match(stderr.join('\n'), /复查发现 DSH 又有任务在运行/)
    assert.equal(calls.some((call) => call.args?.[0] === '-TERM' || call.args?.[0] === '-KILL'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a spawn that emits error asynchronously never crashes and reports open-failed', () => {
  let errorHandler = null
  const child = {
    pid: 4242,
    unrefed: false,
    unref() { this.unrefed = true },
    on(event, handler) {
      if (event === 'error') errorHandler = handler
      return this
    },
  }
  const { exec } = platformExec({
    kill: () => commandResult({ status: 1 }),
    pgrep: () => commandResult({ stdout: '951\n' }),
  })
  const result = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_PID: '908', EASYDSH_RESTART_APP: LINUX_APP },
    execPath: LINUX_NODE,
    exec,
    spawn: () => child,
  })
  assert.equal(result.code, 0)
  assert.equal(result.spawns.length, 1)
  assert.equal(child.unrefed, true)
  assert.equal(typeof errorHandler, 'function', 'an error listener is attached right after spawn')
  // The failure arrives after the sync return: the listener must swallow it and
  // turn the reported phase into open-failed instead of crashing the helper.
  errorHandler(new Error('spawn DeepSeek Harness ENOENT'))
  assert.equal(result.statuses.at(-1).phase, 'failed')
  assert.equal(result.statuses.at(-1).code, 'open-failed')
  assert.match(result.stderr.at(-1), /无法自动重新打开 DSH/)
})

test('the helper updates packages before a Windows restart and a failed update never restarts', () => {
  const updateSuccess = platformExec({
    update: () => commandResult(),
    // The old PID is gone; the image-name listing after the relaunch shows the
    // freshly started app.
    tasklist: (args) => (args[1] === 'PID eq 556' ? tasklistEmpty() : tasklistRunning(5150)),
  })
  const restarted = run({
    platform: 'win32',
    mode: 'update-and-restart',
    env: {
      DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
      EASYDSH_RESTART_PACKAGES: 'easydsh',
      EASYDSH_RESTART_PID: '556',
      EASYDSH_RESTART_BOOT_ID: 'boot-update-win',
    },
    execPath: '/usr/bin/node',
    exists: appExists,
    readVersion: () => '0.11.13',
    cwd: '/tmp/easydsh-profile-fixture',
    exec: updateSuccess.exec,
  })
  assert.equal(restarted.code, 0)
  assert.deepEqual(updateSuccess.calls[0], {
    file: APP_NODE,
    args: [APP_PNPM, 'update', 'easydsh'],
    timeoutMs: UPDATE_TIMEOUT_MS,
  })
  assert.deepEqual(updateSuccess.calls[1], {
    file: 'tasklist',
    args: ['/FI', 'PID eq 556', '/NH'],
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
  })
  assert.deepEqual(updateSuccess.calls[2], {
    file: 'tasklist',
    args: ['/FI', `IMAGENAME eq ${basename(APP_NODE)}`, '/FO', 'CSV', '/NH'],
    timeoutMs: PLATFORM_COMMAND_TIMEOUT_MS,
  }, 'the relaunch is verified before done is reported')
  assert.equal(restarted.spawns.length, 1)
  assert.deepEqual(restarted.statuses.map((status) => status.phase), ['updating', 'restarting', 'done'])

  const updateFails = platformExec({
    update: () => commandResult({ status: 1, stderr: 'ERR_PNPM_NO_MATCHING_VERSION' }),
  })
  const failed = run({
    platform: 'win32',
    mode: 'update-and-restart',
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_PACKAGES: 'easydsh', EASYDSH_RESTART_PID: '556' },
    execPath: '/usr/bin/node',
    exists: appExists,
    readVersion: () => '0.11.12',
    cwd: '/tmp/easydsh-profile-fixture',
    exec: updateFails.exec,
  })
  assert.equal(failed.code, 1)
  assert.deepEqual(failed.statuses.map((status) => status.phase), ['updating', 'failed'])
  assert.equal(failed.statuses.at(-1).code, 'update-failed')
  assert.equal(updateFails.calls.length, 1)
  assert.equal(failed.spawns.length, 0)
})

test('parseRestartPid accepts only positive decimal PIDs', () => {
  assert.equal(parseRestartPid('4321'), 4321)
  assert.equal(parseRestartPid(' 4321 '), 4321)
  for (const value of ['', '   ', '0', '-1', '-4321', '1.5', '12abc', 'abc', '+4321', '0x10', '1e3', undefined, null, 4321, '99999999999999999999']) {
    assert.equal(parseRestartPid(value), null, JSON.stringify(value))
  }
})

test('buildLaunchEnv strips node mode, helper controls and secrets without mutating input', () => {
  const ambient = {
    PATH: '/usr/bin',
    APPIMAGE: '/home/user/EasyDSH.AppImage',
    DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
    ELECTRON_RUN_AS_NODE: '1',
    EASYDSH_RESTART_MODE: 'restart',
    EASYDSH_RESTART_PACKAGES: 'easydsh',
    EASYDSH_RESTART_BOOT_ID: 'boot-1',
    EASYDSH_RESTART_PID: '4321',
    EASYDSH_RESTART_APP: APP_NODE,
    TUNNEL_TOKEN: 'secret',
    CLOUDFLARE_API_TOKEN: 'secret2',
    cloudflare_account: 'secret3',
  }
  assert.deepEqual(buildLaunchEnv(ambient), {
    PATH: '/usr/bin',
    APPIMAGE: '/home/user/EasyDSH.AppImage',
    DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
  })
  assert.equal(ambient.ELECTRON_RUN_AS_NODE, '1', 'input env is not mutated')
  assert.equal(ambient.EASYDSH_RESTART_PID, '4321', 'input env is not mutated')
  assert.equal(ambient.EASYDSH_RESTART_APP, APP_NODE, 'input env is not mutated')
  assert.deepEqual(buildLaunchEnv(undefined), {})
})

test('resolveAppExecutable prefers $APPIMAGE on Linux and the app binary elsewhere', () => {
  assert.equal(resolveAppExecutable({
    platform: 'linux',
    env: { APPIMAGE: ' /home/user/EasyDSH.AppImage ' },
    execPath: '/usr/bin/node',
  }), '/home/user/EasyDSH.AppImage')
  assert.equal(resolveAppExecutable({
    platform: 'linux',
    env: { APPIMAGE: '   ', DSH_DESKTOP_NODE_EXECUTABLE: ' /opt/app/DeepSeek Harness ' },
    execPath: '/usr/bin/node',
  }), '/opt/app/DeepSeek Harness')
  assert.equal(resolveAppExecutable({
    platform: 'linux',
    env: { EASYDSH_RESTART_APP: ' /opt/app/Injected App ', DSH_DESKTOP_NODE_EXECUTABLE: '/opt/app/DeepSeek Harness' },
    execPath: '/usr/bin/node',
  }), '/opt/app/Injected App')
  assert.equal(resolveAppExecutable({ platform: 'linux', env: {}, execPath: '/usr/bin/node' }), null)
  assert.equal(resolveAppExecutable({
    platform: 'win32',
    env: { APPIMAGE: 'C:/ignored.exe', DSH_DESKTOP_NODE_EXECUTABLE: 'C:/Apps/DeepSeek Harness.exe' },
    execPath: 'C:/runtime/node.exe',
  }), 'C:/Apps/DeepSeek Harness.exe')
  assert.equal(resolveAppExecutable({ platform: 'win32', env: {}, execPath: 'C:/Apps/DeepSeek Harness.exe' }), 'C:/Apps/DeepSeek Harness.exe')
  assert.equal(resolveAppExecutable({ platform: 'darwin', env: {}, execPath: APP_NODE }), APP_NODE)
  // A Node/Electron runtime is never the desktop app: no candidate qualifies.
  assert.equal(resolveAppExecutable({ platform: 'win32', env: {}, execPath: 'C:/runtime/node.exe' }), null)
  assert.equal(resolveAppExecutable({ platform: 'darwin', env: {}, execPath: '/Applications/DSH.app/Contents/MacOS/Electron' }), null)
  assert.equal(resolveAppExecutable({ platform: 'linux', env: { EASYDSH_RESTART_APP: '/usr/bin/electron' }, execPath: '/usr/bin/node' }), null)
})

test('looksLikeDesktopApp rejects Node and Electron runtimes and empty paths', () => {
  for (const file of ['node', 'node.exe', 'NODE.EXE', '/usr/bin/node', 'C:\\runtime\\node.exe', '/opt/electron/electron', 'electron.exe', 'nodejs', '']) {
    assert.equal(looksLikeDesktopApp(file), false, JSON.stringify(file))
  }
  for (const file of [APP_NODE, WIN_APP, LINUX_APP, '/usr/bin/deepseek-harness', 'C:\\Apps\\node-app.exe']) {
    assert.equal(looksLikeDesktopApp(file), true, JSON.stringify(file))
  }
  for (const value of [undefined, null, 42, ['/opt/app']]) {
    assert.equal(looksLikeDesktopApp(value), false, JSON.stringify(value))
  }
})

test('parseRestartPackages trims, drops blanks and deduplicates comma-separated names', () => {
  assert.deepEqual(parseRestartPackages('easydsh'), ['easydsh'])
  assert.deepEqual(parseRestartPackages(' a , b , easydsh '), ['a', 'b', 'easydsh'])
  assert.deepEqual(parseRestartPackages(' a , , a , b '), ['a', 'b'])
  for (const value of ['', '   ', ' , , ', ',', undefined, null, 42, ['easydsh']]) {
    assert.deepEqual(parseRestartPackages(value), [], JSON.stringify(value))
  }
  assert.equal(isPackageName('easydsh'), true)
  assert.equal(isPackageName('@scope/easy.dsh'), true)
  assert.equal(isPackageName('--global'), false)
  assert.equal(isPackageName('a b'), false)
  assert.equal(isPackageName(''), false)
  assert.equal(isPackageName('x'.repeat(215)), false)
})

test('easydsh-restart reads mode and packages from env but never writes status without a boot id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-restart-cli-'))
  try {
    // An invalid package name fails fast after the settle, before any OS command.
    const spawned = spawnSync(process.execPath, [cli], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        EASYDSH_RESTART_MODE: 'update-and-restart',
        EASYDSH_RESTART_PACKAGES: '--global',
      },
    })
    assert.equal(spawned.status, 1)
    assert.match(spawned.stderr, /不是有效的插件名/)
    assert.deepEqual(await readdir(dir), [], 'a terminal run drops no status or log file')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveBundledPnpm walks up from the runtime node or Electron binary', () => {
  assert.equal(resolveBundledPnpm({ env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE }, execPath: '/usr/bin/node', exists: appExists }), APP_PNPM)
  // Electron binary at Contents/MacOS: the Resources/runtime variant is found one level up.
  assert.equal(resolveBundledPnpm({ env: {}, execPath: APP_NODE, exists: appExists }), APP_PNPM)
  // A runtime node binary at Contents/Resources/runtime/bin: the runtime/primary-runtime variant is found.
  const runtimeNode = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin/node'
  assert.equal(resolveBundledPnpm({ env: {}, execPath: runtimeNode, exists: appExists }), APP_PNPM)
  // npm_execpath is only a fallback and must be a pnpm JS entry that exists.
  assert.equal(resolveBundledPnpm({ env: { npm_execpath: '/custom/bin/pnpm.cjs' }, execPath: '/usr/bin/node', exists: appExists }), null)
  assert.equal(resolveBundledPnpm({
    env: { npm_execpath: '/custom/bin/pnpm.cjs' },
    execPath: '/usr/bin/node',
    exists: (candidate) => candidate === '/custom/bin/pnpm.cjs',
  }), '/custom/bin/pnpm.cjs')
  assert.equal(resolveBundledPnpm({
    env: { npm_execpath: '/custom/bin/npm-cli.js' },
    execPath: '/usr/bin/node',
    exists: (candidate) => candidate === '/custom/bin/npm-cli.js',
  }), null)
  assert.equal(resolveBundledPnpm({ env: {}, execPath: '/usr/bin/node', exists: () => false }), null)
})

test('sanitizeHelperEnv strips Cloudflare and Tunnel secrets and runs Electron as Node', () => {
  const sanitized = sanitizeHelperEnv({
    PATH: '/usr/bin',
    TUNNEL_TOKEN: 'secret-tunnel',
    cloudflare_api_token: 'secret-api',
    CLOUDFLARE_ACCOUNT_ID: 'account',
    DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
  })
  assert.deepEqual(sanitized, {
    PATH: '/usr/bin',
    DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
    ELECTRON_RUN_AS_NODE: '1',
  })
  assert.deepEqual(sanitizeHelperEnv(undefined), { ELECTRON_RUN_AS_NODE: '1' })
})

test('buildRestartStatus only keeps whitelisted fields and fixed codes', () => {
  assert.deepEqual(buildRestartStatus({ bootId: 'boot-9', phase: 'updating', startedAt: 10 }), {
    bootId: 'boot-9',
    phase: 'updating',
    startedAt: 10,
  })
  assert.deepEqual(buildRestartStatus({
    bootId: 'boot-9',
    phase: 'failed',
    code: 'quit-timeout',
    startedAt: 10,
    finishedAt: 20,
    extra: '/Users/alice/secret',
  }), {
    bootId: 'boot-9',
    phase: 'failed',
    code: 'quit-timeout',
    startedAt: 10,
    finishedAt: 20,
  })
  const unknownCode = buildRestartStatus({ bootId: 'boot-9', phase: 'failed', code: 'rm -rf /Users/alice' })
  assert.equal(Object.hasOwn(unknownCode, 'code'), false)
  assert.equal(buildRestartStatus({ bootId: 42, phase: 'nonsense' }).phase, 'failed')
  assert.equal(buildRestartStatus({ bootId: 42, phase: 'done' }).bootId, '')
  // busy-again is a fixed helper failure code the status file may carry.
  assert.equal(buildRestartStatus({ bootId: 'boot-9', phase: 'failed', code: 'busy-again' }).code, 'busy-again')
})

test('writeRestartStatus writes an atomic 0o600 status file with no paths or output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-status-'))
  try {
    const target = join(dir, RESTART_STATUS_FILENAME)
    // A pre-existing world-readable file must be tightened on rewrite.
    await writeRestartStatus(dir, buildRestartStatus({ bootId: 'boot-1', phase: 'restarting', startedAt: 1 }))
    await chmodAsync(target, 0o644)
    const ok = writeRestartStatus(dir, buildRestartStatus({
      bootId: 'boot-1',
      phase: 'failed',
      code: 'update-failed',
      startedAt: 100,
      finishedAt: 200,
    }))
    assert.equal(ok, true)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
    const parsed = JSON.parse(await readFile(target, 'utf8'))
    assert.deepEqual(parsed, { bootId: 'boot-1', phase: 'failed', code: 'update-failed', startedAt: 100, finishedAt: 200 })
    const text = await readFile(target, 'utf8')
    assert.equal(text.includes(dir), false, 'status file must not contain absolute paths')
    assert.deepEqual((await readdir(dir)).filter((name) => name !== RESTART_STATUS_FILENAME), [], 'no temp file is left behind')
    assert.equal(RESTART_LOG_FILENAME, 'easydsh-restart.log')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildRestartSummary keeps only the boot-independent whitelist', () => {
  assert.equal(RESTART_LAST_FILENAME, 'easydsh-restart-last.json')
  assert.deepEqual(buildRestartSummary({ phase: 'failed', code: 'open-failed', startedAt: 10, finishedAt: 20 }), {
    phase: 'failed',
    code: 'open-failed',
    startedAt: 10,
    finishedAt: 20,
  })
  // A summary never carries a boot id, a path or helper output.
  assert.deepEqual(buildRestartSummary({
    phase: 'done',
    bootId: 'boot-9',
    startedAt: 10,
    finishedAt: 20,
    log: '/Users/alice/easydsh-restart.log',
    output: 'ERR_PNPM_NO_MATCHING_VERSION',
  }), { phase: 'done', startedAt: 10, finishedAt: 20 })
  // An in-flight report has no finish time yet; a non-finite one is dropped.
  assert.deepEqual(buildRestartSummary({ phase: 'restarting', startedAt: 10, finishedAt: Number.NaN }), {
    phase: 'restarting',
    startedAt: 10,
  })
  // Unknown phases and codes fall back to the fixed enums, never to free text.
  assert.deepEqual(buildRestartSummary({ phase: 'nonsense', code: 'rm -rf /Users/alice', startedAt: '10' }), { phase: 'failed' })
  assert.equal(buildRestartSummary({ phase: 'failed', code: 'busy-again' }).code, 'busy-again')
})

test('writeRestartSummary writes an atomic 0o600 summary file with no paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-last-restart-'))
  try {
    const target = join(dir, RESTART_LAST_FILENAME)
    assert.equal(writeRestartSummary(dir, buildRestartSummary({ phase: 'restarting', startedAt: 1 })), true)
    await chmodAsync(target, 0o644)
    assert.equal(writeRestartSummary(dir, buildRestartSummary({
      phase: 'failed',
      code: 'quit-timeout',
      startedAt: 100,
      finishedAt: 200,
    })), true)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
    const text = await readFile(target, 'utf8')
    assert.deepEqual(JSON.parse(text), { phase: 'failed', code: 'quit-timeout', startedAt: 100, finishedAt: 200 })
    assert.equal(text.includes(dir), false, 'the summary must not contain absolute paths')
    assert.deepEqual((await readdir(dir)).filter((name) => name !== RESTART_LAST_FILENAME), [], 'no temp file is left behind')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('every reported phase also writes the boot-independent last-restart summary', () => {
  let probes = 0
  const { exec } = recorder({
    probe: () => {
      probes += 1
      // 1: DSH runs, 2: it exited, 3: the relaunch is confirmed running.
      return osascriptResult({ stdout: probes === 2 ? 'false\n' : 'true\n' })
    },
  })
  const result = run({
    platform: 'darwin',
    env: { DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE, EASYDSH_RESTART_BOOT_ID: 'boot-9' },
    execPath: '/usr/bin/node',
    exists: appExists,
    now: () => 1000,
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.statuses, [
    { bootId: 'boot-9', phase: 'restarting', startedAt: 1000 },
    { bootId: 'boot-9', phase: 'done', startedAt: 1000, finishedAt: 1000 },
  ])
  // Same whitelist side by side, without the boot id and never a path.
  assert.deepEqual(result.summaries, [
    { phase: 'restarting', startedAt: 1000 },
    { phase: 'done', startedAt: 1000, finishedAt: 1000 },
  ])
  for (const summary of result.summaries) {
    assert.equal(Object.hasOwn(summary, 'bootId'), false)
    assert.equal(JSON.stringify(summary).includes('/'), false)
  }
})

test('buildRestartBusyMarker keeps only bootId, state and at with fixed states', () => {
  assert.deepEqual(buildRestartBusyMarker({ bootId: 'boot-1', state: 'idle', at: 1000 }), {
    bootId: 'boot-1',
    state: 'idle',
    at: 1000,
  })
  assert.deepEqual(buildRestartBusyMarker({
    bootId: 'boot-1',
    state: 'busy',
    at: 1000,
    pid: 4321,
    log: '/Users/alice/secret.log',
  }), { bootId: 'boot-1', state: 'busy', at: 1000 })
  assert.deepEqual(buildRestartBusyMarker({ state: 'bogus', at: 'soon' }), { bootId: '', state: 'unknown', at: 0 })
  assert.deepEqual(buildRestartBusyMarker(), { bootId: '', state: 'unknown', at: 0 })
  assert.deepEqual(buildRestartBusyMarker({ bootId: 42, state: 'idle', at: Number.NaN }), { bootId: '', state: 'idle', at: 0 })
})

test('readRestartBusyMarker trusts only state and at and fails closed on damage', () => {
  const markerFile = join('/profile', RESTART_BUSY_FILENAME)
  const read = (text) => readRestartBusyMarker('/profile', (file) => {
    assert.equal(file, markerFile)
    return text
  })
  assert.deepEqual(read(JSON.stringify({ bootId: 'boot-1', state: 'idle', at: 5000, extra: '/secret' })), { state: 'idle', at: 5000 })
  assert.deepEqual(read(JSON.stringify({ state: 'busy', at: 5000 })), { state: 'busy', at: 5000 })
  assert.deepEqual(read(JSON.stringify({ state: 'unknown', at: 5000 })), { state: 'unknown', at: 5000 })
  // An unrecognised state can never read as idle; a bad timestamp cannot look fresh.
  assert.deepEqual(read(JSON.stringify({ state: 'IDLE', at: 5000 })), { state: 'unknown', at: 5000 })
  assert.deepEqual(read(JSON.stringify({ state: 'idle', at: '5000' })), { state: 'idle', at: 0 })
  assert.deepEqual(read('{}'), { state: 'unknown', at: 0 })
  // Malformed JSON, a non-object and an unreadable file are all null.
  for (const text of ['{', '[]', 'null', '"idle"']) assert.equal(read(text), null, text)
  assert.equal(readRestartBusyMarker('/profile', () => { throw new Error('ENOENT') }), null)
  assert.equal(readRestartBusyMarker('', () => '{}'), null)
  assert.equal(readRestartBusyMarker(undefined, () => '{}'), null)
})

test('writeRestartBusyMarker writes an atomic 0o600 marker with no paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-busy-'))
  try {
    const target = join(dir, RESTART_BUSY_FILENAME)
    assert.equal(RESTART_BUSY_FILENAME, 'easydsh-restart-busy.json')
    await writeRestartBusyMarker(dir, buildRestartBusyMarker({ bootId: 'boot-1', state: 'busy', at: 1 }))
    await chmodAsync(target, 0o644)
    const ok = writeRestartBusyMarker(dir, buildRestartBusyMarker({ bootId: 'boot-1', state: 'idle', at: 2000 }))
    assert.equal(ok, true)
    assert.equal((await stat(target)).mode & 0o777, 0o600)
    const text = await readFile(target, 'utf8')
    assert.deepEqual(JSON.parse(text), { bootId: 'boot-1', state: 'idle', at: 2000 })
    assert.equal(text.includes(dir), false, 'busy marker must not contain absolute paths')
    assert.deepEqual((await readdir(dir)).filter((name) => name !== RESTART_BUSY_FILENAME), [], 'no temp file is left behind')
    assert.deepEqual(readRestartBusyMarker(dir), { state: 'idle', at: 2000 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the helper re-checks the Host busy marker before quitting and aborts with busy-again', () => {
  const busyMarkers = [
    { label: 'busy', marker: () => ({ state: 'busy', at: 1000 }) },
    { label: 'unknown state', marker: () => ({ state: 'unknown', at: 1000 }) },
    { label: 'stale marker', marker: () => ({ state: 'idle', at: 1000 - RESTART_BUSY_STALE_MS - 1 }) },
    { label: 'unreadable marker', marker: () => null },
  ]
  for (const { label, marker } of busyMarkers) {
    // macOS: the re-check runs before the quit AppleEvent, so no dialog appears.
    let probes = 0
    const mac = recorder({
      probe: () => {
        probes += 1
        return osascriptResult({ stdout: 'true\n' })
      },
    })
    const macResult = run({
      platform: 'darwin',
      env: { EASYDSH_RESTART_BOOT_ID: 'boot-mac' },
      now: () => 1000,
      readBusyMarker: marker,
      exec: mac.exec,
    })
    assert.equal(macResult.code, 1, label)
    assert.deepEqual(macResult.stdout, [], label)
    assert.match(macResult.stderr.join('\n'), /复查发现 DSH 又有任务在运行，已保持当前状态/, label)
    assert.equal(probes, 1, label)
    assert.equal(mac.calls.some((call) => call.file === OPEN), false, label)
    assert.equal(mac.calls.some((call) => call.args[1] === QUIT_SCRIPT), false, label)
    assert.deepEqual(macResult.statuses.map((status) => status.phase), ['restarting', 'failed'], label)
    assert.equal(macResult.statuses.at(-1).code, 'busy-again', label)

    // Windows and Linux: no quit request, no forced end and no relaunch.
    const win = platformExec({
      tasklist: (args) => (args[1] === 'PID eq 77' ? tasklistRunning(77) : tasklistEmpty()),
    })
    const winResult = run({
      platform: 'win32',
      env: { EASYDSH_RESTART_PID: '77', EASYDSH_RESTART_BOOT_ID: 'boot-win' },
      execPath: WIN_APP,
      now: () => 1000,
      readBusyMarker: marker,
      exec: win.exec,
    })
    assert.equal(winResult.code, 1, label)
    assert.deepEqual(winResult.stdout, [], label)
    assert.match(winResult.stderr.join('\n'), /复查发现 DSH 又有任务在运行/, label)
    assert.equal(win.calls.some((call) => /^taskkill/u.test(basename(call.file))), false, label)
    assert.equal(winResult.spawns.length, 0, label)
    assert.equal(winResult.statuses.at(-1).code, 'busy-again', label)

    const linux = platformExec({ kill: (args) => commandResult({ status: args[0] === '-0' ? 0 : 0 }) })
    const linuxResult = run({
      platform: 'linux',
      env: { EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_PID: '78', EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_BOOT_ID: 'boot-linux' },
      execPath: LINUX_NODE,
      now: () => 1000,
      readBusyMarker: marker,
      exec: linux.exec,
    })
    assert.equal(linuxResult.code, 1, label)
    assert.deepEqual(linuxResult.stdout, [], label)
    assert.match(linuxResult.stderr.join('\n'), /复查发现 DSH 又有任务在运行/, label)
    assert.equal(linux.calls.some((call) => call.args[0] === '-TERM' || call.args[0] === '-KILL'), false, label)
    assert.equal(linuxResult.spawns.length, 0, label)
    assert.equal(linuxResult.statuses.at(-1).code, 'busy-again', label)
  }
})

test('the helper re-checks the busy marker again before force-ending DSH', () => {
  let reads = 0
  const busyOnSecondRead = () => {
    reads += 1
    return reads === 1 ? { state: 'idle', at: 1000 } : { state: 'busy', at: 1000 }
  }
  // Linux: graceful TERM is sent, then the re-check stops the -KILL.
  const linux = platformExec({ kill: (args) => commandResult({ status: args[0] === '-0' ? 0 : 0 }) })
  const linuxResult = run({
    platform: 'linux',
    env: { EASYDSH_RESTART_PID: '910', EASYDSH_RESTART_APP: LINUX_APP, EASYDSH_RESTART_BOOT_ID: 'boot-linux' },
    execPath: LINUX_NODE,
    now: () => 1000,
    readBusyMarker: busyOnSecondRead,
    exec: linux.exec,
  })
  assert.equal(linuxResult.code, 1)
  assert.equal(reads, 2)
  assert.deepEqual(linuxResult.stdout, [])
  assert.match(linuxResult.stderr.join('\n'), /复查发现 DSH 又有任务在运行/)
  assert.equal(linux.calls.filter((call) => call.args[0] === '-TERM').length, 1)
  assert.equal(linux.calls.some((call) => call.args[0] === '-KILL'), false)
  assert.equal(linuxResult.spawns.length, 0)
  assert.equal(linuxResult.statuses.at(-1).code, 'busy-again')

  // Windows: taskkill without /F is sent, then the re-check stops the /F kill.
  reads = 0
  const win = platformExec({ tasklist: () => tasklistRunning(911) })
  const winResult = run({
    platform: 'win32',
    env: { EASYDSH_RESTART_PID: '911', EASYDSH_RESTART_BOOT_ID: 'boot-win' },
    execPath: WIN_APP,
    now: () => 1000,
    readBusyMarker: busyOnSecondRead,
    exec: win.exec,
  })
  assert.equal(winResult.code, 1)
  assert.equal(reads, 2)
  assert.deepEqual(winResult.stdout, [])
  assert.equal(win.calls.filter((call) => /^taskkill/u.test(basename(call.file))).length, 1)
  assert.equal(win.calls.some((call) => call.args.includes('/F')), false)
  assert.equal(winResult.spawns.length, 0)
  assert.equal(winResult.statuses.at(-1).code, 'busy-again')
})

test('an update-and-restart aborts with busy-again when tasks start during the update', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      return osascriptResult({ stdout: 'true\n' })
    },
    update: () => osascriptResult(),
  })
  const result = run({
    mode: 'update-and-restart',
    env: {
      DSH_DESKTOP_NODE_EXECUTABLE: APP_NODE,
      EASYDSH_RESTART_PACKAGES: 'easydsh',
      EASYDSH_RESTART_BOOT_ID: 'boot-update',
    },
    execPath: '/usr/bin/node',
    exists: appExists,
    readVersion: () => '0.11.13',
    cwd: '/tmp/easydsh-profile-fixture',
    now: () => 1000,
    readBusyMarker: () => ({ state: 'busy', at: 1000 }),
    exec,
  })
  assert.equal(result.code, 1)
  assert.equal(result.stdout.some((line) => /正在重新打开|已重新启动|已打开/.test(line)), false)
  assert.match(result.stderr.join('\n'), /复查发现 DSH 又有任务在运行，已保持当前状态/)
  assert.equal(calls[0].args[1], 'update', 'the update itself still runs')
  assert.equal(probes, 1)
  assert.equal(calls.some((call) => call.args[1] === QUIT_SCRIPT || call.file === OPEN), false)
  assert.deepEqual(result.statuses.map((status) => status.phase), ['updating', 'restarting', 'failed'])
  assert.equal(result.statuses.at(-1).code, 'busy-again')
})

test('a terminal CLI run has no busy marker and keeps its existing behaviour', () => {
  let probes = 0
  const { exec, calls } = recorder({
    probe: () => {
      probes += 1
      // 1: DSH runs, 2: it exited, 3: the relaunch is confirmed running.
      return osascriptResult({ stdout: probes === 2 ? 'false\n' : 'true\n' })
    },
  })
  const result = run({
    platform: 'darwin',
    env: {},
    readBusyMarker: () => {
      throw new Error('a terminal run must not read the busy marker')
    },
    exec,
  })
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, ['EasyDSH: 已退出 DSH，正在重新打开…', 'EasyDSH: DSH 已重新启动'])
  assert.equal(calls.some((call) => call.args[1] === QUIT_SCRIPT), true)
  assert.equal(calls.some((call) => call.file === OPEN), true)
  assert.deepEqual(calls.at(-1), { file: OSASCRIPT, args: ['-e', ACTIVATE_SCRIPT], timeoutMs: ACTIVATE_TIMEOUT_MS })
  assert.deepEqual(result.statuses.map((status) => status.phase), ['restarting', 'done'])
})

test('the helper reads the real busy marker file from the profile directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'easydsh-busy-helper-'))
  try {
    const stderr = []
    const statuses = []
    const spawns = []
    const signals = []
    let running = false
    const runHelper = () => runRestart([], {
      platform: 'linux',
      env: {
        EASYDSH_RESTART_PID: '920',
        EASYDSH_RESTART_APP: LINUX_APP,
        EASYDSH_RESTART_BOOT_ID: 'boot-1',
      },
      execPath: LINUX_NODE,
      cwd: dir,
      exec: (file, args) => {
        if (args[0] === '-0') return commandResult({ status: running ? 0 : 1 })
        if (file === 'pgrep') return commandResult({ stdout: '951\n' })
        signals.push(args[0])
        return commandResult()
      },
      sleep: () => {},
      spawn: (file) => {
        spawns.push(file)
        return { pid: 4242, unref() {} }
      },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      writeStatus: (payload) => statuses.push(payload),
      writeSummary: () => {},
      now: () => 20_000,
    })
    // DSH is not running and the marker is a fresh idle one: DSH is opened.
    assert.equal(writeRestartBusyMarker(dir, buildRestartBusyMarker({ bootId: 'boot-1', state: 'idle', at: 10_000 })), true)
    assert.equal(runHelper(), 0)
    assert.deepEqual(spawns, [LINUX_APP])
    assert.deepEqual(statuses.map((status) => status.phase), ['restarting', 'done'])

    // DSH runs again and the Host rewrote the marker as busy: nothing is sent
    // and nothing is relaunched.
    running = true
    assert.equal(writeRestartBusyMarker(dir, buildRestartBusyMarker({ bootId: 'boot-1', state: 'busy', at: 20_000 })), true)
    assert.equal(runHelper(), 1)
    assert.deepEqual(signals, [], 'no TERM or KILL is sent after a busy re-check')
    assert.deepEqual(spawns, [LINUX_APP], 'nothing is relaunched after a busy re-check')
    assert.deepEqual(statuses.map((status) => status.phase), ['restarting', 'done', 'restarting', 'failed'])
    assert.equal(statuses.at(-1).code, 'busy-again')
    assert.match(stderr.join('\n'), /复查发现 DSH 又有任务在运行/)

    // A stale marker fails closed even though its state says idle.
    assert.equal(writeRestartBusyMarker(dir, buildRestartBusyMarker({
      bootId: 'boot-1',
      state: 'idle',
      at: 20_000 - RESTART_BUSY_STALE_MS - 1,
    })), true)
    assert.equal(runHelper(), 1)
    assert.deepEqual(signals, [])
    assert.equal(statuses.at(-1).code, 'busy-again')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
