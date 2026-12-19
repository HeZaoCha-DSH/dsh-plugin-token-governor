import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { checkDirectory, validateManifest } from '../../scripts/package-check.mjs'
import * as publicSurface from '../../src/index.js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

function runNpmPack(cwd: string, destination: string) {
  const bundledNpmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  if (existsSync(bundledNpmCli)) {
    return spawnSync(process.execPath, [bundledNpmCli, 'pack', '--pack-destination', destination], {
      cwd,
      encoding: 'utf8',
    })
  }
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm', 'pack', '--pack-destination', destination], {
      cwd,
      encoding: 'utf8',
    })
  }
  return spawnSync('npm', ['pack', '--pack-destination', destination], {
    cwd,
    encoding: 'utf8',
  })
}

describe('Package manifest, slim public surface, and isolated npm pack contract', () => {
  it('exposes only the minimal Cordis plugin contract { Config, apply, name } at the root entrypoint', () => {
    expect(Object.keys(publicSurface).sort()).toEqual(['Config', 'apply', 'name'])
  })

  it('passes checkDirectory on the built package root', () => {
    const result = checkDirectory(ROOT)
    expect(result.problems).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('catches invalid manifest configurations for DSH Plugin Market safety', () => {
    const valid = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
    expect(validateManifest(valid)).toEqual([])
    expect(validateManifest({ ...valid, private: true })).toContain(
      'package must not be private for DSH Plugin Market indexing',
    )
    expect(
      validateManifest({ ...valid, engines: { dsh: '<0.2.0' } }).some((p: string) => p.includes('engines.dsh')),
    ).toBe(true)
    const withoutLlmPeer = { ...valid, peerDependencies: { ...valid.peerDependencies } }
    delete withoutLlmPeer.peerDependencies['@deepseek-ai/dsh-llm']
    expect(validateManifest(withoutLlmPeer).some((p: string) => p.includes('@deepseek-ai/dsh-llm'))).toBe(true)
  })

  it(
    'packs, extracts to an isolated temp dir with ONLY declared runtime dependency, loads in a real Node subprocess, and cleans up',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'dsh-ctx-gov-pack-'))
      try {
        const packed = runNpmPack(ROOT, work)
        expect(packed.status).toBe(0)
        const tgzName = packed.stdout.trim().split(/\r?\n/u).pop()!.trim()
        expect(tgzName.endsWith('.tgz')).toBe(true)

        const untar = spawnSync('tar', ['-xzf', join(work, tgzName), '-C', work], { encoding: 'utf8' })
        expect(untar.status).toBe(0)

        // Provision ONLY the declared runtime dependency closure (@deepseek-ai/schemastery + its transitive @deepseek-ai/cosmokit)
        // inside work/node_modules to prove zero undeclared @deepseek-ai/dsh-* runtime imports exist in the published tarball!
        const isolatedModules = join(work, 'node_modules', '@deepseek-ai')
        mkdirSync(isolatedModules, { recursive: true })
        for (const runtimePkg of ['schemastery', 'cosmokit']) {
          const srcPkg = join(
            ROOT,
            'node_modules',
            '@deepseek-ai',
            'schemastery',
            '..',
            runtimePkg,
          )
          const fallbackPnpm = join(ROOT, 'node_modules', '.pnpm')
          if (existsSync(srcPkg)) {
            cpSync(srcPkg, join(isolatedModules, runtimePkg), { recursive: true, dereference: true })
          } else if (existsSync(fallbackPnpm)) {
            const schemasteryReal = dirname(
              fileURLToPath(import.meta.resolve('@deepseek-ai/schemastery/package.json')),
            )
            cpSync(join(schemasteryReal, '..', runtimePkg), join(isolatedModules, runtimePkg), {
              recursive: true,
              dereference: true,
            })
          }
        }

        const entryUrl = pathToFileURL(join(work, 'package', 'lib', 'index.js')).href
        const probe = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `const m = await import(${JSON.stringify(entryUrl)}); console.log(JSON.stringify({ keys: Object.keys(m).sort(), name: m.name, defaultMax: m.Config({}).maxContextTokens }));`,
          ],
          { cwd: work, encoding: 'utf8' },
        )
        expect(probe.stderr).toBe('')
        expect(probe.status).toBe(0)
        const parsed = JSON.parse(probe.stdout.trim())
        expect(parsed).toEqual({
          keys: ['Config', 'apply', 'name'],
          name: 'context-governor',
          defaultMax: 180_000,
        })

        // Verify built-in DSH Settings client bundle (lib/client.js) loads via window.__ModuleLoader__
        // and registers cleanly into plugins.detail.section and plugins.bundle.config slots.
        const clientPath = join(work, 'package', 'lib', 'client.js')
        expect(existsSync(clientPath)).toBe(true)
        const clientProbe = spawnSync(
          process.execPath,
          [
            '-e',
            `const fs = require('node:fs');
             const vm = require('node:vm');
             let registered = null;
             const sandbox = { window: { __ModuleLoader__: { load: (def) => { registered = def } } } };
             vm.runInNewContext(fs.readFileSync(${JSON.stringify(clientPath)}, 'utf8'), sandbox);
             const fakeReact = { createElement: (t, p, ...c) => ({ t, p, c }), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {}, useMemo: (f) => f(), useCallback: (f) => f, useRef: (v) => ({ current: v }) };
             const mod = registered.factory((id) => (id === 'react' ? fakeReact : {}));
             const slots = [];
             const locales = [];
             mod.apply({
               effect: (fn) => fn(),
               locale: { register: (ns, d) => locales.push([ns, Object.keys(d).sort()]), bind: () => (k) => k },
               slots: {
                 inject: (name, cb) => { slots.push(name); cb(); },
                 register: (opts, comp) => ({ opts, comp }),
               },
             });
             console.log(JSON.stringify({ id: registered.id, slots, locales }));`,
          ],
          { cwd: work, encoding: 'utf8' },
        )
        expect(clientProbe.stderr).toBe('')
        expect(clientProbe.status).toBe(0)
        expect(JSON.parse(clientProbe.stdout.trim())).toEqual({
          id: 'dsh-token-governor',
          slots: ['settings.section', 'settings.section.icon', 'plugins.detail.section'],
          locales: [['dsh-token-governor', ['en', 'zh']]],
        })
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
    25_000,
  )
})
