#!/usr/bin/env node
/**
 * Validate built package layout, DSH 0.3 bundle & market compatibility,
 * freshness of compiled outputs, and absence of secrets or local machine paths.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'

const TARGET_DSH_VERSIONS = ['0.3.0-rc.4', '0.4.0-rc.1']
const MAX_ICON_BYTES = 32 * 1024

export function validateManifest(pkg) {
  const problems = []
  const fail = (msg) => problems.push(msg)

  if (pkg?.name !== 'dsh-token-governor') fail(`name must be "dsh-token-governor" (got "${String(pkg?.name)}")`)
  if (pkg?.private === true) fail('package must not be private for DSH Plugin Market indexing')
  if (pkg?.type !== 'module') fail('type must be "module"')
  if (pkg?.sideEffects !== false) fail('sideEffects must be false')
  if (pkg?.license !== 'MIT') fail('license must be "MIT"')
  if (typeof pkg?.version !== 'string' || semver.valid(pkg.version) !== pkg.version) {
    fail(`version must be exact SemVer (got "${String(pkg?.version)}")`)
  }
  if (pkg?.publishConfig?.access !== 'public') fail('publishConfig.access must be "public"')
  if (pkg?.main !== 'lib/index.js') fail('main must be "lib/index.js"')
  if (pkg?.types !== 'lib/index.d.ts') fail('types must be "lib/index.d.ts"')
  if (pkg?.dsh?.bundle?.patch !== './cordis.patch.yml') fail('dsh.bundle.patch must be "./cordis.patch.yml"')

  const dotExport = pkg?.exports?.['.']
  if (dotExport?.types !== './lib/index.d.ts' || dotExport?.import !== './lib/index.js' || dotExport?.default !== './lib/index.js') {
    fail('exports["."] must map types/import/default to ./lib/index.{d.ts,js}')
  }
  if (pkg?.exports?.['./cordis.patch.yml'] !== './cordis.patch.yml') fail('exports must expose ./cordis.patch.yml')
  if (pkg?.exports?.['./locale/*.json'] !== './locale/*.json') fail('exports must expose ./locale/*.json')

  const dshRange = pkg?.engines?.dsh
  for (const targetVer of TARGET_DSH_VERSIONS) {
    if (typeof dshRange !== 'string' || !semver.satisfies(targetVer, dshRange, { includePrerelease: true })) {
      fail(`engines.dsh ("${String(dshRange)}") must satisfy DSH ${targetVer}`)
    }
  }

  for (const peer of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-tools']) {
    const range = pkg?.peerDependencies?.[peer]
    if (typeof range !== 'string' || !range.trim()) fail(`peerDependencies must declare ${peer}`)
    if (peer.startsWith('@deepseek-ai/dsh-')) {
      for (const targetVer of TARGET_DSH_VERSIONS) {
        if (!semver.satisfies(targetVer, range, { includePrerelease: true })) {
          fail(`peerDependencies["${peer}"] ("${range}") must satisfy ${targetVer}`)
        }
      }
    }
    if (pkg?.dependencies?.[peer] !== undefined) fail(`${peer} must be a peerDependency, not a runtime dependency`)
  }

  const files = Array.isArray(pkg?.files) ? pkg.files : []
  for (const req of ['lib/**/*.js', 'lib/**/*.d.ts', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'README.md', 'LICENSE']) {
    if (!files.includes(req)) fail(`files whitelist must include "${req}"`)
  }
  return problems
}

