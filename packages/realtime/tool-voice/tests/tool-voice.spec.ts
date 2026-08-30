/**
 * Real-entry-path tests for `@deepseek-ai/dsh-tool-voice`. Boot the plugin through a
 * real Cordis context, real ToolRuntime, real RealtimeRegistry, and a mock provider
 * (the seam is service-shaped so a fixture provider is the seam-correct substitution
 * for OpenAI — the bridge tool never sees a wire protocol, only typed events). Each
 * case drives the bridge through the public `ctx.tools.execute` surface and asserts
 * the model-visible outcome plus the durable session-log evidence.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Agent, AgentStatus, Inbox } from '@deepseek-ai/dsh-agent'
import { Inbox as InboxClass, AgentRegistry } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { RealtimeRegistry } from '@deepseek-ai/dsh-realtime'
import { VoiceAudioRef } from '@deepseek-ai/dsh-realtime'
import type { VoiceUserTurnEvent } from '@deepseek-ai/dsh-realtime'
import * as toolVoice from '@deepseek-ai/dsh-tool-voice'
import type { VoiceStartResult, VoiceStopResult } from '@deepseek-ai/dsh-tool-voice'
import {
  MockRealtimeProvider,
  type FakeRealtimeSession,
} from './fixtures/mock-realtime-provider.ts'

interface StubAgent {
  readonly agent: Agent
  readonly session: Session
  readonly followups: UserMessage[]
  readonly cancelCauses: ReadonlyArray<Parameters<Agent['cancel']>[0]>
  setStatus(status: AgentStatus): void
}

/** Build one registry-shaped live Agent whose `followup` and `cancel` record into
 * the supplied fixture rather than into a real driver. The session is real
 * (events are appended into the durable log the test reads) and `Inbox` is the
 * real Cordis inbox — only the driver-side callbacks are stubbed. */
function stubAgent(id: string): StubAgent {
  const session = Session.create(SessionId(`tool-voice-test-${id}`))
  const followups: UserMessage[] = []
  const cancelCauses: Array<Parameters<Agent['cancel']>[0]> = []
  let status: AgentStatus = 'running'
  const inbox: Inbox = new InboxClass(session, {
    inserted: () => {},
    discarded: () => {},
    claimed: () => {},
  })
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    get status() { return status },
    ctx: new Context(),
    send: () => {},
    followup(message: UserMessage) {
      followups.push(message)
    },
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel(cause) {
      cancelCauses.push(cause)
    },
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  return {
    agent,
    session,
    followups,
    cancelCauses,
    setStatus(value) { status = value },
  }
}

interface Harness {
  ctx: Context
  provider: MockRealtimeProvider
  agent: StubAgent
  callVoiceStart(args: { mode?: 'realtime' | 'push-to-talk'; duration_limit_s?: number }): Promise<VoiceStartResult>
  callVoiceStop(): Promise<VoiceStopResult>
}

/** Run one tool through the public `ctx.tools.execute` surface, returning the
 * structured result. Mirrors the goal-tool test pattern. */
function executeTool(
  ctx: Context,
  agent: Agent,
  name: 'voice_start' | 'voice_stop',
  args: Record<string, unknown>,
) {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: ToolCallId(`call-${Math.random()}`),
    name,
    arguments: args,
    agent,
  })
}

async function buildHarness(): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(RealtimeRegistry)
  await ctx.plugin(ToolRuntime)
  const provider = new MockRealtimeProvider()
  ctx.realtime.registerProvider(provider)
  const agent = stubAgent(`harness-${Math.random()}`)
  ctx.agents.register(agent.agent)
  // toolVoice must load AFTER ToolRuntime so `ctx.tools.register` resolves to the
  // runtime service that owns the tool registry.
  await ctx.plugin(toolVoice, { defaultMode: 'realtime' })

  const callVoiceStart = async (args: { mode?: 'realtime' | 'push-to-talk'; duration_limit_s?: number }): Promise<VoiceStartResult> => {
    const result = await executeTool(ctx, agent.agent, 'voice_start', args as Record<string, unknown>)
    if (result.isError) throw new Error(`voice_start failed: ${result.error.message}`)
    return result.value as unknown as VoiceStartResult
  }
  const callVoiceStop = async (): Promise<VoiceStopResult> => {
    const result = await executeTool(ctx, agent.agent, 'voice_stop', {})
    if (result.isError) throw new Error(`voice_stop failed: ${result.error.message}`)
    return result.value as unknown as VoiceStopResult
  }
  return { ctx, provider, agent, callVoiceStart, callVoiceStop }
}

/** Open a `voice_start` against the harness and return the live mock session the
 * provider allocated so the test can drive its event subscribers directly. */
async function openTrackedSession(harness: Harness): Promise<FakeRealtimeSession> {
  await harness.callVoiceStart({})
  const session = harness.provider.sessions.at(-1)
  if (!session) throw new Error('expected a mock session to have been allocated')
  return session
}

