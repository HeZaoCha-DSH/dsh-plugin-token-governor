#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildBiReport, renderBiCsv, renderBiHtml } from './bi.js'
import { resolveDefaultLedgerPath, resolveDefaultReportDir, resolveDefaultSessionsDir } from './ledger-store.js'

export interface CliRunOptions {
  readonly command: 'report' | 'help'
  readonly format: 'html' | 'json' | 'csv'
  readonly sessionsDir: string
  readonly ledgerPath: string | null
  readonly scanCachePath?: string | null | undefined
  readonly outPath: string
  readonly since?: string | undefined
  readonly maxFiles?: number | undefined
}

export function parseCliArgs(argv: readonly string[]): CliRunOptions {
  const args = [...argv]
  const cmd = args[0]
  if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    return {
      command: 'help',
      format: 'html',
      sessionsDir: resolveDefaultSessionsDir(),
      ledgerPath: resolveDefaultLedgerPath(),
      outPath: join(resolveDefaultReportDir(), 'bi-report.html'),
    }
  }
  if (cmd !== 'report') {
    throw new Error(`Unknown command "${cmd}". Usage: dsh-token-governor report [--format html|json|csv] [--out <path>]`)
  }

  let format: 'html' | 'json' | 'csv' = 'html'
  let sessionsDir = resolveDefaultSessionsDir()
  let ledgerPath: string | null = resolveDefaultLedgerPath()
  let scanCachePath: string | null | undefined
  let outPath = ''
  let since: string | undefined
  let maxFiles: number | undefined

  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i]!
    const next = args[i + 1]
    if (flag === '--format' && next !== undefined) {
      if (next !== 'html' && next !== 'json' && next !== 'csv') {
        throw new Error(`Invalid --format "${next}". Expected html, json, or csv.`)
      }
      format = next
      i += 1
    } else if (flag === '--sessions-dir' && next !== undefined) {
      sessionsDir = resolve(next)
      i += 1
    } else if (flag === '--ledger' && next !== undefined) {
      ledgerPath = next === 'off' || next === 'disabled' ? null : resolve(next)
      i += 1
    } else if (flag === '--out' && next !== undefined) {
      outPath = resolve(next)
      i += 1
    } else if (flag === '--since' && next !== undefined) {
      if (!Number.isFinite(Date.parse(next))) {
        throw new Error(`Invalid --since "${next}". Expected an ISO-8601 date or timestamp.`)
      }
      since = next
      i += 1
    } else if (flag === '--max-files' && next !== undefined) {
      const parsed = Number.parseInt(next, 10)
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Invalid --max-files "${next}".`)
      maxFiles = parsed
      i += 1
    } else if (flag === '--no-cache') {
      scanCachePath = null
    } else if (flag === '--help' || flag === '-h') {
      return {
        command: 'help',
        format,
        sessionsDir,
        ledgerPath,
        outPath: outPath || join(resolveDefaultReportDir(), `bi-report.${format}`),
      }
    } else {
      throw new Error(`Unknown or incomplete flag "${flag}".`)
    }
  }

  return {
    command: 'report',
    format,
    sessionsDir,
    ledgerPath,
    scanCachePath,
    outPath: outPath || join(resolveDefaultReportDir(), `bi-report.${format}`),
    since,
    maxFiles,
  }
}

export async function runCli(argv: readonly string[]): Promise<{ exitCode: number; output: string }> {
  let opts: CliRunOptions
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    return { exitCode: 1, output: err instanceof Error ? err.message : String(err) }
  }

  if (opts.command === 'help') {
    return {
      exitCode: 0,
      output: [
        'Usage: dsh-token-governor report [options]',
        '',
        'Options:',
        '  --format <html|json|csv>   Output report format (default: html)',
        '  --sessions-dir <dir>       DSH sessions directory (default: $DSH_HOME/sessions)',
        '  --ledger <file|off>        Governor ledger JSONL path (default: $DSH_HOME/data/token-governor/ledger.jsonl)',
        '  --out <file>               Output report file path',
        '  --since <ISO-date>         Optional governor activation timestamp for Before/After split',
        '  --max-files <N>            Maximum session log files to scan',
        '  --no-cache                 Disable persistent disk scan cache (force full rescan)',
      ].join('\n'),
    }
  }

  const report = await buildBiReport({
    sessionsDir: opts.sessionsDir,
    ledgerPath: opts.ledgerPath,
    scanCachePath: opts.scanCachePath,
    since: opts.since,
    maxFiles: opts.maxFiles,
  })

  const payload =
    opts.format === 'html'
      ? renderBiHtml(report)
      : opts.format === 'csv'
        ? renderBiCsv(report)
        : `${JSON.stringify(report, null, 2)}\n`

  await mkdir(dirname(opts.outPath), { recursive: true, mode: 0o700 })
  await writeFile(opts.outPath, payload, { encoding: 'utf8', mode: 0o600 })

  const deltaStr =
    report.comparison.avgTokensPerCallDeltaPct !== null
      ? `${report.comparison.avgTokensPerCallDeltaPct > 0 ? '+' : ''}${report.comparison.avgTokensPerCallDeltaPct}%`
      : 'n/a'

  const summary = [
    `[dsh-token-governor] BI report written -> ${opts.outPath}`,
    `- Scanned      : ${report.scannedFiles} file(s) -> ${report.overall.sessions} session(s), ${report.overall.calls.toLocaleString('en-US')} calls`,
    `- Avg Tok/Call : overall ${report.overall.avgTokensPerCall.toLocaleString('en-US')} | baseline ${report.before.avgTokensPerCall.toLocaleString('en-US')} -> governed ${report.after.avgTokensPerCall.toLocaleString('en-US')} (${deltaStr})`,
    `- KV Cache Hit : overall ${report.overall.cacheHitRate}% | baseline ${report.before.cacheHitRate}% -> governed ${report.after.cacheHitRate}%`,
    `- Saved Tokens : ~${report.savingsBreakdown.totalCompoundedTokens.toLocaleString('en-US')} compounded tok (est. ¥${report.after.estSavedCny.toFixed(2)} / $${report.after.estSavedUsd.toFixed(4)})`,
  ].join('\n')

  return { exitCode: 0, output: summary }
}

export function isInvokedDirectly(moduleUrl = import.meta.url, argv1 = process.argv[1]): boolean {
  if (argv1 === undefined) return false
  try {
    const selfReal = realpathSync(fileURLToPath(moduleUrl))
    const argReal = realpathSync(argv1)
    return process.platform === 'win32'
      ? selfReal.toLowerCase() === argReal.toLowerCase()
      : selfReal === argReal
  } catch {
    return false
  }
}

/* c8 ignore next 5 */
if (isInvokedDirectly()) {
  const res = await runCli(process.argv.slice(2))
  if (res.exitCode !== 0) { console.error(res.output); process.exitCode = res.exitCode }
  else console.log(res.output)
}
