#!/usr/bin/env node
import { runRestart } from './lifecycle-core.mjs'

// Zero arguments by contract. The global settings page's detached helper passes
// its mode, package list and boot id through the environment, so the public CLI
// stays unchanged.
const MODE = process.env.EASYDSH_RESTART_MODE === 'update-and-restart' ? 'update-and-restart' : 'restart'
// Only the detached helper (spawned with a boot id) reports status next to the
// profile; a terminal run must not drop files into the caller's cwd.
const SPAWNED = typeof process.env.EASYDSH_RESTART_BOOT_ID === 'string' && process.env.EASYDSH_RESTART_BOOT_ID !== ''

try {
  process.exitCode = runRestart(process.argv.slice(2), {
    mode: MODE,
    // A terminal run writes neither the boot-scoped status file nor the
    // boot-independent last-restart summary.
    ...(SPAWNED ? {} : { writeStatus: () => {}, writeSummary: () => {} }),
  })
} catch (error) {
  console.error(`easydsh-restart: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
