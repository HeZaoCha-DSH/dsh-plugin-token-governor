import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type Agent, type ModelSelection, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinition, CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { LlmCallConfig, MessageId, ReasoningEffortId, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { checkSessionLog, SessionId, type Session, type SessionEvent, type SessionHeader, type SessionSeq } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService, type SessionData, type SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { buildBiReport } from '../../src/bi.js'
import * as governorPlugin from '../../src/index.js'
import {
  detectFullPowerIntent,
  getFullPowerStore,
  resolveCappedEffort,
  resolveEffectiveConfig,
  resolveRequestId,
  setSharedFullPower,
  shouldSuggestTeamMode,
  validateSubagentToolArgs,
} from '../../src/plugin.js'

// Wrap the real BI builder so individual HTTP tests can inject one report failure without changing normal behavior.
vi.mock('../../src/bi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/bi.js')>()
  return { ...actual, buildBiReport: vi.fn(actual.buildBiReport) }
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

interface RuntimeDiagnosticsView {
  services: { tokenMeter: boolean; compaction: boolean; toolResultPruner: boolean; spillStore: boolean }
  storage: {
    mode: 'persistent' | 'disabled'
    healthy: boolean
    pendingSessions: number
    writeErrors: number
    lastErrorCode: string | null
    lastErrorAt: number | null
  }
}

let prevDshHome: string | undefined
let isolatedDshHome: string

beforeAll(() => {
  prevDshHome = process.env.DSH_HOME
  isolatedDshHome = mkdtempSync(join(tmpdir(), 'dsh-host-test-home-'))
  process.env.DSH_HOME = isolatedDshHome
})

afterAll(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(isolatedDshHome, { recursive: true, force: true })
})

function createMockHost(services: Record<string, unknown> = {}, registerCommandsService = true) {
  const ctx = new Context()
  const registeredCommands = new Map<string, CommandDefinition>()
  const warnings: string[] = []

  const defaultCommands = {
    register(def: CommandDefinition) {
      registeredCommands.set(def.name, def)
      return () => {
        registeredCommands.delete(def.name)
      }
    },
  }

  const allServices: Record<string, unknown> = {
    ...(registerCommandsService ? { commands: defaultCommands } : {}),
    ...services,
  }

  ctx.provide('commands')
  if (registerCommandsService) {
    ;(ctx as unknown as { commands: unknown }).commands = defaultCommands
  }
  ;(ctx as unknown as { get: (k: string) => unknown }).get = (k: string) => {
    if (k === 'commands') return (ctx as { commands?: unknown }).commands ?? allServices.commands
    return allServices[k]
  }
  ;(ctx as unknown as { logger: (n: string) => { warn(m: string): void } }).logger = () => ({
    warn: (m: string) => warnings.push(m),
  })

  return { ctx, registeredCommands, warnings, allServices, defaultCommands }
}

function createFetchHost(services: Record<string, unknown> = {}) {
  const host = createMockHost(services)
  const routes = new Map<string, (req: Request) => Response | Promise<Response>>()
  host.ctx.provide('connection')
  ;(host.ctx as unknown as { connection: unknown }).connection = {
    fetch: {
      register(r: { path: string; fetch: (req: Request) => Response | Promise<Response> }) {
        routes.set(r.path, r.fetch)
        return () => routes.delete(r.path)
      },
    },
  }
  return { ...host, routes }
}

function createWebHost(services: Record<string, unknown> = {}) {
  const host = createMockHost(services)
  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
  host.ctx.provide('webServer')
  ;(host.ctx as unknown as { webServer: unknown }).webServer = {
    register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }
  if (services.connection !== undefined) {
    host.ctx.provide('connection')
    ;(host.ctx as unknown as { connection: unknown }).connection = services.connection
  }
  return { ...host, routes }
}

function userMsg(text = 'go'): UserMessage {
  return {
    id: `m-${text}` as MessageId,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' } as unknown as UserMessage['source'],
  }
}

function makeAgent(
  sessionId: string,
  header: Record<string, unknown> = {},
  initialSelection: ModelSelection = {
    provider: 'shugu-cloud',
    model: 'deepseek-v4.1-flash-1017',
    reasoningEffort: 'max' as ReasoningEffortId,
  },
): Agent & { getSelectedModel: () => ModelSelection; setStatus: (s: 'idle' | 'running') => void } {
  const events: SessionEvent[] = [
    { seq: 0 as SessionSeq, time: 1, type: 'system/message', surfaceOp: 'append', data: {} } as unknown as SessionEvent,
    { seq: 1 as SessionSeq, time: 2, type: 'user/message', surfaceOp: 'append', data: {} } as unknown as SessionEvent,
    { seq: 2 as SessionSeq, time: 3, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [] } } } as unknown as SessionEvent,
    { seq: 3 as SessionSeq, time: 4, type: 'user/message', surfaceOp: 'append', data: {} } as unknown as SessionEvent,
  ]
  const session = {
    id: sessionId as Session['id'],
    seq: events.length as Session['seq'],
    header: header as unknown as Session['header'],
    surface: {
      nodes: events.map((e) => e.seq),
      systemNodes: [{ seq: 0 as SessionSeq, isEmpty: false }],
      replaceGeneration: 0,
      contentGeneration: 0,
    },
    readEvents: vi.fn().mockResolvedValue(events),
  } as unknown as Session

  let currentSelection: ModelSelection = { ...initialSelection }
  let status: 'idle' | 'running' = 'idle'

  return {
    id: session.id,
    get status() {
      return status
    },
    setStatus(next: 'idle' | 'running') {
      status = next
    },
    getSelectedModel() {
      return currentSelection
    },
    options: { provider: initialSelection.provider, model: initialSelection.model },
    model: {
      current: () => ({ ...currentSelection }),
      select: vi.fn((sel: Readonly<ModelSelection>) => {
        currentSelection = { ...sel }
      }),
    },
    session,
    cancel: vi.fn(),
  } as unknown as Agent & { getSelectedModel: () => ModelSelection; setStatus: (s: 'idle' | 'running') => void }
}

