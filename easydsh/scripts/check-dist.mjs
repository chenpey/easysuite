import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SIGNAL_EXIT_CODES } from './build-core.mjs'
import { checkDistDrift } from './check-dist-core.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const distDir = join(root, 'dist')

let tempDir = null
let cleaning = null
const cleanupTemp = () => {
  if (tempDir !== null && cleaning === null) cleaning = rm(tempDir, { recursive: true, force: true }).catch(() => {})
  return cleaning ?? Promise.resolve()
}
const signalHandlers = {}
for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
  signalHandlers[signal] = () => {
    // Best effort: remove the temp build directory before exiting on Ctrl-C.
    void cleanupTemp().finally(() => { process.exit(code) })
  }
  process.on(signal, signalHandlers[signal])
}

try {
  const { drifted } = await checkDistDrift({
    root,
    distDir,
    onTempDir: (dir) => { tempDir = dir },
  })
  if (drifted.length > 0) {
    console.error(`dist is out of date with src: ${drifted.join(', ')}. Run npm run build to rebuild.`)
    process.exitCode = 1
  } else {
    console.log('dist matches src')
  }
} finally {
  for (const [signal, handler] of Object.entries(signalHandlers)) process.removeListener(signal, handler)
  await cleanupTemp()
}
