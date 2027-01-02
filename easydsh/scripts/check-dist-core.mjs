import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDist } from './esbuild-loader.mjs'

export const EXPECTED_FILES = Object.freeze(['index.js', 'admin.js', 'client.js', 'cloudflare.js'])

export async function checkDistDrift({
  root,
  distDir = join(root, 'dist'),
  build = (outDir) => buildDist(outDir, undefined, root),
  copyClient = copyFile,
  onTempDir,
} = {}) {
  const tempDir = await mkdtemp(join(tmpdir(), 'easydsh-dist-'))
  onTempDir?.(tempDir)
  try {
    await build(tempDir)
    await copyClient(join(root, 'src', 'client.js'), join(tempDir, 'client.js'))

    const drifted = []
    for (const name of EXPECTED_FILES) {
      let actual
      try {
        actual = await readFile(join(distDir, name))
      } catch (error) {
        if (error?.code === 'ENOENT') {
          drifted.push(`${name} (missing)`)
          continue
        }
        throw error
      }
      const expected = await readFile(join(tempDir, name))
      if (!actual.equals(expected)) drifted.push(name)
    }

    try {
      const entries = await readdir(distDir)
      for (const entry of entries) {
        if (!EXPECTED_FILES.includes(entry)) drifted.push(`${entry} (unexpected)`)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }

    return { drifted }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}
