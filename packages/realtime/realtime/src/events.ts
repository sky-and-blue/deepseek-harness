/**
 * Additive `voice/*` extension to `SessionEventMap` for the realtime voice conversation
 * capability. The events are required-on-read members of the map: the generated
 * `KNOWN_SESSION_EVENT_TYPES` set regenerates from the merged map, and a reader that
 * lacks `dsh-realtime` refuses a log containing them instead of silently dropping
 * evidence (the [fail-closed vocabulary
 * rule](../../../../.agents/notes/implemented/simplification/2026-08-25-fail-closed-session-event-vocabulary.md)).
 *
 * These events are NOT surface events: the bridge tool (`tool-voice`) is the single
 * writer of `user/message` for voice and the only place where voice evidence becomes
 * model-visible input. The `voice/*` family carries transport evidence — audio references,
 * timestamps, transcript deltas — alongside the surface event the loop already commits.
 * See `.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md`.
 *
 * @module @deepseek-ai/dsh-realtime/events
 */

export type { VoiceAudioRef } from './index.ts'
import type { VoiceAudioRef } from './index.ts'

/**
 * Mode in which the realtime voice session ran. Mirrors `RealtimeSessionMode` from
 * `./types.ts`; redeclared here to keep this module a pure types-only declaration
 * (events.ts imports nothing from the Service Definition surface so the events can be
 * referenced by tests and snapshots without depending on the registry class).
 */
export type VoiceSessionMode = 'realtime' | 'push-to-talk'

/**
 * Why the realtime voice session ended. The bridge tool forwards this verbatim into
 * `voice/session-end`.
 */
export type VoiceSessionEndReason = 'user-stop' | 'idle' | 'barge-in' | 'error'

/**
 * User role transcription. The user spoke for `tStartMs..tEndMs` and the ASR produced
 * `transcript`; the captured audio bytes live at `audioRef` (a branded `AttachmentId`).
 *
 * `partial: false` is required on this event — interim deltas ride on `voice/user-chunk`.
 * The bridge tool appends `voice/user-turn` and `user/message` in the same
 * `Session.append` call so a crash between them cannot strand a voice event without its
 * surface counterpart.
 */
export interface VoiceUserTurnEvent {
  readonly audioRef: VoiceAudioRef
  readonly transcript: string
  readonly tStartMs: number
  /** Optional: providers that emit a finalized transcript before the audio capture
   * is fully flushed may omit this; replays with it absent render the transcript
   * at `tStartMs` only. */
  readonly tEndMs?: number
}

/**
 * Interim user-role transcript delta. `partial: true` records the ASR stream at one
 * moment; the finalized `voice/user-turn` carries the audio bytes and the canonical
 * transcript. Voice `partial: true` deltas do NOT cause `user/message` to be appended;
 * only the finalized `voice/user-turn` triggers the bridge.
 */
export interface VoiceUserChunkEvent {
  readonly text: string
  readonly tStartMs: number
}

/**
 * TTS delta for one assistant reply. `partial: true` deltas stream while the provider
 * is synthesizing; the final `voice/assistant-message` carries the durable
 * `audioRef` and `interrupted` flag. These events are evidence, not model-visible —
 * the loop already commits `assistant/message` from the agent's text reply and the
 * bridge never translates `voice/assistant-chunk` into `assistant/chunk`.
 */
export interface VoiceAssistantChunkEvent {
  readonly text?: string
  readonly audioRef?: VoiceAudioRef
  readonly partial: boolean
  readonly tStartMs: number
}

/**
 * Durable counterpart of the agent's text reply. The provider finalized TTS for the
 * given text reply, the synthesized audio lives at `audioRef`, and `interrupted: true`
 * marks a reply whose TTS was cut short by a barge-in (the next event is
 * `voice/user-interrupt`).
 */
export interface VoiceAssistantMessageEvent {
  readonly audioRef: VoiceAudioRef
  readonly text: string
  readonly tStartMs: number
  readonly tEndMs: number
  readonly interrupted?: boolean
}

/**
 * Barge-in marker: the user started speaking while the agent was still synthesizing.
 * The bridge tool calls `agent.cancel({ kind: 'voice-barge-in' })` and the next event
 * is a `voice/assistant-message` (closing the truncated reply) followed by
 * `voice/user-turn` (the interrupting utterance). `resolvedAssistantMessageSeq`
 * names the seq of the `voice/assistant-message` that was being synthesized when
 * interruption fired, so a replay can render TTS audio up to the interrupt point.
 */
export interface VoiceUserInterruptEvent {
  readonly atMs: number
  readonly resolvedAssistantMessageSeq?: number
}

/**
 * Bracket open: a realtime voice session began on the named provider and mode. Pair
 * with `voice/session-end`. A new `voice/session-start` for the same agent without an
 * intervening `voice/session-end` is treated as a forced restart; the previous session's
 * evidence stays in the log and a synthetic `voice/session-end` lands at the start of
 * the new session.
 */
export interface VoiceSessionStartEvent {
  readonly provider: string
  readonly mode: VoiceSessionMode
  readonly sampleRate?: number
}

/**
 * Bracket close: the realtime voice session ended. `reason: 'barge-in'` records a
 * forced close because the user spoke; `'idle'` records the auto-close after
 * `args.duration_limit_s` of no activity; `'error'` records a transport / provider
 * failure and carries a stable `code` from `RealtimeErrorCode`.
 */
export interface VoiceSessionEndEvent {
  readonly reason: VoiceSessionEndReason
  readonly durationMs: number
  readonly code?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Bracket open: realtime voice session began. */
    'voice/session-start': VoiceSessionStartEvent
    /** Bracket close: realtime voice session ended. */
    'voice/session-end': VoiceSessionEndEvent
    /** Interim ASR delta while the user is still speaking. */
    'voice/user-chunk': VoiceUserChunkEvent
    /** Finalized user utterance with the durable audio reference and canonical transcript. */
    'voice/user-turn': VoiceUserTurnEvent
    /** TTS delta for one assistant reply. */
    'voice/assistant-chunk': VoiceAssistantChunkEvent
    /** Durable counterpart of the agent's text reply: synthesized audio and final text. */
    'voice/assistant-message': VoiceAssistantMessageEvent
    /** Barge-in: the user interrupted an in-flight TTS synthesis. */
    'voice/user-interrupt': VoiceUserInterruptEvent
  }
}
