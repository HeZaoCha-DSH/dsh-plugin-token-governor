import { describe, expect, it } from 'vitest'
import { Config, assertValidConfig } from '../../src/config.js'

describe('Config schema and invariants', () => {
  it('hydrates sensible defaults for zero-config deployments', () => {
    const cfg = Config({})
    expect(cfg.enabled).toBe(true)
    expect(cfg.maxContextTokens).toBe(180_000)
    expect(cfg.retainRecentTokens).toBe(48_000)
    expect(cfg.subagentMaxContextTokens).toBe(110_000)
    expect(cfg.subagentRetainRecentTokens).toBe(32_000)
    expect(cfg.maxToolResultChars).toBe(20_000)
    expect(cfg.toolResultHeadChars).toBe(12_000)
    expect(cfg.toolResultTailChars).toBe(4_000)
    expect(cfg.exemptTools).not.toContain('read')
    expect(cfg.maxReadToolResultChars).toBe(24_000)
    expect(cfg.deduplicateReads).toBe(true)
    expect(cfg.subagentWarnTurnSteps).toBe(25)
    expect(cfg.subagentMaxTurnSteps).toBe(60)
    expect(cfg.retainImageSteps).toBe(4)
    expect(cfg.cooperateWithTokenStride).toBe(true)
    expect(cfg.exemptTools).toContain('todowrite')
    expect(cfg.subagentReasoningEffort).toBe('medium')
    expect(cfg.stepDownAfterSteps).toBe(18)
    expect(cfg.warnTurnSteps).toBe(40)
    expect(cfg.maxTurnSteps).toBe(120)
    expect(cfg.fullPowerMode).toBe('auto')
    expect(cfg.autoPromptTeamMode).toBe(true)
    expect(() => assertValidConfig(cfg)).not.toThrow()
  })

  it('allows zero values to disable individual governors cleanly', () => {
    const cfg = Config({
      maxContextTokens: 0,
      retainRecentTokens: 999_999,
      subagentMaxContextTokens: 0,
      maxToolResultChars: 0,
      maxTurnSteps: 0,
      warnTurnSteps: 50,
    })
    expect(() => assertValidConfig(cfg)).not.toThrow()
  })

  it('rejects contradictory cross-field budgets at mount time', () => {
    expect(() =>
      assertValidConfig(Config({ maxContextTokens: 50_000, retainRecentTokens: 50_000 })),
    ).toThrow(/retainRecentTokens/u)

    expect(() =>
      assertValidConfig(Config({ subagentMaxContextTokens: 30_000, subagentRetainRecentTokens: 40_000 })),
    ).toThrow(/subagentRetainRecentTokens/u)

    expect(() =>
      assertValidConfig(Config({ maxToolResultChars: 1000, toolResultHeadChars: 600, toolResultTailChars: 400 })),
    ).toThrow(/toolResultHeadChars/u)

    expect(() =>
      assertValidConfig(Config({ warnTurnSteps: 80, maxTurnSteps: 60 })),
    ).toThrow(/warnTurnSteps/u)

    expect(() =>
      assertValidConfig(Config({ subagentWarnTurnSteps: 70, subagentMaxTurnSteps: 60 })),
    ).toThrow(/subagentWarnTurnSteps/u)
  })
})
