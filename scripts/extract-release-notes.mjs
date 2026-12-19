#!/usr/bin/env node
/**
 * Extract release notes for a given vX.Y.Z tag from CHANGELOG.md,
 * falling back to recent git commit subjects when no matching section exists.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const rawTag = process.argv[2] ?? 'v0.1.0'
const cleanVer = rawTag.replace(/^v/u, '')
const outPath = join(root, 'LATEST_CHANGELOG.md')

let notes = ''
const changelogPath = join(root, 'CHANGELOG.md')
if (existsSync(changelogPath)) {
  const lines = readFileSync(changelogPath, 'utf8').split(/\r?\n/u)
  const escapedVer = cleanVer.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const headerRe = new RegExp(`^##\\s+\\[?v?${escapedVer}\\]?(?:\\s|$)`, 'u')
  const start = lines.findIndex((l) => headerRe.test(l))
  if (start >= 0) {
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^##\s+/u.test(lines[i] ?? '')) {
        end = i
        break
      }
    }
    notes = lines.slice(start + 1, end).join('\n').trim()
  }
}

if (!notes) {
  try {
    const log = execFileSync('git', ['log', '-n', '15', '--pretty=format:- %s (%h)'], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
    notes = `### Changes in ${rawTag}\n\n${log}`
  } catch {
    notes = `Release ${rawTag} of dsh-token-governor.`
  }
}

const footer = `\n\n---\n\n### Quick Install\n\n\`\`\`sh\n# Global npmjs.org\ndsh plugin --profile <name> add dsh-token-governor@${cleanVer}\n\n# CNB public npm registry\ndsh plugin --profile <name> add dsh-token-governor@${cleanVer} --registry=https://npm.cnb.cool/he.zaocha/Harness-Agent/Plugins/plugins/-/packages/\n\`\`\`\n`
writeFileSync(outPath, `${notes}${footer}`, 'utf8')
console.log(`extract-release-notes ok -> LATEST_CHANGELOG.md (${rawTag})`)