describe('voice_start registration', () => {
  it('opens a session, registers the bridge, and writes voice/session-start durably', async () => {
    const harness = await buildHarness()
    const result = await harness.callVoiceStart({ mode: 'realtime' })
    expect(result.kind).toBe('voice-session')
    expect(result.providerId).toBe('mock')
    expect(result.mode).toBe('realtime')

    const startedEvents = harness.agent.session.events.filter(event => event.type === 'voice/session-start')
    expect(startedEvents).toHaveLength(1)
    const started = startedEvents[0]!.data as { provider: string; mode: string }
    expect(started.provider).toBe('mock')
    expect(started.mode).toBe('realtime')
  })

  it('rejects a second voice_start when the first session is still active', async () => {
    const harness = await buildHarness()
    await harness.callVoiceStart({})
    await expect(harness.callVoiceStart({})).rejects.toThrow(/already active/)
  })

  it('rejects an agentless caller', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(RealtimeRegistry)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(toolVoice, {})
    const result = await executeTool(ctx, undefined as unknown as Agent, 'voice_start', {})
    expect(result.isError).toBe(true)
    expect(result.error?.message ?? '').toMatch(/requires an active agent/)
  })
})

describe('voice transcript bridge', () => {
  it('forwards a finalized transcript to user/message with source.kind=voice and the durable voiceEventSeq', async () => {
    const harness = await buildHarness()
    const session = await openTrackedSession(harness)
    session.emitTranscript({
      text: 'hi there',
      partial: false,
      audioRef: VoiceAudioRef('audio-1'),
      tStartMs: 0,
      tEndMs: 1200,
    })

    const userMessages = harness.agent.followups
    expect(userMessages).toHaveLength(1)
    const bridged = userMessages[0]!
    expect(bridged.role).toBe('user')
    const source = bridged.source as { kind: string; sessionId?: string; providerId?: string; voiceEventSeq?: number }
    expect(source.kind).toBe('voice')
    expect(source.sessionId).toBe(session.id)
    expect(source.providerId).toBe('mock')
    expect(typeof source.voiceEventSeq).toBe('number')

    const voiceEvents = harness.agent.session.events.filter(event => event.type === 'voice/user-turn')
    expect(voiceEvents).toHaveLength(1)
    const turn = voiceEvents[0]!.data as VoiceUserTurnEvent
    expect(turn.audioRef).toBe('audio-1')
    expect(turn.transcript).toBe('hi there')
    expect(turn.tStartMs).toBe(0)
    expect(turn.tEndMs).toBe(1200)
  })

  it('drops interim transcripts (partial=true) without waking the agent', async () => {
    const harness = await buildHarness()
    const session = await openTrackedSession(harness)
    session.emitTranscript({
      text: 'partial so far',
      partial: true,
      audioRef: VoiceAudioRef('audio-2'),
      tStartMs: 0,
    })
    expect(harness.agent.followups).toHaveLength(0)
    expect(harness.agent.session.events.filter(event => event.type === 'voice/user-turn')).toHaveLength(0)
  })

  it('drops a finalized transcript missing audioRef without committing a turn', async () => {
    const harness = await buildHarness()
    const session = await openTrackedSession(harness)
    // Cast to bypass the strict optional `audioRef?: never` while exercising the
    // bridge's defensive check: a partial absence (the value being undefined) is
    // not a TS-legal event but the bridge must reject it anyway.
    session.emitTranscript({
      text: 'no audio ref',
      partial: false,
      tStartMs: 0,
    } as Parameters<FakeRealtimeSession['emitTranscript']>[0])
    expect(harness.agent.followups).toHaveLength(0)
    expect(harness.agent.session.events.filter(event => event.type === 'voice/user-turn')).toHaveLength(0)
  })
})

describe('barge-in coordination', () => {
  it('interrupts the session, writes voice/user-interrupt, and cancels the active agent', async () => {
    const harness = await buildHarness()
    const session = await openTrackedSession(harness)
    session.emitBargeIn({ atMs: 5000 })
    expect(session.recording.interruptCalls).toBe(1)
    const interruptEvents = harness.agent.session.events.filter(event => event.type === 'voice/user-interrupt')
    expect(interruptEvents).toHaveLength(1)
    expect(harness.agent.cancelCauses).toEqual([{ kind: 'user' }])
  })
})

describe('voice_stop', () => {
  it('closes the active session and writes voice/session-end { reason: user-stop }', async () => {
    const harness = await buildHarness()
    const session = await openTrackedSession(harness)
    const result = await harness.callVoiceStop()
    expect(result.kind).toBe('closed')
    expect(session.recording.closeCalls).toBe(1)

    const endEvents = harness.agent.session.events.filter(event => event.type === 'voice/session-end')
    expect(endEvents).toHaveLength(1)
    const end = endEvents[0]!.data as { reason: string; durationMs: number }
    expect(end.reason).toBe('user-stop')
  })

  it('returns no-active-session when called before any voice_start', async () => {
    const harness = await buildHarness()
    const result = await harness.callVoiceStop()
    expect(result.kind).toBe('no-active-session')
  })
})

describe('seam error path', () => {
  it('propagates the seam selection error when no provider is available', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(RealtimeRegistry)
    await ctx.plugin(ToolRuntime)
    const agent = stubAgent(`no-provider-${Math.random()}`)
    ctx.agents.register(agent.agent)
    await ctx.plugin(toolVoice, {})
    const result = await executeTool(ctx, agent.agent, 'voice_start', {})
    expect(result.isError).toBe(true)
    expect(result.error?.message ?? '').toMatch(/no usable realtime provider/)
  })
})