describe('DSH 0.3 Cordis host integration, scope isolation, AgentModel selection, and HMR lifecycle', () => {
  it('guards resolveCappedEffort against Object.prototype keys and clamps to supported model efforts', () => {
    expect(resolveCappedEffort('__proto__', 'medium')).toBeUndefined()
    expect(resolveCappedEffort('constructor', 'medium')).toBeUndefined()
    expect(resolveCappedEffort('toString', 'low')).toBeUndefined()

    // Model only supports ['off', 'low', 'high'] -> target 'medium' clamps safely to 'low'!
    const clamped = resolveCappedEffort('high', 'medium', [
      { id: 'off' as ReasoningEffortId },
      { id: 'low' as ReasoningEffortId },
      { id: 'high' as ReasoningEffortId },
    ])
    expect(clamped).toBe('low')

    // Model only supports ['high'] -> target 'medium' returns undefined rather than throwing UNSUPPORTED_REASONING_EFFORT
    expect(resolveCappedEffort('high', 'medium', [{ id: 'high' as ReasoningEffortId }])).toBeUndefined()
  })

  it('intercepts tools/post-execute while skipping read, inner PTC calls, { value: undefined }, and slicer errors', async () => {
    const saveText = vi.fn().mockResolvedValue({
      locator: '/tmp/spilled.txt',
      bytes: 1234,
      retrievalHint: 'read /tmp/spilled.txt',
    })
    const { ctx, warnings } = createMockHost({ spillStore: { saveText } })
    const fork = ctx.plugin(governorPlugin, {
      maxToolResultChars: 200,
      toolResultHeadChars: 50,
      toolResultTailChars: 30,
    })
    await Promise.resolve()

    const agent = makeAgent('sess-post')
    const bigResult: ToolExecutionResult = {
      isError: false,
      value: 'ok',
      content: [{ type: 'text', text: 'X'.repeat(500) }],
    }
    const baseExec = {
      name: 'run_code',
      callId: 'c1' as ToolCallId,
      agent,
      signal: new AbortController().signal,
    } as unknown as ToolExecution

    // 1. Top-level run_code -> sliced & spilled while preserving additionalContexts
    const extraCtx = [userMsg('extra')]
    const d1 = await ctx.waterfall('tools/post-execute', baseExec, bigResult, async (): Promise<PostToolDecision> => ({
      kind: 'accept',
      additionalContexts: extraCtx,
    }))
    if (d1.kind === 'accept') {
      expect(d1.additionalContexts).toEqual(extraCtx)
      expect(d1.content?.[0]?.type).toBe('text')
      if (d1.content?.[0]?.type === 'text') expect(d1.content[0].text).toContain('/tmp/spilled.txt')
    }

    // 2. Default 'read' tool -> exempted so file windows & spill reads are never mutilated!
    const dRead = await ctx.waterfall(
      'tools/post-execute',
      { ...baseExec, name: 'read' } as unknown as ToolExecution,
      bigResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    if (dRead.kind === 'accept') expect(dRead.content).toBeUndefined()

    // 3. Nested PTC inner tool call (exec.parent !== undefined) -> skipped so 20 inner calls never thrash disk!
    const dPtc = await ctx.waterfall(
      'tools/post-execute',
      { ...baseExec, parent: baseExec } as unknown as ToolExecution,
      bigResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    if (dPtc.kind === 'accept') expect(dPtc.content).toBeUndefined()

    // 4. { kind: 'accept', value: undefined } -> Object.hasOwn detects 'value' so pipeline never throws TypeError!
    const dValUndef = await ctx.waterfall(
      'tools/post-execute',
      baseExec,
      bigResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept', value: undefined }),
    )
    expect(Object.hasOwn(dValUndef, 'content')).toBe(false)

    // 5. Unexpected throwing block getter -> caught cleanly, returning original decision instead of failing tool call!
    const poisonedContent = [
      {
        type: 'text',
        get text(): string {
          throw new Error('corrupt block')
        },
      },
    ] as unknown as ToolExecutionResult['content']
    const dErr = await ctx.waterfall(
      'tools/post-execute',
      baseExec,
      { isError: false, value: 'ok', content: poisonedContent },
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(dErr).toEqual({ kind: 'accept' })
    expect(warnings.some((w) => w.includes('sliceToolResultContent failed'))).toBe(true)

    await fork.dispose()
  })

  it('skips empty wakes, preserves warnedTurns across LRU eviction & reset, and halts runaway turns', async () => {
    let tokens = 190_000
    const tokenMeter = {
      measure: vi.fn((session: Session) => ({
        totalTokens: tokens,
        nodes: session.surface.nodes.map((s) => ({ seq: s, tokens: tokens / 4 })),
      })),
    }
    const compaction = {
      compactRegion: vi.fn(async () => {
        tokens = 50_000
        return { shadowedTokenCount: 140_000 }
      }),
    }
    const { ctx, registeredCommands, warnings } = createMockHost({ tokenMeter, compaction })
    ctx.plugin(governorPlugin, {
      maxContextTokens: 180_000,
      retainRecentTokens: 48_000,
      warnTurnSteps: 5,
      maxTurnSteps: 8,
      maxTrackedSessions: 8,
    })
    await Promise.resolve()

    const agent = makeAgent('sess-pre')
    const signal = new AbortController().signal
    const modelSelection = { provider: 'shugu-cloud', model: 'deepseek-v4.1-flash-1017' }

    // 1. Empty initial wake (step 1, decision.messages=[]) -> skipped completely without running compaction!
    await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [] as UserMessage[], turn: 1, step: 1, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(compaction.compactRegion).not.toHaveBeenCalled()

    // 2. Emptied continuation round at step === warnTurnSteps (payload.messages=[msg], decision.messages=[]) -> NOT resurrected!
    const emptied = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [userMsg('filtered')], turn: 1, step: 5, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    if (emptied.kind === 'enter') expect(emptied.messages).toHaveLength(0)
    expect(compaction.compactRegion).not.toHaveBeenCalled()

    // 3. Real tool-continuation step 5 (payload.messages=[], decision.messages=[]) -> runs compaction + injects 1 notice
    const s5 = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [] as UserMessage[], turn: 1, step: 5, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(compaction.compactRegion).toHaveBeenCalledTimes(1)
    if (s5.kind === 'enter') expect(s5.messages).toHaveLength(1)

    // 4. Churn 20 other sessions to evict 'sess-pre' from 8-entry LRU AND run /token-guard reset:
    for (let i = 0; i < 20; i += 1) {
      const other = makeAgent(`churn-${i}`)
      ctx.emit('session/event', other.session, { seq: 0 as SessionSeq, time: 1, type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
    }
    const cmd = registeredCommands.get('token-guard')!
    await cmd.handler({
      commandId: 'cmd-rst' as CommandInvocation['commandId'],
      agent,
      rawInput: 'reset',
      attachments: [],
      signal,
    })

    // Step 6 in same turn 1 MUST still remember warnedTurns via WeakMap<Session, number> -> 0 duplicate notices!
    const s6 = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [] as UserMessage[], turn: 1, step: 6, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    if (s6.kind === 'enter') expect(s6.messages).toHaveLength(0)

    // Step 9 (> maxTurnSteps=8) -> circuit breaker cancels with keepInbox: true
    const s9 = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [] as UserMessage[], turn: 1, step: 9, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(s9.kind).toBe('reject')
    expect(agent.cancel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'hook' }), { keepInbox: true })
    expect(warnings.some((w) => w.includes('halted runaway turn'))).toBe(true)
  })

  it('caps reasoningEffort via AgentModel.select() without touching deprecated agent/request, restores on turn/end, and defers /token-guard prune to open turn', async () => {
    const pruneSession = vi.fn(() => ({ charsRemoved: 12_345 }))
    const compactNow = vi.fn<() => Promise<{ shadowedTokenCount: number } | null>>(async () => ({
      shadowedTokenCount: 54_321,
    }))
    const llm = {
      resolveModelInfo: vi.fn(async (_provider: string, model: string) => {
        if (model === 'non-reasoning-chat') return {}
        return {
          reasoning: {
            efforts: [
              { id: 'low' as ReasoningEffortId },
              { id: 'medium' as ReasoningEffortId },
              { id: 'high' as ReasoningEffortId },
              { id: 'max' as ReasoningEffortId },
            ],
            defaultEffort: 'max' as ReasoningEffortId,
          },
        }
      }),
    }
    const tokenMeter = {
      measure: vi.fn(() => ({ totalTokens: 64_000, nodes: [] })),
    }
    // Start WITHOUT commands service to prove ctx.inject(['commands']) deferred loading works!
    const { ctx, registeredCommands, defaultCommands } = createMockHost(
      {
        llm,
        tokenMeter,
        toolResultPruner: { pruneSession },
        compaction: { compactRegion: vi.fn(), compactNow },
      },
      false,
    )
    const scope = ctx.plugin(governorPlugin, {
      subagentReasoningEffort: 'medium',
      stepDownAfterSteps: 3,
      stepDownReasoningEffort: 'high',
    })
    await Promise.resolve()
    expect(registeredCommands.has('token-guard')).toBe(false)

    // Now mount commands service dynamically (simulating late load / HMR)
    ;(ctx as unknown as { commands: unknown }).commands = defaultCommands
    await Promise.resolve()
    expect(registeredCommands.has('token-guard')).toBe(true)

    const signal = new AbortController().signal

    // 1. Subagent with omitted reasoningEffort whose adapter defaultEffort is 'max' -> capped to 'medium' on agent/created!
    const subAgent = makeAgent(
      'sess-sub',
      { origin: 'subagent', delegationDepth: 1 },
      { provider: 'shugu-cloud', model: 'deepseek-v4.1-flash-1017' }, // reasoningEffort omitted -> uses defaultEffort 'max'
    )
    await ctx.serial('agent/created', { agent: subAgent, source: 'startup', signal })
    expect(subAgent.getSelectedModel().reasoningEffort).toBe('medium')

    // 2. Subagent on non-reasoning model -> untouched!
    const chatSub = makeAgent(
      'sess-chat-sub',
      { origin: 'subagent', delegationDepth: 1 },
      { provider: 'shugu-cloud', model: 'non-reasoning-chat' },
    )
    await ctx.serial('agent/created', { agent: chatSub, source: 'startup', signal })
    expect(chatSub.getSelectedModel().reasoningEffort).toBeUndefined()

    // 3. Enforce ReactLoopAgent's DSH 0.3 rule: agent/request MUST NOT mutate fixed reasoningEffort!
    const fixedBeforeReq: LlmCallConfig = {
      provider: 'shugu-cloud',
      model: 'deepseek-v4.1-flash-1017',
      reasoningEffort: 'max' as ReasoningEffortId,
    }
    const afterReq = await ctx.waterfall('agent/request', { agent: subAgent, turn: 1, step: 1, signal }, async () => fixedBeforeReq)
    expect(afterReq.reasoningEffort).toBe('max')

    // 4. Root session step-down at step === 3 via AgentModel.select(), then restored to 'max' on turn/end!
    const rootAgent = makeAgent('sess-root', { delegationDepth: 0 })
    await ctx.serial('agent/created', { agent: rootAgent, source: 'startup', signal })
    expect(rootAgent.getSelectedModel().reasoningEffort).toBe('max')

    await ctx.waterfall(
      'agent/pre-step',
      { agent: rootAgent, messages: [] as UserMessage[], turn: 1, step: 3, signal, modelSelection: rootAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(rootAgent.getSelectedModel().reasoningEffort).toBe('high')

    ctx.emit('session/event', rootAgent.session, {
      seq: 5 as SessionSeq,
      time: 1,
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'completed' } },
    } as unknown as SessionEvent)
    await Promise.resolve()
    expect(rootAgent.getSelectedModel().reasoningEffort).toBe('max')

    // 5. /token-guard prune MUST NOT call pruneSession outside an open turn; it arms it for the next agent/pre-step!
    const cmd = registeredCommands.get('token-guard')!
    const invoke = (rawInput: string) =>
      cmd.handler({
        commandId: 'cmd-1' as CommandInvocation['commandId'],
        agent: rootAgent,
        rawInput,
        attachments: [],
        signal,
      })

    const pr = await invoke('prune')
    expect(pr.kind).toBe('success')
    expect(pruneSession).not.toHaveBeenCalled() // no out-of-turn V4 log corruption!

    // Next open-turn pre-step executes the armed prune even at 64K (< 180K ceiling)!
    await ctx.waterfall(
      'agent/pre-step',
      { agent: rootAgent, messages: [userMsg('hi')], turn: 2, step: 1, signal, modelSelection: rootAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('hi')] }),
    )
    expect(pruneSession).toHaveBeenCalledTimes(1)

    // 6. /token-guard compact rejects while agent is running, succeeds when idle
    rootAgent.setStatus('running')
    const busyCompact = await invoke('compact')
    expect(busyCompact.kind).toBe('error')

    rootAgent.setStatus('idle')
    const idleCompact = await invoke('compact')
    expect(idleCompact).toEqual({ kind: 'success', text: expect.stringContaining('54,321') })

    await scope.dispose()
    expect(registeredCommands.has('token-guard')).toBe(false)
  })

  it('respects @deepseek-ai/dsh-scope isolation when mounted in an agent scope while observing descendants at root', async () => {
    const { ctx, registeredCommands } = createMockHost({})
    const keyA = { agent: 'A' }
    const keyB = { agent: 'B' }
    const scopeA = createScope(ctx, keyA)
    const scopeB = createScope(ctx, keyB)

    // Mount governor ONLY inside scopeA!
    const govFiber = scopeA.ctx.plugin(governorPlugin, {})
    await govFiber.inertia
    await new Promise((resolve) => setTimeout(resolve, 0))

    const agentA = makeAgent('only-A')
    const agentB = makeAgent('sibling-B')

    // Dispatch session/event for B through B's scope carrier -> scopeA's governor MUST NOT record B!
    ;(ctx.emit as (...args: unknown[]) => void)(
      scopeTarget(agentB.session, keyB),
      'session/event',
      agentB.session,
      {
        seq: 1 as SessionSeq,
        time: 1,
        type: 'assistant/message',
        data: { turn: 1, usage: { inputTokens: 9999, outputTokens: 111 } },
      } as unknown as SessionEvent,
    )

    // Dispatch session/event for A through A's scope carrier -> scopeA's governor DOES record A!
    ;(ctx.emit as (...args: unknown[]) => void)(
      scopeTarget(agentA.session, keyA),
      'session/event',
      agentA.session,
      {
        seq: 1 as SessionSeq,
        time: 1,
        type: 'assistant/message',
        data: { turn: 1, usage: { inputTokens: 1234, outputTokens: 56 } },
      } as unknown as SessionEvent,
    )

    const cmd = registeredCommands.get('token-guard')!
    const signal = new AbortController().signal
    const statusB = await cmd.handler({
      commandId: 'c-b' as CommandInvocation['commandId'],
      agent: agentB,
      rawInput: 'status',
      attachments: [],
      signal,
    })
    const statusA = await cmd.handler({
      commandId: 'c-a' as CommandInvocation['commandId'],
      agent: agentA,
      rawInput: 'status',
      attachments: [],
    } as unknown as CommandInvocation)

    if (statusB.kind === 'success') expect(statusB.text).toContain('0 steps')
    if (statusA.kind === 'success') expect(statusA.text).toContain('1 steps')

    await scopeA.dispose()
    await scopeB.dispose()
  })

  it('handles missing optional services, session/event cache-drop warnings, disposal events, and contained errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, registeredCommands, allServices } = createMockHost({
      llm: {
        resolveModelInfo: async () => {
          throw new Error('llm discovery offline')
        },
      },
      compaction: {
        compactRegion: vi.fn(),
        compactNow: vi
          .fn<() => Promise<{ shadowedTokenCount: number } | null>>()
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('compactNow exploded')),
      },
    })
    ;(ctx as unknown as { logger: () => never }).logger = () => {
      throw new Error('broken logger')
    }

    const fork = ctx.plugin(governorPlugin, {
      maxTurnSteps: 2,
      warnTurnSteps: 0,
      stepDownAfterSteps: 1,
      stepDownReasoningEffort: 'high',
    })
    await fork.inertia

    const agent = makeAgent('sess-bare', { delegationDepth: 0 }, { provider: 'shugu-cloud', model: 'm1', reasoningEffort: 'max' as ReasoningEffortId })
    ;(agent.cancel as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('cancel rejected')
    })
    const signal = new AbortController().signal
    const modelSelection = agent.getSelectedModel()

    // Step 1: resolveModelInfo throws -> falls back gracefully to direct rank comparison and steps down max -> high!
    await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [userMsg('1')], turn: 1, step: 1, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('1')] }),
    )
    expect(agent.getSelectedModel().reasoningEffort).toBe('high')

    // Step 3 (> maxTurnSteps=2) with broken logger & throwing cancel -> falls back to console.warn and rejects!
    const res = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [] as UserMessage[], turn: 1, step: 3, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }),
    )
    expect(res).toEqual({ kind: 'reject' })
    expect(warnSpy).toHaveBeenCalled()

    // Exercise session/event branches: turn/start, system/message rewrite + KV cache drop, compaction/prune, compaction/end (error & ok), disposal
    ctx.emit('session/event', agent.session, { seq: 0 as SessionSeq, time: 1, type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, { seq: 1 as SessionSeq, time: 1, type: 'system/message', surfaceOp: 'append', data: {} } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, {
      seq: 2 as SessionSeq,
      time: 1,
      type: 'assistant/message',
      data: { turn: 1, usage: { inputTokens: 2000, cacheReadTokens: 40_000, outputTokens: 100 } },
    } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, {
      seq: 3 as SessionSeq,
      time: 1,
      type: 'system/message',
      surfaceOp: 'append',
      data: { message: { source: { reset: true } } },
    } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, {
      seq: 4 as SessionSeq,
      time: 1,
      type: 'assistant/message',
      data: { turn: 1, usage: { inputTokens: 40_000, cacheReadTokens: 1000, outputTokens: 100 } },
    } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, { seq: 5 as SessionSeq, time: 1, type: 'compaction/prune', data: {} } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, { seq: 6 as SessionSeq, time: 1, type: 'compaction/end', data: { error: 'aborted' } } as unknown as SessionEvent)
    ctx.emit('session/event', agent.session, { seq: 7 as SessionSeq, time: 1, type: 'compaction/end', data: {} } as unknown as SessionEvent)

    const cmd = registeredCommands.get('token-guard')!
    const pErr = await cmd.handler({
      commandId: 'c1' as CommandInvocation['commandId'],
      agent,
      rawInput: 'prune',
      attachments: [],
      signal,
    })
    expect(pErr.kind).toBe('error')

    const cNull = await cmd.handler({
      commandId: 'c-null' as CommandInvocation['commandId'],
      agent,
      rawInput: 'compact',
      attachments: [],
      signal,
    })
    expect(cNull).toEqual({ kind: 'success', text: expect.stringContaining('No compactable') })

    const cErr = await cmd.handler({
      commandId: 'c2' as CommandInvocation['commandId'],
      agent,
      rawInput: 'compact',
      attachments: [],
      signal,
    })
    expect(cErr).toEqual({ kind: 'error', text: expect.stringContaining('compactNow exploded') })

    delete allServices.compaction
    const cMissing = await cmd.handler({
      commandId: 'c-miss' as CommandInvocation['commandId'],
      agent,
      rawInput: 'compact',
      attachments: [],
      signal,
    })
    expect(cMissing.kind).toBe('error')

    const badVerb = await cmd.handler({
      commandId: 'c3' as CommandInvocation['commandId'],
      agent,
      rawInput: 'unknown-verb',
      attachments: [],
      signal,
    })
    expect(badVerb.kind).toBe('error')

    ctx.emit('agent/disposed', { agent })
    ctx.emit('session/disposed', agent.session)

    await fork.dispose()
    expect(registeredCommands.has('token-guard')).toBe(false)

    // Verify enabled: false short-circuits all lifecycle hooks cleanly and rejects /token-guard prune
    const offFork = ctx.plugin(governorPlugin, { enabled: false })
    await offFork.inertia
    const offCmd = registeredCommands.get('token-guard')!
    const offPrune = await offCmd.handler({
      commandId: 'c-off-p' as CommandInvocation['commandId'],
      agent,
      rawInput: 'prune',
      attachments: [],
      signal,
    })
    expect(offPrune).toEqual({ kind: 'error', text: expect.stringContaining('disabled') })
    await ctx.serial('agent/created', { agent, source: 'startup', signal })
    const offTool = await ctx.waterfall(
      'tools/post-execute',
      { name: 'run_code', callId: 'c-off' as ToolCallId, agent, signal } as unknown as ToolExecution,
      { isError: false, value: 'ok', content: [{ type: 'text', text: 'X'.repeat(50_000) }] },
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(offTool).toEqual({ kind: 'accept' })
    const offStep = await ctx.waterfall(
      'agent/pre-step',
      { agent, messages: [userMsg('off')], turn: 1, step: 99, signal, modelSelection },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('off')] }),
    )
    expect(offStep.kind).toBe('enter')
    ctx.emit('session/event', agent.session, { seq: 8 as SessionSeq, time: 1, type: 'turn/start', data: { turn: 2 } } as unknown as SessionEvent)
    await offFork.dispose()

    warnSpy.mockRestore()
  })

  it('restores stepped-down effort without reentrant SessionStore.append throws on both agent/turn-stopping and aborted turn/end', async () => {
    class MemorySessionDataService extends SessionDataService {
      protected async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
        return new ArraySessionData(
          checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'),
          this,
        )
      }
      async open(): Promise<never> {
        throw new Error('not used')
      }
    }

    const ctx = new Context()
    const warnings: string[] = []
    const origLogger = ctx.logger.bind(ctx)
    ;(ctx as unknown as { logger: (n: string) => { warn(m: string): void; error(m: unknown): void } }).logger = (n: string) => {
      const base = origLogger(n)
      return {
        ...base,
        warn: (m: string) => warnings.push(String(m)),
        error: (m: unknown) => warnings.push(String(m)),
      }
    }

    const dataFiber = ctx.plugin(MemorySessionDataService)
    await dataFiber.inertia
    const storeFiber = ctx.plugin(SessionStore)
    await storeFiber.inertia
    const govFiber = ctx.plugin(governorPlugin, {
      stepDownAfterSteps: 2,
      stepDownReasoningEffort: 'high',
    })
    await govFiber.inertia

    const dataSvc = ctx.get('sessionData') as SessionDataService
    const sessions = ctx.get('sessions') as SessionStore
    const rawData = await dataSvc.create(SessionId('real-store-sess'), { delegationDepth: 0 })
    const realSession = sessions.prepare(rawData, { mode: 'create' })
    const detach = sessions.enter(realSession)
    sessions.announce(realSession)

    // Fold modelSelectionProjectionDefinition over real Session events just like dsh-agent-loop!
    let projState = { lastUsed: null, pending: null } as ReturnType<typeof modelSelectionProjectionDefinition.apply>
    ctx.on('session/event', (s, ev) => {
      if (s.id === realSession.id) {
        projState = modelSelectionProjectionDefinition.apply(projState, ev)
      }
    })

    const agentModel = new AgentModel(
      () => projState,
      realSession,
      { provider: 'shugu-cloud', model: 'deepseek-v4.1-flash-1017', reasoningEffort: 'max' as ReasoningEffortId },
    )
    const realAgent = {
      id: realSession.id,
      status: 'running',
      options: { provider: 'shugu-cloud', model: 'deepseek-v4.1-flash-1017', reasoningEffort: 'max' as ReasoningEffortId },
      model: agentModel,
      session: realSession,
      cancel: vi.fn(),
    } as unknown as Agent

    const signal = new AbortController().signal

    // Turn 1: steps down max -> high at step 2, then restores naturally via agent/turn-stopping before turn/end!
    realSession.append('turn/start', { turn: 1 })
    await ctx.waterfall(
      'agent/pre-step',
      { agent: realAgent, messages: [userMsg('t1')], turn: 1, step: 2, signal, modelSelection: agentModel.current()! },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('t1')] }),
    )
    expect(agentModel.current()?.reasoningEffort).toBe('high')

    await ctx.serial('agent/turn-stopping', { agent: realAgent, turn: 1, signal })
    expect(agentModel.current()?.reasoningEffort).toBe('max')
    realSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Turn 2: steps down max -> high at step 2, then aborts (skipping agent/turn-stopping!) -> turn/end microtask restores max with ZERO reentrant append throw!
    realSession.append('turn/start', { turn: 2 })
    await ctx.waterfall(
      'agent/pre-step',
      { agent: realAgent, messages: [userMsg('t2')], turn: 2, step: 2, signal, modelSelection: agentModel.current()! },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('t2')] }),
    )
    expect(agentModel.current()?.reasoningEffort).toBe('high')

    realSession.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    await Promise.resolve()
    expect(agentModel.current()?.reasoningEffort).toBe('max')
    expect(warnings).toEqual([])

    detach()
    await govFiber.dispose()
    await storeFiber.dispose()
    await dataFiber.dispose()
  })

  it('serves /token-guard report [html|json|csv] and authenticated ctx.webServer live BI panel routes', async () => {
    const webRoutes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
    let rejectAuth: { status: number; message: string } | undefined
    const mockWebServer = {
      register(route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) {
        webRoutes.set(route.path, route.handler)
        return () => {
          webRoutes.delete(route.path)
        }
      },
    }
    const mockConn = {
      requestRejection: () => rejectAuth,
    }
    const { ctx, registeredCommands, warnings } = createMockHost({
      connection: mockConn,
    })
    ctx.provide('webServer')
    ;(ctx as unknown as { webServer: unknown }).webServer = mockWebServer
    ctx.provide('connection')
    ;(ctx as unknown as { connection: unknown }).connection = mockConn

    const fork = ctx.plugin(governorPlugin, {})
    await fork.inertia
    await new Promise((r) => setTimeout(r, 0))

    const agent = makeAgent('sess-bi-live')
    const signal = new AbortController().signal
    ctx.emit('session/event', agent.session, {
      seq: 1 as SessionSeq,
      time: Date.now(),
      type: 'assistant/message',
      data: { turn: 1, usage: { inputTokens: 2000, cacheReadTokens: 30_000, outputTokens: 500, totalTokens: 32_500 } },
    } as unknown as SessionEvent)

    // 1. /token-guard report html | json | csv | invalid
    const cmd = registeredCommands.get('token-guard')!
    const rHtml = await cmd.handler({ commandId: 'r1' as CommandInvocation['commandId'], agent, rawInput: 'report', attachments: [], signal })
    expect(rHtml).toEqual({ kind: 'success', text: expect.stringContaining('bi-report.html') })

    const rJson = await cmd.handler({ commandId: 'r2' as CommandInvocation['commandId'], agent, rawInput: 'report json', attachments: [], signal })
    expect(rJson).toEqual({ kind: 'success', text: expect.stringContaining('bi-report.json') })

    const rCsv = await cmd.handler({ commandId: 'r3' as CommandInvocation['commandId'], agent, rawInput: 'report csv', attachments: [], signal })
    expect(rCsv).toEqual({ kind: 'success', text: expect.stringContaining('bi-report.csv') })

    const rBad = await cmd.handler({ commandId: 'r4' as CommandInvocation['commandId'], agent, rawInput: 'report pdf', attachments: [], signal })
    expect(rBad.kind).toBe('error')

    // 2. ctx.webServer live BI routes + auth/method guards
    expect(webRoutes.has('/token-governor')).toBe(true)
    expect(webRoutes.has('/token-governor/api/summary')).toBe(true)
    expect(webRoutes.has('/token-governor/api/export.csv')).toBe(true)

    const callRoute = async (path: string, method = 'GET') => {
      const headers: Record<string, string> = {}
      let body = ''
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => {
          headers[k.toLowerCase()] = v
        },
        end: (chunk?: string) => {
          if (chunk !== undefined) body += chunk
        },
      } as unknown as ServerResponse
      await webRoutes.get(path)!({ method, url: path, headers: {} } as unknown as IncomingMessage, res)
      return { statusCode: res.statusCode, headers, body }
    }

    // Concurrent GET requests coalesce via single-flight + hit 15s TTL cache
    const [htmlRes, jsonRes] = await Promise.all([
      callRoute('/token-governor'),
      callRoute('/token-governor/api/summary'),
    ])
    expect(htmlRes.statusCode).toBe(200)
    expect(htmlRes.headers['x-content-type-options']).toBe('nosniff')
    expect(htmlRes.headers['content-security-policy']).toContain("script-src 'nonce-")
    expect(htmlRes.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(htmlRes.body).toContain('<!DOCTYPE html>')

    expect(jsonRes.statusCode).toBe(200)
    const jsonPayload = JSON.parse(jsonRes.body) as {
      overall: { sessions: number }
      runtimeDiagnostics: RuntimeDiagnosticsView
    }
    expect(jsonPayload.overall.sessions).toBeGreaterThanOrEqual(1)
    expect(jsonPayload.runtimeDiagnostics.storage.mode).toBe('persistent')
    expect(jsonPayload.runtimeDiagnostics.storage.healthy).toBe(true)

    const csvRes = await callRoute('/token-governor/api/export.csv')
    expect(csvRes.statusCode).toBe(200)
    expect(csvRes.body).toContain('sess-bi-live')

    const postRes = await callRoute('/token-governor', 'POST')
    expect(postRes.statusCode).toBe(405)

    // HEAD requests return 200 with empty body
    expect((await callRoute('/token-governor', 'HEAD')).body).toBe('')
    expect((await callRoute('/token-governor/api/summary', 'HEAD')).body).toBe('')
    expect((await callRoute('/token-governor/api/export.csv', 'HEAD')).body).toBe('')

    rejectAuth = { status: 401, message: 'Auth required' }
    const unauthRes = await callRoute('/token-governor/api/summary')
    expect(unauthRes.statusCode).toBe(401)

    ;(rejectAuth as unknown) = { status: 401 }
    expect((await callRoute('/token-governor/api/summary')).body).toBe('Unauthorized')

    ;(rejectAuth as unknown) = 403
    const forbiddenRes = await callRoute('/token-governor')
    expect(forbiddenRes.statusCode).toBe(403)

    // Fail-closed 403 (loopback guard) when connection service lacks requestRejection and peer is missing
    ;(mockConn as { requestRejection?: unknown }).requestRejection = undefined
    const noAuthRes = await callRoute('/token-governor')
    expect(noAuthRes.statusCode).toBe(403)

    // Restore auth and verify wrapHandler returns 500 cleanly if response header/rendering throws
    mockConn.requestRejection = () => undefined
    const throwingEnd = vi.fn()
    const throwingRes = {
      statusCode: 0,
      headersSent: false,
      setHeader() {
        throw new Error('socket reset')
      },
      end: throwingEnd,
    } as unknown as ServerResponse
    await webRoutes.get('/token-governor')!({
      method: 'GET',
      url: '/token-governor',
      headers: { 'x-request-id': 'trace-broken-socket' },
    } as unknown as IncomingMessage, throwingRes)
    expect(throwingRes.statusCode).toBe(500)
    expect(throwingEnd).toHaveBeenCalledTimes(1)
    expect(JSON.parse(throwingEnd.mock.calls[0]?.[0] as string)).toEqual({
      error: 'Internal Server Error',
      code: 'report_failed',
      requestId: 'trace-broken-socket',
    })
    expect(warnings.some((w) => w.includes('trace-broken-socket') && w.includes('/token-governor') && w.includes('socket reset'))).toBe(true)

    await fork.dispose()
    expect(webRoutes.size).toBe(0)

    // Verify official DSH 0.3 authenticated Fetch route (/api/dsh-token-governor) via ctx.connection.fetch.register
    const { ctx: connCtx } = createMockHost({})
    const fetchRoutes = new Map<string, (req: Request) => Response | Promise<Response>>()
    connCtx.provide('connection')
    ;(connCtx as unknown as { connection: unknown }).connection = {
      fetch: {
        register(r: { path: string; fetch: (req: Request) => Response | Promise<Response> }) {
          fetchRoutes.set(r.path, r.fetch)
          return () => fetchRoutes.delete(r.path)
        },
      },
    }
    const connFork = connCtx.plugin(governorPlugin, { ledgerPath: 'off', dashboardDefaultLocale: 'zh', dashboardPageSize: 15 })
    await connFork.inertia
    const apiHandler = fetchRoutes.get('/api/dsh-token-governor')!
    expect(apiHandler).toBeDefined()
    const apiJsonRes = await apiHandler(new Request('http://localhost/api/dsh-token-governor'))
    expect(apiJsonRes.status).toBe(200)
    const apiJson = (await apiJsonRes.json()) as { uiConfig: { defaultLocale: string; pageSize: number } }
    expect(apiJson.uiConfig).toEqual({ defaultLocale: 'zh', pageSize: 15 })
    const apiCsvRes = await apiHandler(new Request('http://localhost/api/dsh-token-governor?format=csv'))
    expect(apiCsvRes.status).toBe(200)
    expect(await apiCsvRes.text()).toContain('session_id')
    const apiHtmlRes = await apiHandler(new Request('http://localhost/api/dsh-token-governor?format=html'))
    expect(apiHtmlRes.status).toBe(200)
    expect(apiHtmlRes.headers.get('content-security-policy')).toContain('script-src')
    expect(await apiHtmlRes.text()).toContain('<!DOCTYPE html>')
    await connFork.dispose()
    expect(fetchRoutes.size).toBe(0)

    // Verify Desktop Electron loopback fallback when ctx.connection is NOT mounted
    const { ctx: deskCtx } = createMockHost({})
    const deskRoutes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    deskCtx.provide('webServer')
    ;(deskCtx as unknown as { webServer: unknown }).webServer = {
      register(r: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) {
        deskRoutes.set(r.path, r.handler)
        return () => deskRoutes.delete(r.path)
      },
    }
    const deskFork = deskCtx.plugin(governorPlugin, { ledgerPath: 'off' })
    await deskFork.inertia
    const callDesk = async (
      remoteAddress: string | undefined,
      extraHeaders: Record<string, string> = {},
    ) => {
      let statusCode = 0
      let body = ''
      const res = {
        get statusCode() { return statusCode },
        set statusCode(v: number) { statusCode = v },
        headersSent: false,
        setHeader() {},
        end(chunk?: string) { body = chunk ?? '' },
      } as unknown as ServerResponse
      await deskRoutes.get('/token-governor/api/summary')!(
        {
          method: 'HEAD',
          url: '/token-governor/api/summary',
          headers: { host: '127.0.0.1:4321', ...extraHeaders },
          socket: { remoteAddress },
        } as unknown as IncomingMessage,
        res,
      )
      return { statusCode, body }
    }
    expect((await callDesk('127.0.0.1', { origin: 'dsh-app://local' })).statusCode).toBe(200)
    expect((await callDesk('192.168.1.50')).statusCode).toBe(403)
    expect((await callDesk('127.0.0.1', { origin: 'https://evil.example' })).statusCode).toBe(403)
    expect((await callDesk('127.0.0.1', { origin: 'not-a-url' })).statusCode).toBe(403)
    // Reverse-proxy & DNS-rebinding guards
    expect((await callDesk('127.0.0.1', { 'x-forwarded-for': '203.0.113.5' })).statusCode).toBe(403)
    expect((await callDesk('127.0.0.1', { host: 'app.example' })).statusCode).toBe(403)
    expect((await callDesk('127.0.0.1', { host: 'evil.example:4321', origin: 'http://evil.example:4321' })).statusCode).toBe(403)
    expect((await callDesk('127.0.0.1', { 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403)
    await deskFork.dispose()

    // Verify ledgerPath: 'off' disables persistent store cleanly
    const noLedgerFork = ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await noLedgerFork.inertia
    await noLedgerFork.dispose()
  })

  it('tracks spill re-reads and automatically relaxes per-tool inline cap when re-read rate exceeds threshold', async () => {
    let spillSeq = 0
    const saveText = vi.fn(async (input: { suggestedName: string; content: string }) => {
      spillSeq += 1
      return {
        locator: `/tmp/dsh-spill/spill-${spillSeq}-${input.suggestedName}`,
        bytes: input.content.length,
        retrievalHint: 'Use read tool with offset/limit',
      }
    })
    const { ctx, registeredCommands, warnings } = createMockHost({
      spillStore: { saveText },
    })

    const fork = ctx.plugin(governorPlugin, {
      maxToolResultChars: 1000,
      toolResultHeadChars: 300,
      toolResultTailChars: 200,
      adaptiveSpillReReadRate: 0.3,
      ledgerPath: 'off',
    })
    await fork.inertia

    const agent = makeAgent('sess-adaptive')
    const signal = new AbortController().signal

    const runExec = async (size: number) =>
      ctx.waterfall(
        'tools/post-execute',
        { name: 'exec', callId: `c-${size}`, agent, signal } as unknown as ToolExecution,
        { content: [{ type: 'text', text: 'X'.repeat(size) }] } as unknown as ToolExecutionResult,
        async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
      )

    // 3 oversized exec outputs -> all 3 spill
    await runExec(1200)
    await runExec(1200)
    await runExec(1200)
    expect(saveText).toHaveBeenCalledTimes(3)

    // Non-matching / empty / non-string args paths before re-reading spills
    for (const badArgs of [undefined, { path: '/other/file.txt', count: 42 }, 123]) {
      await ctx.waterfall(
        'tools/post-execute',
        { name: 'read', callId: 'r-none', agent, signal, arguments: badArgs } as unknown as ToolExecution,
        { content: [{ type: 'text', text: 'ok' }] } as unknown as ToolExecutionResult,
        async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
      )
    }

    // Model calls exempt 'read' tool using real DSH `arguments` field (including Windows backslashes)
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'r-1', agent, signal, arguments: { path: '\\tmp\\dsh-spill\\spill-1-exec-result.txt' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: 'chunk' }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'r-2', agent, signal, arguments: 'spill-2-exec-result.txt' } as unknown as ToolExecution,
      { content: [{ type: 'text', text: 'chunk' }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )

    expect(warnings.some((w) => w.includes('auto-relaxed inline cap to 1500'))).toBe(true)

    // 4th exec output of 1300 chars (> original 1000, < relaxed 1500) is NO LONGER sliced!
    const fourth = await runExec(1300)
    expect(fourth.kind).toBe('accept')
    expect((fourth as { content?: unknown }).content).toBeUndefined()
    expect(saveText).toHaveBeenCalledTimes(3)

    // /token-guard status reflects quality health metrics (window reset prevents double-jump on same batch)
    const status = await registeredCommands.get('token-guard')!.handler({
      commandId: 'cmd-adapt' as CommandInvocation['commandId'],
      agent,
      rawInput: 'status',
      attachments: [],
      signal,
    })
    expect(status.kind).toBe('success')
    expect((status as { text: string }).text).toContain('2/3 spill re-read(s) (66.7%)')
    expect((status as { text: string }).text).toContain('1 adaptive threshold relaxation(s)')

    await fork.dispose()
  })

  it('slices oversized read tool outputs, deduplicates repeated unmodified reads, and invalidates dedup cache on edit', async () => {
    const saveText = vi.fn(async () => ({ locator: '/tmp/dsh-spill/read-1.txt' }))
    const { ctx } = createMockHost({ spillStore: { saveText } })
    const fork = ctx.plugin(governorPlugin, {
      maxReadToolResultChars: 2_000,
      deduplicateReads: true,
      ledgerPath: 'off',
    })
    await fork.inertia
    await new Promise((r) => setTimeout(r, 0))

    const agent = makeAgent('sess-read-dedup')
    const signal = new AbortController().signal

    // 1. Oversized read (5,000 chars > 2,000 maxReadToolResultChars) is sliced & spilled
    const bigFileText = `<path>C:\\repo\\src\\app.ts</path>\n${'const x = 1;\n'.repeat(400)}`
    const firstRead = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-1', agent, signal, arguments: { path: 'C:\\repo\\src\\app.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: bigFileText }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(firstRead.kind).toBe('accept')
    expect(saveText).toHaveBeenCalledTimes(1)
    const firstText = ((firstRead as { content?: { text?: string }[] }).content?.[0]?.text) ?? ''
    expect(firstText.length).toBeLessThan(bigFileText.length)

    // 2. Identical second read of same file in same session is deduplicated without spilling again
    const secondRead = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-2', agent, signal, arguments: { path: 'C:\\repo\\src\\app.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: bigFileText }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const secondText = ((secondRead as { content?: { text?: string }[] }).content?.[0]?.text) ?? ''
    expect(secondText).toContain('duplicate read collapsed')
    expect(saveText).toHaveBeenCalledTimes(1)

    // 3. Edit to same file invalidates dedup cache -> next read is NOT collapsed as duplicate
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'edit', callId: 'ed-1', agent, signal, arguments: { path: 'C:\\repo\\src\\app.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: 'edited' }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const thirdRead = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-3', agent, signal, arguments: { path: 'C:\\repo\\src\\app.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: bigFileText }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const thirdText = ((thirdRead as { content?: { text?: string }[] }).content?.[0]?.text) ?? ''
    expect(thirdText).not.toContain('duplicate read collapsed')
    expect(saveText).toHaveBeenCalledTimes(2)

    // 4. <path> tag fallback (no arguments object) + offset/limit range key + apply_patch full cache clear
    const taggedFile = `<path>C:\\repo\\src\\tagged.ts</path>\n${'export const y = 2;\n'.repeat(250)}`
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-4', agent, signal } as unknown as ToolExecution,
      { content: [{ type: 'text', text: taggedFile }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const dupTagged = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-5', agent, signal } as unknown as ToolExecution,
      { content: [{ type: 'text', text: taggedFile }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(((dupTagged as { content?: { text?: string }[] }).content?.[0]?.text) ?? '').toContain('duplicate read collapsed')

    // apply_patch clears entire session read cache
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'apply_patch', callId: 'ap-1', agent, signal, arguments: { patch: '***' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: 'patched' }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const afterPatch = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'rd-6', agent, signal, arguments: { path: 'C:\\repo\\src\\tagged.ts', offset: 1, limit: 100 } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: taggedFile }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(((afterPatch as { content?: { text?: string }[] }).content?.[0]?.text) ?? '').not.toContain('duplicate read collapsed')

    await fork.dispose()
  })

  it('enforces subagent step limits, injects anti-thrash nudge on repeated tool failures, records llm/retry, and cooperates cleanly with Token Stride', async () => {
    const saveText = vi.fn(async () => ({ locator: '/tmp/dsh-spill/coop.txt' }))
    const { ctx, registeredCommands } = createMockHost({
      spillStore: { saveText },
      tools: { getAll: () => [{ name: 'stride_read_ref' }, { name: 'stride_telemetry' }] },
    })
    const fork = ctx.plugin(governorPlugin, {
      maxReadToolResultChars: 2_000,
      deduplicateReads: true,
      cooperateWithTokenStride: true,
      subagentWarnTurnSteps: 2,
      subagentMaxTurnSteps: 3,
      ledgerPath: 'off',
    })
    await fork.inertia
    await new Promise((r) => setTimeout(r, 0))

    const subAgent = makeAgent('sess-sub-coop', { origin: 'subagent' })
    const signal = new AbortController().signal

    // 1. Co-op mode with Token Stride: 5,000-char read is NOT deduped or sliced (< 40K safety net)!
    const mediumRead = `<path>C:\\repo\\a.ts</path>\n${'const a = 1;\n'.repeat(400)}`
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'c1', agent: subAgent, signal, arguments: { path: 'C:\\repo\\a.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: mediumRead }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    const secondRead = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'c2', agent: subAgent, signal, arguments: { path: 'C:\\repo\\a.ts' } } as unknown as ToolExecution,
      { content: [{ type: 'text', text: mediumRead }] } as unknown as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect((secondRead as { content?: unknown }).content).toBeUndefined()
    expect(saveText).not.toHaveBeenCalled()

    // 2. Two consecutive edit failures trigger one-time anti-thrash correction nudge in pre-step
    for (const cid of ['e1', 'e2']) {
      await ctx.waterfall(
        'tools/post-execute',
        { name: 'edit', callId: cid, agent: subAgent, signal } as unknown as ToolExecution,
        { content: [{ type: 'text', text: 'Error: old_string was not found' }] } as unknown as ToolExecutionResult,
        async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
      )
    }
    const step2 = await ctx.waterfall(
      'agent/pre-step',
      { agent: subAgent, messages: [userMsg('go')], turn: 1, step: 2, signal, modelSelection: subAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('go')] }),
    )
    expect(step2.kind).toBe('enter')
    if (step2.kind === 'enter') {
      const texts = step2.messages.map((m) => (m.content[0]?.type === 'text' ? m.content[0].text : ''))
      expect(texts.some((t) => t.includes('reached 2') || t.includes('executed 2'))).toBe(true)
      expect(texts.some((t) => t.includes('Tool "edit" failed 2 times'))).toBe(true)
    }

    // 3. Subagent hard step limit (step 4 > subagentMaxTurnSteps=3) rejects turn cleanly
    const step4 = await ctx.waterfall(
      'agent/pre-step',
      { agent: subAgent, messages: [userMsg('go')], turn: 1, step: 4, signal, modelSelection: subAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('go')] }),
    )
    expect(step4.kind).toBe('reject')

    // 4. llm/retry event recorded without throwing & /token-guard prune works via built-in session.append without external toolResultPruner
    ;(ctx.emit as (...args: unknown[]) => void)('session/event', subAgent.session, {
      seq: 9 as SessionSeq,
      time: Date.now(),
      type: 'llm/retry',
      data: { turn: 1, step: 2 },
    } as unknown as SessionEvent)
    ;(subAgent.session as unknown as { append: () => unknown[] }).append = () => []
    const pruneCmdRes = await registeredCommands.get('token-guard')!.handler({
      commandId: 'cmd-builtin-prune' as CommandInvocation['commandId'],
      agent: subAgent,
      rawInput: 'prune',
      attachments: [],
      signal,
    })
    expect(pruneCmdRes.kind).toBe('success')

    // 5. Root session consecutive read-only exploration nudge + stale plan reminder in convergence notice
    const rootAgent = makeAgent('root-deleg-1')
    for (let i = 0; i < 8; i += 1) {
      await ctx.waterfall(
        'tools/post-execute',
        { name: 'read', callId: `r-${i}`, agent: rootAgent, signal } as unknown as ToolExecution,
        { content: [{ type: 'text', text: 'short content' }] } as ToolExecutionResult,
        async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
      )
    }
    const rootStep40 = await ctx.waterfall(
      'agent/pre-step',
      { agent: rootAgent, messages: [userMsg('go')], turn: 1, step: 40, signal, modelSelection: rootAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('go')] }),
    )
    expect(rootStep40.kind).toBe('enter')
    if (rootStep40.kind === 'enter') {
      const texts = rootStep40.messages.map((m) => (m.content[0]?.type === 'text' ? m.content[0].text : ''))
      expect(texts.some((t) => t.includes('8 consecutive read-only exploration steps'))).toBe(true)
      expect(texts.some((t) => t.includes('todo_write / update_goal'))).toBe(true)
    }
    // Emit todo/write and subagent call to exercise reset branches cleanly
    ;(ctx.emit as (...args: unknown[]) => void)('session/event', rootAgent.session, {
      seq: 10 as SessionSeq,
      time: Date.now(),
      type: 'todo/write',
      data: {},
    } as unknown as SessionEvent)
    await ctx.waterfall(
      'tools/post-execute',
      { name: 'subagent', callId: 'sub-1', agent: rootAgent, signal } as unknown as ToolExecution,
      { content: [{ type: 'text', text: 'ok' }] } as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )

    // 6. Cumulative mixed-tool solo root delegation nudge when team/mode is enabled (read + pwsh alternating!)
    const teamRootAgent = makeAgent('root-team-solo-1')
    ;(ctx.emit as (...args: unknown[]) => void)('session/event', teamRootAgent.session, {
      seq: 1 as SessionSeq,
      time: Date.now(),
      type: 'team/mode',
      data: { enabled: true },
    } as unknown as SessionEvent)
    for (let i = 0; i < 15; i += 1) {
      const toolName = i % 2 === 0 ? 'read' : 'pwsh'
      await ctx.waterfall(
        'tools/post-execute',
        { name: toolName, callId: `m-${i}`, agent: teamRootAgent, signal } as unknown as ToolExecution,
        { content: [{ type: 'text', text: 'ok' }] } as ToolExecutionResult,
        async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
      )
    }
    const teamStep12 = await ctx.waterfall(
      'agent/pre-step',
      { agent: teamRootAgent, messages: [userMsg('continue')], turn: 1, step: 12, signal, modelSelection: teamRootAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('continue')] }),
    )
    expect(teamStep12.kind).toBe('enter')
    if (teamStep12.kind === 'enter') {
      const texts = teamStep12.messages.map((m) => (m.content[0]?.type === 'text' ? m.content[0].text : ''))
      expect(texts.some((t) => t.includes('12 steps (15 tool calls) solo') && t.includes('team_task_create'))).toBe(true)
    }

    await fork.dispose()
  })

  it('covers Full-Power intent detection, subagent argument guards, undefined effort capping, isolated agent.ctx resolution, Team-Mode permission prompts, and /token-guard turbo|team', async () => {
    // 1. Unit checks for exported helpers
    expect(detectFullPowerIntent('')).toBeUndefined()
    expect(detectFullPowerIntent('不要满血模式，省点用')).toBeUndefined()
    expect(detectFullPowerIntent('请退出满血模式')).toBe(false)
    expect(detectFullPowerIntent('开启满血模式，不计token消耗')).toBe(true)
    expect(detectFullPowerIntent('普通代码审查问题')).toBeUndefined()

    expect(shouldSuggestTeamMode([])).toBe(false)
    expect(shouldSuggestTeamMode([userMsg('不要团队模式，单代理并行处理')])).toBe(false)
    expect(shouldSuggestTeamMode([userMsg('简单看下 README')])).toBe(false)
    expect(shouldSuggestTeamMode([userMsg('请并行重构这四个插件并逐一运行完整单测、安全检查与对比验收分析报告')])).toBe(true)

    expect(validateSubagentToolArgs({ name: 'read', arguments: { reasoning_effort: 'high' } })).toBeUndefined()
    expect(validateSubagentToolArgs({ name: 'subagent', arguments: null })).toBeUndefined()
    expect(validateSubagentToolArgs({ name: 'subagent', arguments: { reasoning_effort: 'high' } })).toContain('requires both explicit')
    expect(validateSubagentToolArgs({ name: 'subagent_fork', arguments: { model: 'deepseek-reasoner' } })).toContain('explicit `provider`')
    expect(
      validateSubagentToolArgs({
        name: 'subagent',
        arguments: { provider: 'shugu-cloud', model: 'deepseek-v4', reasoning_effort: 'high' },
      }),
    ).toBeUndefined()

    expect(resolveCappedEffort(undefined, 'medium', undefined, true)).toBe('medium')
    expect(resolveCappedEffort(undefined, 'medium', [{ id: 'low' as ReasoningEffortId }, { id: 'medium' as ReasoningEffortId }], true)).toBeUndefined()
    expect(
      resolveCappedEffort(
        undefined,
        'medium',
        [{ id: 'low' as ReasoningEffortId }, { id: 'medium' as ReasoningEffortId }, { id: 'max' as ReasoningEffortId }],
        true,
      ),
    ).toBe('medium')

    const fpStore = getFullPowerStore()
    fpStore.clear()
    for (let i = 0; i < 260; i += 1) {
      setSharedFullPower(`evict-${i}`, true, 'intent')
    }
    expect(fpStore.size).toBe(256)
    setSharedFullPower('cmd-win', true, 'command')
    setSharedFullPower('cmd-win', false, 'intent')
    expect(fpStore.get('cmd-win')?.enabled).toBe(true)
    fpStore.clear()

    // 2. Scoped isolated agent.ctx compaction & subagent @undefined sync capping + tools/pre-execute guard
    const signal = new AbortController().signal
    const { ctx, registeredCommands } = createMockHost({})
    const fork = ctx.plugin(governorPlugin, {
      ledgerPath: 'off',
      maxToolResultChars: 5_000,
      toolResultHeadChars: 2_000,
      toolResultTailChars: 1_000,
      maxReadToolResultChars: 6_000,
      stepDownAfterSteps: 2,
      stepDownReasoningEffort: 'high',
      subagentReasoningEffort: 'medium',
      fullPowerMode: 'auto',
      autoPromptTeamMode: true,
    })
    await Promise.resolve()

    const preDeny = await ctx.waterfall(
      'tools/pre-execute',
      { name: 'subagent', callId: 'pre-bad', arguments: { reasoning_effort: 'high' }, signal } as unknown as ToolExecution,
      async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
    )
    expect(preDeny.kind).toBe('deny')
    const preAllow = await ctx.waterfall(
      'tools/pre-execute',
      { name: 'subagent', callId: 'pre-ok', arguments: { prompt: 'do sub task' }, signal } as unknown as ToolExecution,
      async (): Promise<PreToolDecision> => ({ kind: 'allow' }),
    )
    expect(preAllow.kind).toBe('allow')

    const pruneSession = vi.fn().mockReturnValue({ charsRemoved: 1200 })
    const compactRegion = vi.fn().mockResolvedValue({ shadowedTokenCount: 20_000 })
    const subAgent = makeAgent(
      'sub-undef-1',
      { origin: 'subagent', delegationDepth: 1 },
      { provider: 'shugu-cloud', model: 'deepseek-v4', reasoningEffort: undefined },
    )
    ;(subAgent as unknown as { ctx: { get: (k: string) => unknown } }).ctx = {
      get(k: string) {
        if (k === 'llm') {
          return {
            resolveModelInfo: vi.fn().mockResolvedValue({
              reasoning: {
                defaultEffort: undefined,
                efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }],
              },
            }),
          }
        }
        if (k === 'tokenMeter') {
          return {
            measure: () => ({
              totalTokens: 150_000,
              nodes: [
                { seq: 0 as SessionSeq, tokens: 10_000 },
                { seq: 1 as SessionSeq, tokens: 60_000 },
                { seq: 2 as SessionSeq, tokens: 60_000 },
                { seq: 3 as SessionSeq, tokens: 20_000 },
              ],
            }),
          }
        }
        if (k === 'toolResultPruner') return { pruneSession }
        if (k === 'compaction') return { compactRegion, compactIfNeeded: vi.fn() }
        return undefined
      },
    }

    await ctx.waterfall(
      'agent/pre-step',
      { agent: subAgent, messages: [userMsg('sub work')], turn: 1, step: 1, signal, modelSelection: subAgent.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('sub work')] }),
    )
    expect(subAgent.getSelectedModel().reasoningEffort).toBe('medium')
    expect(pruneSession).toHaveBeenCalled()
    expect(compactRegion).toHaveBeenCalled()

    // 3. Native userQuestions.ask permission prompt for Team Mode (approve, decline, and NO_PROVIDER error)
    const setEnabledMock = vi.fn().mockResolvedValue(undefined)
    const askMock = vi
      .fn()
      .mockResolvedValueOnce({ answers: [{ id: 'enable_team_mode', selected: ['开启团队模式（知悉高 Token 消耗）'] }] })
      .mockResolvedValueOnce({ answers: [{ id: 'enable_team_mode', selected: ['保持单主代理 + 按需委派（推荐省 Token）'] }] })
      .mockRejectedValueOnce(new Error('NO_PROVIDER'))

    const mountTeamServices = (a: Agent, enabled = false) => {
      ;(a as unknown as { ctx: { get: (k: string) => unknown } }).ctx = {
        get(k: string) {
          if (k === 'agentTeams') return { isEnabled: () => enabled, setEnabled: setEnabledMock }
          if (k === 'userQuestions') return { ask: askMock }
          return undefined
        },
      }
    }

    const complexPrompt = userMsg('请使用多模块并行重构这 4 个插件并同步跑单测和实机对比分析')
    const teamAskApprove = makeAgent('team-ask-approve')
    mountTeamServices(teamAskApprove, false)
    await ctx.waterfall(
      'agent/pre-step',
      { agent: teamAskApprove, messages: [complexPrompt], turn: 1, step: 1, signal, modelSelection: teamAskApprove.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [complexPrompt] }),
    )
    expect(setEnabledMock).toHaveBeenCalledTimes(1)

    const teamAskDecline = makeAgent('team-ask-decline')
    mountTeamServices(teamAskDecline, false)
    await ctx.waterfall(
      'agent/pre-step',
      { agent: teamAskDecline, messages: [complexPrompt], turn: 1, step: 1, signal, modelSelection: teamAskDecline.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [complexPrompt] }),
    )
    expect(setEnabledMock).toHaveBeenCalledTimes(1)

    const teamAskErr = makeAgent('team-ask-err')
    mountTeamServices(teamAskErr, false)
    await ctx.waterfall(
      'agent/pre-step',
      { agent: teamAskErr, messages: [complexPrompt], turn: 1, step: 1, signal, modelSelection: teamAskErr.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [complexPrompt] }),
    )
    expect(askMock).toHaveBeenCalledTimes(3)

    // 4. Full-Power dual channel (v4 user/message intent, step-down skip + restore, read-dedup skip, child high effort, /token-guard turbo & team)
    const rootFp = makeAgent('root-fp-1', {}, { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' as ReasoningEffortId })
    mountTeamServices(rootFp, true)
    // First trigger normal step-down at step 2
    await ctx.waterfall(
      'agent/pre-step',
      { agent: rootFp, messages: [userMsg('先看看这个文件')], turn: 1, step: 2, signal, modelSelection: rootFp.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('先看看这个文件')] }),
    )
    expect(rootFp.getSelectedModel().reasoningEffort).toBe('high')

    // Now v4 user/message flips session to Full-Power -> pre-step restores max effort immediately!
    ;(ctx.emit as (...args: unknown[]) => void)('session/event', rootFp.session, {
      seq: 20 as SessionSeq,
      time: Date.now(),
      type: 'user/message',
      data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '开启满血模式，不计token消耗' }] } },
    } as unknown as SessionEvent)
    expect(fpStore.get('root-fp-1')?.enabled).toBe(true)

    await ctx.waterfall(
      'agent/pre-step',
      { agent: rootFp, messages: [userMsg('go')], turn: 1, step: 3, signal, modelSelection: rootFp.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('go')] }),
    )
    expect(rootFp.getSelectedModel().reasoningEffort).toBe('max')

    // 25KB read passes without truncation or duplicate collapse in Full-Power mode
    const text25k = 'A'.repeat(25_000)
    const read1 = await ctx.waterfall(
      'tools/post-execute',
      { name: 'read', callId: 'fp-r1', agent: rootFp, arguments: { path: 'big.ts' }, signal } as unknown as ToolExecution,
      { content: [{ type: 'text', text: text25k }] } as ToolExecutionResult,
      async (): Promise<PostToolDecision> => ({ kind: 'accept' }),
    )
    expect(read1.kind).toBe('accept')
    if (read1.kind === 'accept') expect(read1.content).toBeUndefined()

    // Child subagent inherits Full-Power -> capped to 'high' instead of 'medium'
    const childFp = makeAgent(
      'child-fp-1',
      { origin: 'subagent', delegationDepth: 1, parentSession: 'root-fp-1' },
      { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' as ReasoningEffortId },
    )
    await (ctx.emit as (...args: unknown[]) => Promise<void>)('agent/created', { agent: childFp, signal })
    expect(childFp.getSelectedModel().reasoningEffort).toBe('high')

    // Slash commands: /token-guard status, turbo [on|off|auto|status|bad], team [status|on|off|bad|unavailable]
    const cmd = registeredCommands.get('token-guard')!
    const runCmd = (rawInput: string, agent: Agent = rootFp) =>
      cmd.handler({ commandId: `c-${rawInput}` as CommandInvocation['commandId'], agent, rawInput, attachments: [], signal })

    expect((await runCmd('status')).text).toContain('FULL-POWER')
    expect((await runCmd('turbo status')).text).toContain('ON')
    expect((await runCmd('turbo off')).text).toContain('DISABLED')
    expect((await runCmd('turbo auto')).text).toContain('cleared')
    expect((await runCmd('turbo on')).text).toContain('ENABLED')
    expect((await runCmd('turbo invalid')).kind).toBe('error')
    expect((await runCmd('team status')).text).toContain('ENABLED')
    expect((await runCmd('team off')).text).toContain('DISABLED')
    expect((await runCmd('team on')).text).toContain('ENABLED')
    expect((await runCmd('team bad')).kind).toBe('error')
    expect((await runCmd('team status', subAgent)).kind).toBe('error')

    ;(ctx.emit as (...args: unknown[]) => void)('session/event', rootFp.session, {
      seq: 21 as SessionSeq,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: '退出满血模式，切回标准' },
    } as unknown as SessionEvent)

    await fork.dispose()
    fpStore.clear()
  })

  it('mirrors fullPowerMode:on and parentSession inheritance into the shared Map and keeps policy fallback on turbo auto', async () => {
    const fpStore = getFullPowerStore()
    fpStore.clear()
    const signal = new AbortController().signal
    const { ctx, registeredCommands } = createMockHost({})
    const fork = ctx.plugin(governorPlugin, {
      ledgerPath: 'off',
      fullPowerMode: 'on',
      autoPromptTeamMode: false,
    })
    await Promise.resolve()
    try {
      const root = makeAgent('fp-policy-root')
      const child = makeAgent('fp-policy-child', {
        origin: 'subagent',
        delegationDepth: 1,
        parentSession: 'fp-policy-root',
      })
      await ctx.serial('agent/created', { agent: root, source: 'startup', signal })
      expect(fpStore.get('fp-policy-root')).toMatchObject({ enabled: true, source: 'config' })
      await ctx.serial('agent/created', { agent: child, source: 'startup', signal })
      expect(fpStore.get('fp-policy-child')).toMatchObject({ enabled: true, source: 'config' })

      const cmd = registeredCommands.get('token-guard')!
      const runCmd = (rawInput: string) =>
        cmd.handler({ commandId: `c-${rawInput}` as CommandInvocation['commandId'], agent: root, rawInput, attachments: [], signal })
      expect((await runCmd('turbo off')).text).toContain('DISABLED')
      expect(fpStore.get('fp-policy-root')).toMatchObject({ enabled: false, source: 'command' })
      // turbo auto clears the command override and falls back to policy=on, writing config state for anchored-preset.
      expect((await runCmd('turbo auto')).text).toContain('cleared')
      expect(fpStore.get('fp-policy-root')).toMatchObject({ enabled: true, source: 'config' })
    } finally {
      await fork.dispose()
      fpStore.clear()
    }
  })

  it('inherits a command-enabled parent into subagent config state and repairs stale derived config on the next pre-step', async () => {
    const fpStore = getFullPowerStore()
    fpStore.clear()
    const signal = new AbortController().signal
    const { ctx, registeredCommands } = createMockHost({})
    const fork = ctx.plugin(governorPlugin, {
      ledgerPath: 'off',
      fullPowerMode: 'auto',
      autoPromptTeamMode: false,
    })
    await Promise.resolve()
    try {
      const root = makeAgent('fp-inherit-root')
      const child = makeAgent('fp-inherit-child', {
        origin: 'subagent',
        delegationDepth: 1,
        parentSession: 'fp-inherit-root',
      })
      await ctx.serial('agent/created', { agent: root, source: 'startup', signal })
      expect(fpStore.get('fp-inherit-root')).toBeUndefined()
      const cmd = registeredCommands.get('token-guard')!
      const runCmd = (rawInput: string, agent: Agent = root) =>
        cmd.handler({ commandId: `c-${rawInput}` as CommandInvocation['commandId'], agent, rawInput, attachments: [], signal })
      await runCmd('turbo on')
      expect(fpStore.get('fp-inherit-root')).toMatchObject({ enabled: true, source: 'command' })
      await ctx.serial('agent/created', { agent: child, source: 'startup', signal })
      expect(fpStore.get('fp-inherit-child')).toMatchObject({ enabled: true, source: 'config' })
      expect(fpStore.get('fp-inherit-root')?.source).toBe('command')

      expect((await runCmd('turbo auto')).text).toContain('cleared')
      expect(fpStore.get('fp-inherit-root')).toMatchObject({ enabled: false, source: 'config' })
      // Pre-step sync corrects the child's stale {enabled:true, source:'config'} derived entry.
      await ctx.waterfall(
        'agent/pre-step',
        { agent: child, messages: [userMsg('sub work')], turn: 1, step: 1, signal, modelSelection: child.getSelectedModel() },
        async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('sub work')] }),
      )
      expect(fpStore.get('fp-inherit-child')).toMatchObject({ enabled: false, source: 'config' })
      const childStatus = await runCmd('status', child)
      expect(childStatus.text).toContain('STANDARD GOVERNED')
      expect(childStatus.text).toContain('110,000 tok')
    } finally {
      await fork.dispose()
      fpStore.clear()
    }
  })

  it('reports the 220,000 tok relaxed ceiling in /token-guard status and writes explicit false/config state on turbo auto', async () => {
    const fpStore = getFullPowerStore()
    fpStore.clear()
    const signal = new AbortController().signal
    const { ctx, registeredCommands } = createMockHost({})
    const fork = ctx.plugin(governorPlugin, { ledgerPath: 'off', fullPowerMode: 'auto', autoPromptTeamMode: false })
    await Promise.resolve()
    try {
      const agent = makeAgent('fp-turbo-ceiling')
      await ctx.serial('agent/created', { agent, source: 'startup', signal })
      const cmd = registeredCommands.get('token-guard')!
      const runCmd = (rawInput: string) =>
        cmd.handler({ commandId: `c-${rawInput}` as CommandInvocation['commandId'], agent, rawInput, attachments: [], signal })
      const defaultStatus = await runCmd('status')
      expect(defaultStatus.text).toContain('180,000 tok')
      expect(defaultStatus.text).toContain('STANDARD GOVERNED')
      expect((await runCmd('turbo on')).text).toContain('ENABLED')
      const fullStatus = await runCmd('status')
      expect(fullStatus.text).toContain('FULL-POWER')
      expect(fullStatus.text).toContain('220,000 tok')
      const autoResult = await runCmd('turbo auto')
      expect(autoResult.text).toContain('cleared')
      expect(fpStore.get('fp-turbo-ceiling')).toMatchObject({ enabled: false, source: 'config' })
      expect((await runCmd('status')).text).toContain('180,000 tok')
    } finally {
      await fork.dispose()
      fpStore.clear()
    }
  })

  it('independently relaxes the subagent ceiling to 160,000 tok under full power when maxContextTokens is 0', async () => {
    const fpStore = getFullPowerStore()
    fpStore.clear()
    const signal = new AbortController().signal
    const { ctx, registeredCommands } = createMockHost({})
    const fork = ctx.plugin(governorPlugin, {
      ledgerPath: 'off',
      fullPowerMode: 'on',
      maxContextTokens: 0,
      subagentMaxContextTokens: 110_000,
      autoPromptTeamMode: false,
    })
    await Promise.resolve()
    try {
      const child = makeAgent('fp-subagent-ceiling', {
        origin: 'subagent',
        delegationDepth: 1,
        parentSession: 'fp-subagent-ceiling-parent',
      })
      await ctx.serial('agent/created', { agent: child, source: 'startup', signal })
      expect(fpStore.get('fp-subagent-ceiling')).toMatchObject({ enabled: true, source: 'config' })
      const cmd = registeredCommands.get('token-guard')!
      const runCmd = (rawInput: string, agent: Agent) =>
        cmd.handler({ commandId: `c-${rawInput}` as CommandInvocation['commandId'], agent, rawInput, attachments: [], signal })
      const subStatus = await runCmd('status', child)
      expect(subStatus.text).toContain('FULL-POWER')
      expect(subStatus.text).toContain('160,000 tok')
      const root = makeAgent('fp-root-ceiling-disabled')
      const rootStatus = await runCmd('status', root)
      expect(rootStatus.text).toContain('FULL-POWER')
      expect(rootStatus.text).toContain('ceiling disabled')

      const partial = {
        maxContextTokens: 0,
        retainRecentTokens: 48_000,
        subagentMaxContextTokens: 110_000,
      } as unknown as Parameters<typeof resolveEffectiveConfig>[0]
      const relaxed = resolveEffectiveConfig(partial, true)
      expect(relaxed.maxContextTokens).toBe(0)
      expect(relaxed.retainRecentTokens).toBe(48_000)
      expect(relaxed.subagentMaxContextTokens).toBe(160_000)
      expect(resolveEffectiveConfig(partial, false)).toBe(partial)
    } finally {
      await fork.dispose()
      fpStore.clear()
    }
  })

  it('aligns Full-Power exit/entry vocabulary for Chinese and English prompts', () => {
    expect(detectFullPowerIntent('切回省流模式')).toBe(false)
    expect(detectFullPowerIntent('省流模式')).toBe(false)
    expect(detectFullPowerIntent('切回省流')).toBe(false)
    expect(detectFullPowerIntent('省流')).toBe(false)
    expect(detectFullPowerIntent('standard mode')).toBe(false)
    expect(detectFullPowerIntent('fullpower')).toBe(true)
    expect(detectFullPowerIntent('turbo mode')).toBe(true)
    // Existing negation / enable / disable semantics remain intact.
    expect(detectFullPowerIntent('不要满血模式，省点用')).toBeUndefined()
    expect(detectFullPowerIntent('请退出满血模式')).toBe(false)
    expect(detectFullPowerIntent('开启满血模式，不计token消耗')).toBe(true)
  })

  it('reports isolated agent.ctx services from real probes, keeps observed true sticky, and refreshes on /token-guard', async () => {
    const { ctx, routes, registeredCommands } = createFetchHost({})
    const fork = ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await fork.inertia
    const handler = routes.get('/api/dsh-token-governor')!
    const readDiagnostics = async (): Promise<RuntimeDiagnosticsView> => {
      const res = await handler(new Request('http://localhost/api/dsh-token-governor'))
      expect(res.status).toBe(200)
      return ((await res.json()) as { runtimeDiagnostics: RuntimeDiagnosticsView }).runtimeDiagnostics
    }
    const signal = new AbortController().signal

    // Never observed and root ctx has no services -> all false.
    expect((await readDiagnostics()).services).toEqual({
      tokenMeter: false,
      compaction: false,
      toolResultPruner: false,
      spillStore: false,
    })

    // Root ctx lacks compaction/toolResultPruner; the isolated agent.ctx provides them.
    const scoped = makeAgent('sess-scoped-services')
    ;(scoped as unknown as { ctx: { get: (k: string) => unknown } }).ctx = {
      get(k: string) {
        if (k === 'compaction') return { compactNow: vi.fn() }
        if (k === 'toolResultPruner') return { pruneSession: vi.fn() }
        return undefined
      },
    }
    await ctx.serial('agent/created', { agent: scoped, source: 'startup', signal })
    const scopedServices = (await readDiagnostics()).services
    expect(scopedServices.compaction).toBe(true)
    expect(scopedServices.toolResultPruner).toBe(true)
    expect(scopedServices.tokenMeter).toBe(false)
    expect(scopedServices.spillStore).toBe(false)

    // A later agent without those scoped services must not turn previously observed true values back to false.
    const bare = makeAgent('sess-bare-after-scoped')
    await ctx.waterfall(
      'agent/pre-step',
      { agent: bare, messages: [userMsg('hello')], turn: 1, step: 1, signal, modelSelection: bare.getSelectedModel() },
      async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [userMsg('hello')] }),
    )
    const stickyServices = (await readDiagnostics()).services
    expect(stickyServices.compaction).toBe(true)
    expect(stickyServices.toolResultPruner).toBe(true)

    // /token-guard also refreshes the scoped observation set (tokenMeter + spillStore only on this agent).
    const commandAgent = makeAgent('sess-scoped-command')
    ;(commandAgent as unknown as { ctx: { get: (k: string) => unknown } }).ctx = {
      get(k: string) {
        if (k === 'tokenMeter') return { measure: () => undefined }
        if (k === 'spillStore') return { saveText: vi.fn() }
        return undefined
      },
    }
    const cmd = registeredCommands.get('token-guard')!
    const status = await cmd.handler({
      commandId: 'scoped-status' as CommandInvocation['commandId'],
      agent: commandAgent,
      rawInput: 'status',
      attachments: [],
      signal,
    })
    expect(status.kind).toBe('success')
    expect((await readDiagnostics()).services).toEqual({
      tokenMeter: true,
      compaction: true,
      toolResultPruner: true,
      spillStore: true,
    })
    await fork.dispose()
  })

  it('uses root context services before any agent is observed and reports false when none exist', async () => {
    const { ctx, routes } = createFetchHost({
      tokenMeter: { measure: vi.fn() },
      compaction: { compactNow: vi.fn() },
      toolResultPruner: { pruneSession: vi.fn() },
      spillStore: { saveText: vi.fn() },
    })
    const fork = ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await fork.inertia
    const res = await routes.get('/api/dsh-token-governor')!(new Request('http://localhost/api/dsh-token-governor'))
    expect(res.status).toBe(200)
    const diagnostics = ((await res.json()) as { runtimeDiagnostics: RuntimeDiagnosticsView }).runtimeDiagnostics
    expect(diagnostics.services).toEqual({ tokenMeter: true, compaction: true, toolResultPruner: true, spillStore: true })
    await fork.dispose()
  })

  it('exposes real persistent ledger write health, disabled storage defaults, and cleans up its temp directory', async () => {
    const ledgerDirName = 'ledger-eisdir-target'
    const ledgerDir = join(isolatedDshHome, ledgerDirName)
    mkdirSync(ledgerDir, { recursive: true })
    const { ctx, routes, warnings } = createFetchHost({})
    const fork = ctx.plugin(governorPlugin, { ledgerPath: ledgerDirName })
    try {
      await fork.inertia
      const handler = routes.get('/api/dsh-token-governor')!
      const agent = makeAgent('sess-ledger-eisdir')
      ctx.emit('session/event', agent.session, {
        seq: 1 as SessionSeq,
        time: Date.now(),
        type: 'assistant/message',
        data: { turn: 1, usage: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500 } },
      } as unknown as SessionEvent)
      ctx.emit('session/event', agent.session, {
        seq: 2 as SessionSeq,
        time: Date.now(),
        type: 'turn/end',
        data: { turn: 1 },
      } as unknown as SessionEvent)
      const res = await handler(new Request('http://localhost/api/dsh-token-governor'))
      expect(res.status).toBe(200)
      const diagnostics = ((await res.json()) as { runtimeDiagnostics: RuntimeDiagnosticsView }).runtimeDiagnostics
      expect(diagnostics.storage.mode).toBe('persistent')
      expect(diagnostics.storage.healthy).toBe(false)
      expect(diagnostics.storage.writeErrors).toBeGreaterThanOrEqual(1)
      expect(diagnostics.storage.lastErrorCode).toBe('EISDIR')
      expect(typeof diagnostics.storage.lastErrorAt).toBe('number')
      expect(warnings.some((w) => w.includes('failed to persist ledger snapshot'))).toBe(true)
    } finally {
      await fork.dispose()
      rmSync(ledgerDir, { recursive: true, force: true })
    }

    const offHost = createFetchHost({})
    const offFork = offHost.ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    try {
      await offFork.inertia
      const offRes = await offHost.routes.get('/api/dsh-token-governor')!(new Request('http://localhost/api/dsh-token-governor'))
      expect(offRes.status).toBe(200)
      const diagnostics = ((await offRes.json()) as { runtimeDiagnostics: RuntimeDiagnosticsView }).runtimeDiagnostics
      expect(diagnostics.storage).toEqual({
        mode: 'disabled',
        healthy: true,
        pendingSessions: 0,
        writeErrors: 0,
        lastErrorCode: null,
        lastErrorAt: null,
      })
    } finally {
      await offFork.dispose()
    }
  })

  it('validates x-request-id, echoes valid ids, and replaces malicious ids with UUIDs on web and fetch routes', async () => {
    const UUID_INPUTS: unknown[] = [
      undefined,
      null,
      '',
      'A'.repeat(65),
      'has space',
      'trace\r\nInjected: yes',
      'bad/slash',
      ['trace-abc'],
      123,
      {},
      '中文',
    ]
    expect(resolveRequestId('trace-abc_123.ok')).toBe('trace-abc_123.ok')
    expect(resolveRequestId('A'.repeat(64))).toBe('A'.repeat(64))
    for (const raw of UUID_INPUTS) {
      const resolved = resolveRequestId(raw)
      expect(resolved).toMatch(UUID_RE)
      expect(resolved).not.toBe(raw)
    }

    const web = createWebHost({ connection: { requestRejection: () => undefined } })
    const webFork = web.ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await webFork.inertia
    const callRoute = async (path: string, method: string, requestId?: string) => {
      const headers: Record<string, string> = {}
      let body = ''
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => {
          headers[k.toLowerCase()] = v
        },
        end: (chunk?: string) => {
          if (chunk !== undefined) body += chunk
        },
      } as unknown as ServerResponse
      const requestHeaders = requestId === undefined ? {} : { 'x-request-id': requestId }
      await web.routes.get(path)!({ method, url: path, headers: requestHeaders } as unknown as IncomingMessage, res)
      return { statusCode: res.statusCode, headers, body }
    }
    const validId = 'trace-abc_123.ok'
    const summaryWithId = await callRoute('/token-governor/api/summary', 'GET', validId)
    expect(summaryWithId.statusCode).toBe(200)
    expect(summaryWithId.headers['x-request-id']).toBe(validId)
    expect(summaryWithId.headers['cache-control']).toBe('no-store')
    expect(summaryWithId.headers['x-content-type-options']).toBe('nosniff')
    expect(JSON.parse(summaryWithId.body).runtimeDiagnostics.storage.mode).toBe('disabled')
    const htmlWithId = await callRoute('/token-governor', 'GET', validId)
    expect(htmlWithId.headers['x-request-id']).toBe(validId)
    expect(htmlWithId.headers['content-security-policy']).toContain("script-src 'nonce-")
    const csvWithId = await callRoute('/token-governor/api/export.csv', 'GET', validId)
    expect(csvWithId.headers['x-request-id']).toBe(validId)
    expect(csvWithId.headers['content-disposition']).toContain('dsh-token-governor-bi.csv')
    const headWithId = await callRoute('/token-governor/api/summary', 'HEAD', 'trace-head')
    expect(headWithId.statusCode).toBe(200)
    expect(headWithId.body).toBe('')
    expect(headWithId.headers['x-request-id']).toBe('trace-head')
    const postWithId = await callRoute('/token-governor', 'POST', 'trace-post')
    expect(postWithId.statusCode).toBe(405)
    expect(postWithId.headers['x-request-id']).toBe('trace-post')
    for (const evil of ['trace\r\nInjected: yes', 'x'.repeat(65), 'has space', 'bad/slash', '']) {
      const res = await callRoute('/token-governor/api/summary', 'GET', evil)
      expect(res.statusCode).toBe(200)
      expect(res.headers['x-request-id']).not.toBe(evil)
      expect(res.headers['x-request-id']).toMatch(UUID_RE)
    }
    await webFork.dispose()

    const fetchHost = createFetchHost({})
    const fetchFork = fetchHost.ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await fetchFork.inertia
    const handler = fetchHost.routes.get('/api/dsh-token-governor')!
    const fetchJson = await handler(new Request('http://localhost/api/dsh-token-governor', { headers: { 'x-request-id': validId } }))
    expect(fetchJson.status).toBe(200)
    expect(fetchJson.headers.get('x-request-id')).toBe(validId)
    expect(((await fetchJson.json()) as { runtimeDiagnostics: RuntimeDiagnosticsView }).runtimeDiagnostics.storage.mode).toBe('disabled')
    const fetchHead = await handler(
      new Request('http://localhost/api/dsh-token-governor', { method: 'HEAD', headers: { 'x-request-id': 'trace-fetch-head' } }),
    )
    expect(fetchHead.status).toBe(200)
    expect(fetchHead.headers.get('x-request-id')).toBe('trace-fetch-head')
    expect(await fetchHead.text()).toBe('')
    const fetchEvil = await handler(new Request('http://localhost/api/dsh-token-governor', { headers: { 'x-request-id': 'bad value' } }))
    expect(fetchEvil.status).toBe(200)
    const fetchEcho = fetchEvil.headers.get('x-request-id')!
    expect(fetchEcho).not.toBe('bad value')
    expect(fetchEcho).toMatch(UUID_RE)
    await fetchFork.dispose()
  })

  it('returns correlated report_failed JSON 500s from fetch and web routes with requestId in headers, payload, and warnings', async () => {
    const fetchHost = createFetchHost({})
    const fetchFork = fetchHost.ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await fetchFork.inertia
    const handler = fetchHost.routes.get('/api/dsh-token-governor')!
    vi.mocked(buildBiReport).mockRejectedValueOnce(new Error('fetch boom'))
    const fetchRes = await handler(new Request('http://localhost/api/dsh-token-governor', { headers: { 'x-request-id': 'trace-500.fetch' } }))
    expect(fetchRes.status).toBe(500)
    expect(fetchRes.headers.get('x-request-id')).toBe('trace-500.fetch')
    expect(fetchRes.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(fetchRes.headers.get('cache-control')).toBe('no-store')
    expect(fetchRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await fetchRes.json()).toEqual({
      error: 'Internal Server Error',
      code: 'report_failed',
      requestId: 'trace-500.fetch',
    })
    expect(
      fetchHost.warnings.some(
        (w) => w.includes('trace-500.fetch') && w.includes('/api/dsh-token-governor') && w.includes('fetch boom'),
      ),
    ).toBe(true)
    // A throwing header read before requestId resolution still yields a correlated JSON 500 with a generated UUID.
    const badHeaderRes = await handler({
      url: 'http://localhost/api/dsh-token-governor',
      method: 'GET',
      headers: {
        get() {
          throw new Error('header read boom')
        },
      },
    } as unknown as Request)
    expect(badHeaderRes.status).toBe(500)
    const badHeaderId = badHeaderRes.headers.get('x-request-id')!
    expect(badHeaderId).toMatch(UUID_RE)
    expect(await badHeaderRes.json()).toEqual({
      error: 'Internal Server Error',
      code: 'report_failed',
      requestId: badHeaderId,
    })
    expect(fetchHost.warnings.some((w) => w.includes(badHeaderId) && w.includes('header read boom'))).toBe(true)
    await fetchFork.dispose()

    const web = createWebHost({ connection: { requestRejection: () => undefined } })
    const webFork = web.ctx.plugin(governorPlugin, { ledgerPath: 'off' })
    await webFork.inertia
    const callSummary = async (requestId: string) => {
      const headers: Record<string, string> = {}
      let body = ''
      const res = {
        statusCode: 0,
        setHeader: (k: string, v: string) => {
          headers[k.toLowerCase()] = v
        },
        end: (chunk?: string) => {
          if (chunk !== undefined) body += chunk
        },
      } as unknown as ServerResponse
      await web.routes.get('/token-governor/api/summary')!({
        method: 'GET',
        url: '/token-governor/api/summary',
        headers: { 'x-request-id': requestId },
      } as unknown as IncomingMessage, res)
      return { statusCode: res.statusCode, headers, body }
    }
    vi.mocked(buildBiReport).mockRejectedValueOnce(new Error('web boom'))
    const webRes = await callSummary('trace-500.web')
    expect(webRes.statusCode).toBe(500)
    expect(webRes.headers['x-request-id']).toBe('trace-500.web')
    expect(webRes.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(webRes.headers['cache-control']).toBe('no-store')
    expect(webRes.headers['x-content-type-options']).toBe('nosniff')
    expect(JSON.parse(webRes.body)).toEqual({
      error: 'Internal Server Error',
      code: 'report_failed',
      requestId: 'trace-500.web',
    })
    expect(
      web.warnings.some(
        (w) => w.includes('trace-500.web') && w.includes('/token-governor/api/summary') && w.includes('web boom'),
      ),
    ).toBe(true)

    // Malicious request id is replaced by a UUID consistently in both payload and response header.
    vi.mocked(buildBiReport).mockRejectedValueOnce(new Error('web evil'))
    const evilRes = await callSummary('bad value\r\nInjected: yes')
    expect(evilRes.statusCode).toBe(500)
    const evilRequestId = evilRes.headers['x-request-id']!
    expect(evilRequestId).toMatch(UUID_RE)
    expect(JSON.parse(evilRes.body)).toEqual({
      error: 'Internal Server Error',
      code: 'report_failed',
      requestId: evilRequestId,
    })
    // Error-path header/end failures must be tolerated and never rethrown from wrapHandler.
    vi.mocked(buildBiReport).mockRejectedValueOnce(new Error('end boom'))
    const brokenEndRes = {
      statusCode: 0,
      headersSent: false,
      setHeader: vi.fn(),
      end() {
        throw new Error('end broken')
      },
    } as unknown as ServerResponse
    await expect(
      web.routes.get('/token-governor/api/summary')!({
        method: 'GET',
        url: '/token-governor/api/summary',
        headers: { 'x-request-id': 'trace-500.end' },
      } as unknown as IncomingMessage, brokenEndRes),
    ).resolves.toBeUndefined()
    expect(brokenEndRes.statusCode).toBe(500)
    // Once headers are already sent, wrapHandler logs the failure without trying to rewrite the response.
    vi.mocked(buildBiReport).mockRejectedValueOnce(new Error('headers already sent boom'))
    const sentRes = {
      statusCode: 200,
      headersSent: true,
      setHeader: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse
    await expect(
      web.routes.get('/token-governor/api/summary')!({
        method: 'GET',
        url: '/token-governor/api/summary',
        headers: { 'x-request-id': 'trace-500.sent' },
      } as unknown as IncomingMessage, sentRes),
    ).resolves.toBeUndefined()
    expect(sentRes.statusCode).toBe(200)
    expect(sentRes.end).not.toHaveBeenCalled()
    expect(web.warnings.some((w) => w.includes('trace-500.sent') && w.includes('headers already sent boom'))).toBe(true)
    await webFork.dispose()
  })
})
