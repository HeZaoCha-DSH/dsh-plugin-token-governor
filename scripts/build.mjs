#!/usr/bin/env node
/**
 * Clean lib/ and compile TypeScript sources to ESM JavaScript + declarations.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)

rmSync(join(root, 'lib'), { recursive: true, force: true })

let compiler
try {
  compiler = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')
} catch {
  console.error('build failed: typescript devDependency is missing; run pnpm install.')
  process.exit(1)
}

const result = spawnSync(process.execPath, [compiler, '-p', 'tsconfig.json'], {
  cwd: root,
  stdio: 'inherit',
})

if (result.error !== undefined) {
  console.error(`build failed to invoke tsc: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  process.exit(result.status ?? 1)
}
const cliEntry = join(root, 'lib', 'cli.js')
if (existsSync(cliEntry)) {
  try {
    chmodSync(cliEntry, 0o755)
  } catch {
    // Windows filesystems ignore POSIX execute bits.
  }
}
const clientSrc = join(root, 'client', 'index.js')
if (existsSync(clientSrc)) {
  copyFileSync(clientSrc, join(root, 'lib', 'client.js'))
}
console.log('build ok -> lib/')