export function checkDirectory(rootDir) {
  const problems = []
  const notes = []
  const fail = (msg) => problems.push(msg)
  const hasFile = (rel) => {
    try {
      return statSync(join(rootDir, rel)).isFile()
    } catch {
      return false
    }
  }
  const walk = (relDir) => {
    const abs = join(rootDir, relDir)
    if (!existsSync(abs)) return []
    const out = []
    const visit = (cur) => {
      for (const entry of readdirSync(join(rootDir, cur), { withFileTypes: true })) {
        const next = `${cur}/${entry.name}`
        if (entry.isDirectory()) visit(next)
        else if (entry.isFile()) out.push(next)
      }
    }
    visit(relDir)
    return out
  }

  if (!hasFile('package.json')) return { ok: false, problems: ['missing package.json'], notes }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'))
  } catch (err) {
    return { ok: false, problems: [`invalid package.json: ${err.message}`], notes }
  }
  for (const p of validateManifest(pkg)) fail(p)

  for (const req of ['lib/index.js', 'lib/index.d.ts', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg', 'README.md', 'CHANGELOG.md', 'SECURITY.md', 'LICENSE']) {
    if (!hasFile(req)) fail(`missing required file: ${req}`)
  }

  if (hasFile('icon.svg')) {
    const sz = statSync(join(rootDir, 'icon.svg')).size
    if (sz === 0 || sz > MAX_ICON_BYTES) fail(`icon.svg size (${sz}B) must be between 1B and ${MAX_ICON_BYTES}B`)
  }

  if (hasFile('cordis.patch.yml')) {
    const patch = readFileSync(join(rootDir, 'cordis.patch.yml'), 'utf8')
    if (!patch.includes('dsh-token-governor')) fail('cordis.patch.yml must reference dsh-token-governor')
  }

  for (const loc of ['locale/zh.json', 'locale/en.json']) {
    if (!hasFile(loc)) continue
    try {
      const parsed = JSON.parse(readFileSync(join(rootDir, loc), 'utf8'))
      if (!parsed?.meta?.title?.trim() || !parsed?.meta?.description?.trim()) {
        fail(`${loc} must contain non-empty meta.title and meta.description`)
      }
    } catch (err) {
      fail(`${loc} is invalid JSON: ${err.message}`)
    }
  }

  const srcFiles = walk('src').filter((f) => f.endsWith('.ts'))
  if (srcFiles.length === 0) fail('src/ contains no TypeScript files')
  const expectedLib = new Set()
  for (const s of srcFiles) {
    const base = s.slice('src/'.length).replace(/\.ts$/u, '')
    const js = `lib/${base}.js`
    const dts = `lib/${base}.d.ts`
    expectedLib.add(js)
    expectedLib.add(dts)
    if (!hasFile(js)) fail(`missing compiled ${js} for ${s}`)
    if (!hasFile(dts)) fail(`missing declaration ${dts} for ${s}`)
    if (hasFile(js)) {
      const srcMtime = statSync(join(rootDir, s)).mtimeMs
      const jsMtime = statSync(join(rootDir, js)).mtimeMs
      if (srcMtime > jsMtime + 50) fail(`stale build output: ${s} is newer than ${js}`)
    }
  }

  if (hasFile('client/index.js')) {
    expectedLib.add('lib/client.js')
    if (!hasFile('lib/client.js')) fail('missing built lib/client.js for client/index.js')
    else if (statSync(join(rootDir, 'client/index.js')).mtimeMs > statSync(join(rootDir, 'lib/client.js')).mtimeMs + 50) {
      fail('stale build output: client/index.js is newer than lib/client.js')
    }
  }

  const libFiles = walk('lib')
  for (const lf of libFiles) {
    if (!expectedLib.has(lf)) fail(`stale or unexpected file in lib/: ${lf}`)
  }

  // Scan shipped text artifacts for accidental secrets or developer machine paths
  const shippedText = [
    ...libFiles,
    ...walk('locale'),
    'package.json',
    'icon.svg',
    'cordis.patch.yml',
    'README.md',
    'CHANGELOG.md',
    'SECURITY.md',
    'LICENSE',
  ]
  const leakRegex =
    /(?:[A-Za-z]:[\\/]+Users[\\/]|\/(?:Users|home)\/[A-Za-z0-9._-]+\/|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/u
  for (const rel of shippedText) {
    if (!hasFile(rel)) continue
    const txt = readFileSync(join(rootDir, rel), 'utf8')
    if (leakRegex.test(txt)) fail(`potential secret or local user path leaked in ${rel}`)
  }

  notes.push(`${srcFiles.length} source files -> ${libFiles.length} compiled files`)
  return { ok: problems.length === 0, problems, notes }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  const idx = process.argv.indexOf('--root')
  const root = idx >= 0 && process.argv[idx + 1] ? resolve(process.argv[idx + 1]) : fileURLToPath(new URL('..', import.meta.url))
  const res = checkDirectory(root)
  for (const n of res.notes) console.log(`package:check note: ${n}`)
  for (const p of res.problems) console.error(`package:check error: ${p}`)
  if (!res.ok) process.exitCode = 1
  else console.log('package:check ok')
}
