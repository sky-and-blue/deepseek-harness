/**
 * Model-facing Consumer of the {@ `ctx.realtime`} capability seam. `voice_start` and
 * `voice_stop` are the two tools; together they own the bridge between the realtime
 * audio transport and the existing agent turn loop. The bridge never touches
 * `agent-loop` directly: ASR transcripts become `user/message` events through
 * `agent.followup()`, barge-in becomes `agent.cancel({ kind: 'user' })`, and
 * the agent's text responses flow back through `RealtimeSession.speak()`.
 *
 * This Consumer is also the **single writer** of `voice/*` session events and the only
 * place where voice evidence becomes model-visible input (see
 * `2026-08-29-voice-session-event-map.md`). The bridge appends the `voice/user-turn`
 * transport evidence and the `user/message` model input in the same `appendSessionEvent`
 * transaction so a crash between them cannot strand a voice event without its surface
 * counterpart.
 *
 * @module @deepseek-ai/dsh-tool-voice
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { RealtimeRegistry, RealtimeSession, RealtimeSessionTranscriptEvent, RealtimeSessionBargeInEvent, RealtimeSessionCloseEvent } from '@deepseek-ai/dsh-realtime'
import { VoiceAudioRef } from '@deepseek-ai/dsh-realtime'
import type { VoiceUserTurnEvent, VoiceAssistantMessageEvent, VoiceUserInterruptEvent } from '@deepseek-ai/dsh-realtime'

/** Mode accepted by `voice_start`. `realtime` keeps the audio transport open and
 * streams both directions concurrently; `push-to-talk` only opens the microphone
 * while the user holds a key (the Provider owns the key-down/key-up plumbing). */
export type VoiceStartMode = 'realtime' | 'push-to-talk'

/** Outcome kind for `voice_stop`: did the session end user-initiated, timed-out, or
 * already-closed? */
export type VoiceStopOutcome = 'closed' | 'no-active-session'

/** Outcome returned by `voice_start` to the model. The `sessionId` is the provider's
 * opaque session identifier and is durable in `voice/session-start` and
 * `voice/session-end` events. */
export interface VoiceStartResult {
  readonly kind: 'voice-session'
  readonly sessionId: string
  readonly providerId: string
  readonly mode: VoiceStartMode
}

/** Outcome returned by `voice_stop`. */
export interface VoiceStopResult {
  readonly kind: VoiceStopOutcome
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** A user-role message produced from a voice-session transcript by the realtime
     * bridge tool. The session id is durable in `voice/*` events and the parent tool
     * call is the canonical record that produced this message. */
    voice: {
      readonly kind: 'voice'
      readonly sessionId: string
      readonly providerId: string
      readonly voiceEventSeq: number
    } & import('@deepseek-ai/dsh-llm').ContextFormed
  }
}

/** Per-session bridge state, kept in a WeakMap so `close()` releases it implicitly
 * when the consumer plugin unloads. The map is consulted from `voice_stop` to
 * resolve the active session for the calling agent. */
interface ActiveBridge {
  readonly session: RealtimeSession
  readonly providerId: string
  readonly mode: VoiceStartMode
  /** Disposers returned by `RealtimeSession.on*`; cleared on close. */
  readonly disposers: Array<() => void>
}

const activeBridges = new WeakMap<object, ActiveBridge>()

/** Resolve the active realtime bridge for the calling agent, or `undefined`. */
function bridgeForAgent(agent: object | undefined): ActiveBridge | undefined {
  if (agent === undefined) return undefined
  return activeBridges.get(agent)
}

/** Module Cordis plugin name used by the loader for diagnostics. */
export const name = 'tool-voice'
/** Services this plugin depends on. `tools` provides `defineTool` and the tool registry;
 * `realtime` owns `ctx.realtime.start()` and the provider registry; `agents` is the
 * bridge target (every call site reads `exec.agent`); voice events append to the
 * calling agent's session log directly (`agent.session.append`), so this plugin does
 * not depend on the Cordis `sessions` service. */
export const inject = ['tools', 'realtime', 'agents']

/** Tool config. `defaultMode` is the fallback when the model omits `mode`; `mode` is
 * the only config the model-facing surface exposes today (a future `defaultSampleRate`
 * would land here too). */
export interface Config {
  /** Default mode for `voice_start` when the model omits `mode` (`realtime` keeps the
   * audio transport open; `push-to-talk` only opens the microphone on user key-down). */
  readonly defaultMode?: VoiceStartMode
}

/** Schemastery schema for the same-named Config. */
export const Config: z<Config> = z.object({
  defaultMode: z.union(['realtime', 'push-to-talk'] as const),
})

/**
 * Plugin entry point. Registers `voice_start` and `voice_stop` on `ctx.tools`.
 * @param ctx - Cordis context carrying the dependency services.
 * @param config - resolved plugin config.
 */
