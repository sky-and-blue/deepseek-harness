/**
 * Vocabulary for the realtime voice conversation capability seam (`ctx.realtime`): the
 * provider contract, the session handle, and the typed event vocabulary the bridge tool
 * consumes. Audio bytes never live here — they ride on `ctx.attachments` and are referenced
 * by `VoiceAudioRef` (a branded `AttachmentId`).
 * @module @deepseek-ai/dsh-realtime/types
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { VoiceAudioRef } from './index.ts'

export type { VoiceAudioRef } from './index.ts'

/**
 * Voice-session mode. `realtime` keeps the audio transport open and streams both directions
 * concurrently; `push-to-talk` only opens the microphone while the user holds a key (the
 * Provider owns the key-down/key-up plumbing).
 */
export type RealtimeSessionMode = 'realtime' | 'push-to-talk'

/**
 * Audio transport options the caller hands the Provider. `format` names the codec the
 * Provider speaks on its wire — Providers may downgrade to `pcm` for transport peers that
 * do not negotiate opus. `input` and `output` independently select whether the session
 * captures the microphone / plays synthesized audio.
 */
export interface RealtimeAudioOptions {
  readonly input: boolean
  readonly output: boolean
  /** Codec the browser AudioWorklet (or future WebRTC peer) sends. */
  readonly format: 'pcm' | 'opus'
  /** Sample rate in Hz; providers may downsample to match their model. */
  readonly sampleRate?: 16000 | 24000 | 48000
}

/**
 * Inputs to {@link RealtimeProvider.start}. The Provider never sees the agent's session
 * log directly — the bridge tool owns log writes and feeds the agent's text responses back
 * to {@link RealtimeSession.speak}. `signal` cancels `start()` itself; session lifecycle
 * after `start()` resolves is owned by the returned handle.
 */
export interface RealtimeSessionStartOptions {
  readonly agent: Agent
  readonly mode: RealtimeSessionMode
  readonly audio: RealtimeAudioOptions
  readonly signal?: AbortSignal
}

/**
 * One transcript event the Provider delivers. The provider commits transcripts at the
 * endpoint of one utterance (after `partial: false`); interim `partial: true` events may be
 * delivered while the user is still speaking, for the UI waveform to follow.
 */
export interface RealtimeSessionTranscriptEvent {
  readonly text: string
  readonly partial: boolean
  /**
   * Audio reference for the captured user utterance once it has been fully flushed. Only
   * present on the final event (`partial: false`); absent for interim deltas.
   */
  readonly audioRef?: VoiceAudioRef
  /** Wall-clock offset within the session, in milliseconds. */
  readonly tStartMs: number
  /** Wall-clock offset within the session, in milliseconds; present on the final event. */
  readonly tEndMs?: number
}

/**
 * Barge-in signal: the user started speaking while the agent was still synthesizing. The
 * bridge tool calls `session.interrupt()` and `agent.cancel({ kind: 'voice-barge-in' })`
 * on receipt; the realtime session never cancels the agent directly.
 */
export interface RealtimeSessionBargeInEvent {
  readonly atMs: number
}

/**
 * Provider transport / runtime failure surfaced through the session rather than throwing
 * from `start()` — providers must surface post-start errors through this channel so the
 * bridge tool can append `voice/session-end { reason: 'error', code }` and clean up.
 */
export interface RealtimeSessionErrorEvent {
  readonly error: Error
}

/**
 * The session has closed and will emit no further events. `reason` is the durable record
 * the bridge tool forwards into `voice/session-end`. A `code` is set on `'error'` to match
 * the provider's surfaced `RealtimeSessionErrorEvent`.
 */
export interface RealtimeSessionCloseEvent {
  readonly reason: 'user-stop' | 'idle' | 'barge-in' | 'error'
  readonly durationMs: number
  readonly code?: string
}

/**
 * One realtime provider. Registered with `ctx.realtime.registerProvider`. `id` is a stable
 * string, unique within the registry. `available()` is a cheap local check (key present,
 * config loaded) — it must not make network calls.
 */
export interface RealtimeProvider {
  readonly id: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /**
   * Open a session. Providers that fail post-start must surface errors through
   * {@link RealtimeSession.onError} rather than throwing from `start()` after the transport
   * is open, so the bridge tool can persist `voice/session-end { reason: 'error' }` before
   * teardown.
   */
  start(options: RealtimeSessionStartOptions): Promise<RealtimeSession>
}

/**
 * The realtime voice session handle. Owns lifecycle (`close()`, `interrupt()`, `speak()`)
 * and a typed event surface. Provider implementations must drain event subscribers before
 * settling `close()` (see `defensive-patterns.md#dispose-must-reach-quiescence`).
 */
export interface RealtimeSession {
  /** Opaque provider-issued session id; durable in `voice/session-start` and `voice/session-end`. */
  readonly id: string
  /** Underlying provider route id; matches the registered provider. */
  readonly providerId: string
  /** Stop the audio transport and resolve all pending event subscribers. */
  close(): Promise<void>
  /**
   * Abort any in-flight TTS playback without closing the session. Used by barge-in; the
   * bridge tool also appends `voice/user-interrupt` with `resolvedAssistantMessageSeq`.
   */
  interrupt(): void
  /**
   * Speak one finalized text reply through the provider's TTS. The provider may chunk the
   * text across multiple synthesized segments; the bridge tool records each as a
   * `voice/assistant-chunk` and one terminating `voice/assistant-message` per reply.
   * @param text - the agent's finalized text reply.
   * @param signal - cancellation signal; aborting mid-synthesis emits
   *   `voice/assistant-message { interrupted: true }`.
   * @returns the durable audio reference for the synthesized audio.
   */
  speak(text: string, signal?: AbortSignal): Promise<VoiceAudioRef>
  /**
   * Subscribe to transcript events. Final transcripts (`partial: false`) arrive exactly once
   * per utterance; interim transcripts (`partial: true`) may arrive zero or more times.
   * Returns the disposer that unsubscribes; disposed with the owning session if still open.
   */
  onTranscript(handler: (event: RealtimeSessionTranscriptEvent) => void): () => void
  /** Subscribe to barge-in events. */
  onBargeIn(handler: (event: RealtimeSessionBargeInEvent) => void): () => void
  /** Subscribe to transport / runtime failures after `start()` resolved. */
  onError(handler: (event: RealtimeSessionErrorEvent) => void): () => void
  /** Subscribe to the terminal close event. Fired exactly once. */
  onClose(handler: (event: RealtimeSessionCloseEvent) => void): () => void
}
