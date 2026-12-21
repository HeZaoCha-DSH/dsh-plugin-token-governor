import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isInvokedDirectly, parseCliArgs, runCli } from '../../src/cli.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('dsh-token-governor standalone BI CLI', () => {
  it('prints help and rejects invalid commands or flags cleanly', async () => {
    const h1 = await runCli([])
    expect(h1.exitCode).toBe(0)
    expect(h1.output).toContain('Usage: dsh-token-governor report')

    const h2 = await runCli(['report', '--help'])
    expect(h2.exitCode).toBe(0)

    const badCmd = await runCli(['unknown'])
    expect(badCmd.exitCode).toBe(1)

    const badFmt = await runCli(['report', '--format', 'xml'])
    expect(badFmt.exitCode).toBe(1)

    const badMax = await runCli(['report', '--max-files', '0'])
    expect(badMax.exitCode).toBe(1)

    const badSince = await runCli(['report', '--since', 'not-a-valid-date'])
    expect(badSince.exitCode).toBe(1)

    expect(() => parseCliArgs(['report', '--bogus'])).toThrow(/Unknown or incomplete flag/u)
    expect(isInvokedDirectly(import.meta.url, undefined)).toBe(false)
    expect(isInvokedDirectly(import.meta.url, '/nonexistent/cli.js')).toBe(false)
  })

  it('generates html, json, and csv BI report files from CLI arguments', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-cli-test-'))
    tempDirs.push(dir)
    const sampleSession = [
      JSON.stringify({ type: 'session', version: 4, id: 'cli-s1', createdAt: Date.parse('2026-12-19T00:00:00Z'), cwd: '/repo' }),
      JSON.stringify({
        seq: 1,
        time: Date.parse('2026-12-19T00:01:00Z'),
        type: 'assistant/message',
        data: { usage: { inputTokens: 1000, cacheReadTokens: 19_000, outputTokens: 500, totalTokens: 20_500 } },
      }),
    ].join('\n')
    await writeFile(join(dir, 'cli-s1.jsonl'), sampleSession, 'utf8')

    const htmlOut = join(dir, 'out.html')
    const jsonOut = join(dir, 'out.json')
    const csvOut = join(dir, 'out.csv')

    const rHtml = await runCli(['report', '--sessions-dir', dir, '--ledger', 'off', '--no-cache', '--since', '2026-12-18T00:00:00Z', '--max-files', '10', '--format', 'html', '--out', htmlOut])
    expect(rHtml.exitCode).toBe(0)
    expect(rHtml.output).toContain('CNY ')
    expect(rHtml.output).not.toContain('¥')
    expect(await readFile(htmlOut, 'utf8')).toContain('<!DOCTYPE html>')

    const rJson = await runCli(['report', '--sessions-dir', dir, '--ledger', 'off', '--format', 'json', '--out', jsonOut])
    expect(rJson.exitCode).toBe(0)
    expect(JSON.parse(await readFile(jsonOut, 'utf8')).overall.sessions).toBe(1)

    const rCsv = await runCli(['report', '--sessions-dir', dir, '--ledger', join(dir, 'nonexistent.jsonl'), '--format', 'csv', '--out', csvOut])
    expect(rCsv.exitCode).toBe(0)
    const csvContent = await readFile(csvOut, 'utf8')
    expect(csvContent.startsWith('\uFEFF')).toBe(true)
    expect(csvContent).toContain('cli-s1')
    expect(parseCliArgs(['report', '--format', 'json']).outPath).toContain('bi-report.json')
  })
})
