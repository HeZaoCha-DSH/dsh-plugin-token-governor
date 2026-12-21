import { describe, expect, it, vi } from 'vitest'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  countCodePoints,
  sanitizeBaseName,
  sanitizeInlineLabel,
  sliceHeadCodePoints,
  sliceTailCodePoints,
  sliceToolResultContent,
} from '../../src/slicer.js'

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

describe('Unicode code-point slicer & spill integration', () => {
  it('counts and slices surrogate pairs and handles pre-existing lone surrogates safely', () => {
    const rocket = '🚀' // 2 UTF-16 code units, 1 code point
    const mixed = `A${rocket}中${rocket}Z` // 5 code points, 7 UTF-16 units
    expect(countCodePoints(mixed)).toBe(5)
    expect(countCodePoints(mixed, 3)).toBe(4)

    expect(sliceHeadCodePoints(mixed, 0)).toBe('')
    expect(sliceHeadCodePoints(mixed, 2)).toBe(`A${rocket}`)
    expect(sliceTailCodePoints(mixed, 0)).toBe('')
    expect(sliceTailCodePoints(mixed, 2)).toBe(`${rocket}Z`)
    expect(hasLoneSurrogate(sliceHeadCodePoints(mixed, 2))).toBe(false)
    expect(hasLoneSurrogate(sliceTailCodePoints(mixed, 2))).toBe(false)

    // Pre-existing lone surrogates at cut boundaries count as 1 code point each without out-of-bounds splits
    const lone = `X\uD800Y\uDC00Z`
    expect(countCodePoints(lone)).toBe(5)
    expect(sliceHeadCodePoints(lone, 2)).toBe('X\uD800')
    expect(sliceTailCodePoints(lone, 2)).toBe('\uDC00Z')
  })

  it('sanitizes filenames and inline marker labels against traversal, brackets, and control chars', () => {
    expect(sanitizeBaseName('..')).toBe('tool-result.txt')
    expect(sanitizeBaseName('...')).toBe('tool-result.txt')
    expect(sanitizeBaseName('../etc/passwd')).toBe('etc_passwd-result.txt')
    expect(sanitizeInlineLabel('bad]\n\r\x00[inject')).toBe('bad inject')
    expect(sanitizeInlineLabel('[\x00]')).toBe('tool')
  })

  it('returns the original blocks reference untouched on fast no-op paths', async () => {
    const origBlocks: ContentBlock[] = [{ type: 'text', text: '🚀'.repeat(10) }]
    const res = await sliceToolResultContent(origBlocks, {
      maxChars: 12,
      headChars: 5,
      tailChars: 3,
      toolName: 'run_code',
      callId: 'call-1',
    })
    expect(res.changed).toBe(false)
    expect(res.content).toBe(origBlocks)

    const nonText: ContentBlock[] = [{ type: 'image', attachment: { id: 'i1' } } as unknown as ContentBlock]
    const resImg = await sliceToolResultContent(nonText, {
      maxChars: 10,
      headChars: 4,
      tailChars: 4,
      toolName: 'screenshot',
      callId: 'call-img',
    })
    expect(resImg.changed).toBe(false)
    expect(resImg.content).toBe(nonText)
  })

  it('preserves exact chronological ordering of interleaved [text, image, text] multimodal blocks', async () => {
    const saveText = vi.fn().mockResolvedValue({
      locator: '/tmp/spill/ui.txt',
      bytes: 1200,
      retrievalHint: 'Use read on /tmp/spill/ui.txt',
    })
    const img1 = { type: 'image', attachment: { id: 'before-shot' } } as unknown as ContentBlock
    const img2 = { type: 'image', attachment: { id: 'after-shot' } } as unknown as ContentBlock
    const blocks: ContentBlock[] = [
      { type: 'text', text: `BEFORE:${'A'.repeat(400)}` },
      img1,
      { type: 'text', text: 'M'.repeat(400) },
      img2,
      { type: 'text', text: `${'Z'.repeat(400)}:AFTER` },
    ]

    const out = await sliceToolResultContent(blocks, {
      maxChars: 300,
      headChars: 60,
      tailChars: 50,
      toolName: 'browser_step',
      callId: 'c-ui',
      sessionId: 'sess-ui',
      spillStore: { saveText },
    })

    expect(out.changed).toBe(true)
    expect(out.spilled).toBe(true)
    expect(saveText).toHaveBeenCalledTimes(1)
    // Chronological order MUST remain: leading text (with marker) -> img1 -> img2 -> trailing text!
    expect(out.content).toHaveLength(4)
    expect(out.content[0]?.type).toBe('text')
    expect(out.content[1]).toBe(img1)
    expect(out.content[2]).toBe(img2)
    expect(out.content[3]?.type).toBe('text')
    if (out.content[0]?.type === 'text' && out.content[3]?.type === 'text') {
      expect(out.content[0].text.startsWith('BEFORE:')).toBe(true)
      expect(out.content[0].text).toContain('/tmp/spill/ui.txt')
      expect(out.content[3].text.endsWith(':AFTER')).toBe(true)
    }

    // Also test headChars=0 across multiple blocks
    const zeroHead = await sliceToolResultContent(blocks, {
      maxChars: 300,
      headChars: 0,
      tailChars: 40,
      toolName: 'browser_step',
      callId: 'c-zh',
    })
    expect(zeroHead.changed).toBe(true)
    expect(zeroHead.content[1]).toBe(img1)

    // Test headChars & tailChars crossing multiple text-block boundaries
    const multiBoundaryBlocks: ContentBlock[] = [
      { type: 'text', text: '1234567890' }, // 10 chars
      img1,
      { type: 'text', text: 'M'.repeat(600) },
      img2,
      { type: 'text', text: 'ABCDEFGHIJ' }, // 10 chars
    ]
    const crossed = await sliceToolResultContent(multiBoundaryBlocks, {
      maxChars: 300,
      headChars: 30, // consumes all 10 of block 0 + 1 separator + 19 of block 2!
      tailChars: 30, // consumes all 10 of block 4 + 1 separator + 19 of block 2!
      toolName: 'multi_cross',
      callId: 'c-cross',
    })
    expect(crossed.changed).toBe(true)
    expect(crossed.content).toHaveLength(5)
    expect(crossed.content[0]).toEqual({ type: 'text', text: '1234567890' })
    expect(crossed.content[1]).toBe(img1)
    expect(crossed.content[3]).toBe(img2)
    expect(crossed.content[4]).toEqual({ type: 'text', text: 'ABCDEFGHIJ' })
  })

  it('never writes orphan spill files when slicing cannot shrink text or payload exceeds 32 MiB cap', async () => {
    const spySpill = { saveText: vi.fn() }

    // Borderline payload where head + tail + marker >= original length -> must NOT touch spillStore!
    const borderline = await sliceToolResultContent([{ type: 'text', text: 'B'.repeat(260) }], {
      maxChars: 250,
      headChars: 150,
      tailChars: 90,
      toolName: 'tight',
      callId: 'c-tight',
      sessionId: 'sess-tight',
      spillStore: spySpill,
    })
    expect(borderline.changed).toBe(false)
    expect(spySpill.saveText).not.toHaveBeenCalled()

    // Emoji-heavy surrogate payload near code-point cutoff: baseMarker shrinks (<560 cp) even when a long spill hint would exceed 560 cp!
    const longSpill = {
      saveText: vi.fn().mockResolvedValue({
        locator: `/tmp/${'long-dir/'.repeat(18)}out.txt`,
        bytes: 2240,
        retrievalHint: 'Use read with offset and limit parameters to inspect chunks cleanly',
      }),
    }
    const emojiTight = await sliceToolResultContent([{ type: 'text', text: '🚀'.repeat(560) }], {
      maxChars: 500,
      headChars: 250,
      tailChars: 100,
      toolName: 'emoji_tool',
      callId: 'c-emoji',
      sessionId: 'sess-emoji',
      spillStore: longSpill,
    })
    expect(emojiTight.changed).toBe(true)
    expect(emojiTight.spilled).toBe(false)
    expect(emojiTight.charsSaved).toBeGreaterThan(0)

    // >16.7M UTF-16 units across blocks -> slices head & tail in O(head+tail) without joining or calling saveText!
    const chunk = 'Q'.repeat(4_500_000)
    const hugeBlocks: ContentBlock[] = [
      { type: 'text', text: chunk },
      { type: 'text', text: chunk },
      { type: 'text', text: chunk },
      { type: 'text', text: chunk },
    ]
    const hugeOut = await sliceToolResultContent(hugeBlocks, {
      maxChars: 20_000,
      headChars: 1000,
      tailChars: 500,
      toolName: 'run_code',
      callId: 'c-huge',
      sessionId: 'sess-huge',
      spillStore: spySpill,
    })
    expect(hugeOut.changed).toBe(true)
    expect(hugeOut.spilled).toBe(false)
    expect(spySpill.saveText).not.toHaveBeenCalled()
  })

  it('degrades cleanly when spillStore throws or signal is aborted', async () => {
    const failingSpill = { saveText: vi.fn().mockRejectedValue(new Error('ENOSPC')) }
    const degraded = await sliceToolResultContent([{ type: 'text', text: 'A'.repeat(800) }], {
      maxChars: 300,
      headChars: 50,
      tailChars: 50,
      toolName: ':::bad:::',
      callId: 'c-err',
      sessionId: 'sess-2',
      spillStore: failingSpill,
    })
    expect(degraded.changed).toBe(true)
    expect(degraded.spilled).toBe(false)

    const ac = new AbortController()
    ac.abort()
    const spySpill = { saveText: vi.fn() }
    const aborted = await sliceToolResultContent([{ type: 'text', text: 'C'.repeat(800) }], {
      maxChars: 300,
      headChars: 40,
      tailChars: 40,
      toolName: 'bash',
      callId: 'c-ab',
      sessionId: 'sess-3',
      spillStore: spySpill,
      signal: ac.signal,
    })
    expect(aborted.changed).toBe(true)
    expect(spySpill.saveText).not.toHaveBeenCalled()
  })

  it('preserves high-signal semantic diagnostic anchors and exact line numbers from omitted middle', async () => {
    const filler = Array.from({ length: 120 }, (_, i) => `ok line ${i + 1} ${'x'.repeat(25)}`).join('\n')
    const diagBlock = [
      'FAIL test/auth.spec.ts',
      'AssertionError: expected 200 to be 401',
      '    at verifyToken (src/auth.ts:42:11)',
      'diff --git a/src/auth.ts b/src/auth.ts',
      '@@ -40,5 +40,7 @@ export function verifyToken',
    ].join('\n')
    const payload = `${'H'.repeat(200)}\n${filler}\n${diagBlock}\n${filler}\n${'T'.repeat(200)}`

    const out = await sliceToolResultContent([{ type: 'text', text: payload }], {
      maxChars: 1500,
      headChars: 220,
      tailChars: 220,
      toolName: 'vitest',
      callId: 'c-sem',
    })
    expect(out.changed).toBe(true)
    expect(out.charsSaved).toBeGreaterThan(2000)
    const text = (out.content[0] as { type: 'text'; text: string }).text
    expect(text).toContain('Key diagnostics preserved from omitted middle:')
    expect(text).toContain('FAIL test/auth.spec.ts')
    expect(text).toContain('AssertionError: expected 200 to be 401')
    expect(text).toContain('at verifyToken (src/auth.ts:42:11)')
    expect(text).toContain('diff --git a/src/auth.ts b/src/auth.ts')
    expect(text).toMatch(/\[L\d+\] FAIL test\/auth\.spec\.ts/u)
  })

  it('aligns cuts to line/CRLF/ANSI boundaries, avoids lone surrogates in labels, and emits pure-ASCII markers', async () => {
    // 1. Surrogate pair at maxLen boundary in sanitizeInlineLabel must never leave a lone surrogate.
    const labelWithEmoji = `${'a'.repeat(9)}🚀tail`
    const sanitized = sanitizeInlineLabel(labelWithEmoji, 10)
    expect(hasLoneSurrogate(sanitized)).toBe(false)
    expect(sanitized).toBe('a'.repeat(9))
    expect(sanitizeInlineLabel('ok🚀yes', 16)).toBe('ok🚀yes')

    // 2. CRLF lines + ANSI CSI color codes near head/tail boundaries must not leave bare '\r' or split '\x1b['.
    const lines = Array.from({ length: 60 }, (_, i) => `\x1b[32mLINE-${String(i + 1).padStart(2, '0')}: 中文内容 ${'x'.repeat(28)}\x1b[0m`)
    const crlfPayload = lines.join('\r\n')
    const out = await sliceToolResultContent([{ type: 'text', text: crlfPayload }], {
      maxChars: 900,
      headChars: 245, // intentionally lands mid-line / near ANSI & CRLF
      tailChars: 245,
      toolName: 'bash',
      callId: 'c-crlf-ansi',
    })
    expect(out.changed).toBe(true)
    const text = (out.content[0] as { type: 'text'; text: string }).text
    expect(hasLoneSurrogate(text)).toBe(false)
    // Marker must be pure ASCII (no Unicode ellipsis or em-dash that garbles on CP936/GBK consoles)
    expect(text).toContain('... [dsh-token-governor: omitted ')
    expect(text).not.toContain('…')
    expect(text).not.toContain('—')
    // Must not leave a dangling bare '\r' immediately before the '\n\n... [dsh-token-governor:' marker
    expect(text).not.toMatch(/\r\n\n\.\.\. \[dsh-token-governor:/u)
    // Head before marker must end cleanly at a complete ANSI reset '\x1b[0m', never mid-escape
    const markerIdx = text.indexOf('\n\n... [dsh-token-governor:')
    expect(markerIdx).toBeGreaterThan(0)
    expect(text.slice(0, markerIdx).endsWith('\x1b[0m')).toBe(true)
    // Tail after marker must start cleanly at the beginning of a complete line
    const tailPart = text.slice(text.indexOf('] ...\n\n') + 7)
    expect(tailPart.startsWith('\x1b[32mLINE-')).toBe(true)

    // 3. Exact CRLF split & mid-ANSI CSI escape split with no nearby newlines
    const noNewlineAnsi = `${'A'.repeat(298)}\x1b[38;5;196m${'M'.repeat(800)}\x1b[38;5;46m${'Z'.repeat(298)}`
    const ansiOut = await sliceToolResultContent([{ type: 'text', text: noNewlineAnsi }], {
      maxChars: 700,
      headChars: 303, // lands inside '\x1b[38;5;196m'
      tailChars: 303, // lands inside '\x1b[38;5;46m'
      toolName: 'ansi_tool',
      callId: 'c-ansi-mid',
    })
    expect(ansiOut.changed).toBe(true)
    const ansiText = (ansiOut.content[0] as { type: 'text'; text: string }).text
    const ansiHead = ansiText.slice(0, ansiText.indexOf('\n\n... [dsh-token-governor:'))
    const ansiTail = ansiText.slice(ansiText.indexOf('] ...\n\n') + 7)
    expect(ansiHead).toBe('A'.repeat(298))
    expect(ansiTail).toBe('Z'.repeat(298))

    // 4. Exact '\r\n' split where headChars lands on '\r' and tailChars lands on '\n'
    const exactCrlf = `${'H'.repeat(299)}\r\n${'M'.repeat(800)}\r\n${'T'.repeat(299)}`
    const crlfExactOut = await sliceToolResultContent([{ type: 'text', text: exactCrlf }], {
      maxChars: 700,
      headChars: 300, // right after '\r' before '\n'
      tailChars: 300, // right at '\n' after '\r'
      toolName: 'crlf_tool',
      callId: 'c-crlf-exact',
    })
    expect(crlfExactOut.changed).toBe(true)
    const crlfExactText = (crlfExactOut.content[0] as { type: 'text'; text: string }).text
    expect(crlfExactText.slice(0, crlfExactText.indexOf('\n\n... [dsh-token-governor:'))).toBe('H'.repeat(299))
    expect(crlfExactText.slice(crlfExactText.indexOf('] ...\n\n') + 7)).toBe('T'.repeat(299))
  })
})