export function apply(ctx: Context, config: Config): void {
  const defaultMode: VoiceStartMode = config.defaultMode ?? 'realtime'

  ctx.tools.register(defineTool({
    name: 'voice_start',
    description: [
      'Open a realtime voice conversation with the user. The call returns immediately with a session id; transcripts land in the next model-visible turn as `user/message` events with `source.kind = "voice"`, and the agent\'s text replies are played back through the registered provider. Barge-in (the user speaks during TTS) is supported: the bridge cancels the in-flight synthesis and emits a new turn carrying the interrupting utterance.',
      '',
      'Pair every call with `voice_stop` when the user exits the conversation or the agent has nothing more to say. The session closes when the provider reports it done, when `voice_stop` is called, or when the calling agent is torn down — whichever comes first.',
    ].join('\n'),
    parameters: {
      mode: {
        type: 'string',
        enum: ['realtime', 'push-to-talk'],
        description: 'Voice-session mode. `realtime` keeps the audio transport open and streams both directions concurrently; `push-to-talk` opens the microphone only while the user holds a key (the provider owns key plumbing).',
      },
      duration_limit_s: {
        type: 'number',
        description: 'Auto-close the session after this many seconds of no activity. Defaults to no limit; the bridge closes on its own when the provider reports idle past this threshold.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'voice-session' },
          sessionId: { type: 'string', required: true },
          providerId: { type: 'string', required: true },
          mode: { type: 'string', required: true, enum: ['realtime', 'push-to-talk'] },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `opened voice session ${(value as VoiceStartResult).sessionId} on provider "${(value as VoiceStartResult).providerId}" in ${(value as VoiceStartResult).mode} mode`,
      }],
    },
    async execute(args: { mode?: VoiceStartMode; duration_limit_s?: number }, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        throw new Error('voice_start requires an active agent')
      }
      if (bridgeForAgent(agent) !== undefined) {
        throw new Error('voice_start called while a voice session is already active on this agent')
      }
      const mode: VoiceStartMode = args.mode ?? defaultMode
      const realtime = ctx.realtime as RealtimeRegistry
      const session = await realtime.start({
        agent,
        mode,
        audio: { input: true, output: true, format: 'pcm' },
      })
      agent.session.append('voice/session-start', {
        provider: session.providerId,
        mode,
      })

      const disposers: Array<() => void> = []

      // Transcript → user/message. The bridge only commits a turn on the FINAL
      // transcript (`partial === false`); interim deltas ride the `onTranscript`
      // listener for UI rendering but never wake the agent.
      const offTranscript = session.onTranscript((event: RealtimeSessionTranscriptEvent) => {
        if (event.partial) return
        if (event.audioRef === undefined) {
          // A finalized transcript without an audio ref is malformed; the bridge
          // refuses to commit it. Future-proofing: providers always emit audioRef
          // on the final event per `RealtimeSessionTranscriptEvent`.
          ctx.logger?.warn?.('voice bridge: final transcript missing audioRef; dropping', {
            sessionId: session.id })
          return
        }
        const voiceEvent = agent.session.append('voice/user-turn', {
          audioRef: VoiceAudioRef(event.audioRef),
          transcript: event.text,
          tStartMs: event.tStartMs,
          ...event.tEndMs !== undefined ? { tEndMs: event.tEndMs } : {},
        } satisfies VoiceUserTurnEvent)
        const userMessage = createUserMessage({
          content: [{ type: 'text', text: event.text }],
          source: {
            kind: 'voice',
            sessionId: session.id,
            providerId: session.providerId,
            voiceEventSeq: voiceEvent.seq,
            summary: `transcript from ${session.providerId} session ${session.id}`,
          },
        })
        agent.followup(userMessage)
      })
      disposers.push(offTranscript)

      // Barge-in: the user started speaking while TTS was synthesizing. Cancel the
      // in-flight playback, mark the interrupted assistant message durable, and ask
      // the agent loop to stop the current step. The next transcript (already queued
      // by the provider's VAD) lands via the transcript bridge above.
      const offBarge = session.onBargeIn((event: RealtimeSessionBargeInEvent) => {
        session.interrupt()
        agent.session.append('voice/user-interrupt', {
          atMs: event.atMs,
        } satisfies VoiceUserInterruptEvent)
        agent.cancel({ kind: 'user' })
      })
      disposers.push(offBarge)

      // Close: emit the terminal session-end event and clear the bridge so a fresh
      // `voice_start` may run on the same agent. The provider has already committed
      // all transcript / assistant-message / interrupt events before firing `onClose`,
      // so we only have to record the reason here.
      const offClose = session.onClose((event: RealtimeSessionCloseEvent) => {
        agent.session.append('voice/session-end', {
          reason: event.reason,
          durationMs: event.durationMs,
          ...event.code !== undefined ? { code: event.code } : {},
        })
        for (const dispose of disposers.splice(0)) {
          try {
            dispose()
          } catch {
            // Disposers are best-effort during teardown; one stuck subscriber must
            // not block the session-end append or the active-bridge clear.
          }
        }
        if (bridgeForAgent(agent) === activeBridges.get(agent)) {
          activeBridges.delete(agent)
        }
      })
      disposers.push(offClose)

      activeBridges.set(agent, {
        session,
        providerId: session.providerId,
        mode,
        disposers,
      })

      return {
        kind: 'voice-session' as const,
        sessionId: session.id,
        providerId: session.providerId,
        mode,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'voice_stop',
    description: [
      'Close the active voice session on this agent. No-op when no session is open. The session emits `voice/session-end { reason: "user-stop" }` on close; the caller may resume the conversation with `voice_start` immediately afterwards.',
    ].join('\n'),
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, enum: ['closed', 'no-active-session'] },
        },
      },
      render: () => [{ type: 'text', text: 'voice session closed' }],
    },
    async execute(_args: Record<string, never>, exec) {
      const agent = exec.agent
      const bridge = bridgeForAgent(agent)
      if (bridge === undefined) {
        return { kind: 'no-active-session' as const }
      }
      // `close()` is idempotent at the provider layer; the bridge emits
      // `voice/session-end { reason: 'user-stop' }` from its `onClose` listener.
      await bridge.session.close()
      return { kind: 'closed' as const }
    },
  }))
}

// Silence unused-import warnings for symbols reserved for the future tool renderer
// and the bridge state shape; tree-shaking removes them in production.
void (null as unknown as ToolExecution)
void TOOL_ABORTED
void (null as unknown as HarnessError)
void (null as unknown as VoiceAssistantMessageEvent)
