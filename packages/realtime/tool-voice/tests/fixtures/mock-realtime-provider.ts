/**
 * Deterministic realtime provider for tool-voice tests. The fixture exposes a single
 * `FakeRealtimeSession` whose transcript / barge-in / close callbacks are driven by
 * the test directly through `emitTranscript` / `emitBargeIn` / `emitClose`. The
 * fixture records every callback invocation and every method call so tests can assert
 * the bridge forwards exactly what the provider surfaced.
 *
 * @module @deepseek-ai/dsh-tool-voice/tests/fixtures/mock-realtime-provider
 */

import type {
  RealtimeProvider,
  RealtimeSession,
  RealtimeSessionStartOptions,
  RealtimeSessionTranscriptEvent,
  RealtimeSessionBargeInEvent,
  RealtimeSessionCloseEvent,
  RealtimeSessionErrorEvent,
} from '@deepseek-ai/dsh-realtime'
import { RealtimeRegistry, VoiceAudioRef } from '@deepseek-ai/dsh-realtime'
import { Context } from '@deepseek-ai/cordis'

/**
 * Recording view of a `FakeRealtimeSession` exposed to the test. The bridge only
 * forwards provider events to the test through the typed event surface, so the
 * recording is the single source of truth for "what did the provider tell the
 * bridge".
 */
export interface FakeSessionRecording {
  readonly closeCalls: number
  readonly interruptCalls: number
  readonly speakCalls: ReadonlyArray<{ readonly text: string; readonly returnedRef: string }>
  readonly transcriptSubscribers: number
  readonly bargeInSubscribers: number
  readonly errorSubscribers: number
  readonly closeSubscribers: number
}

/**
 * One in-memory realtime session that satisfies the seam contract and records every
 * observable interaction. Tests drive it through `emit*` helpers; the bridge drives
 * it through the typed subscriber callbacks (`onTranscript`, `onBargeIn`, `onError`,
 * `onClose`) and the lifecycle methods (`close`, `interrupt`, `speak`).
 */
export class FakeRealtimeSession implements RealtimeSession {
  readonly id: string
  readonly providerId: string
  readonly recording: {
    closeCalls: number
    interruptCalls: number
    speakCalls: Array<{ text: string; returnedRef: string }>
    transcriptSubscribers: number
    bargeInSubscribers: number
    errorSubscribers: number
    closeSubscribers: number
  } = {
    closeCalls: 0,
    interruptCalls: 0,
    speakCalls: [],
    transcriptSubscribers: 0,
    bargeInSubscribers: 0,
    errorSubscribers: 0,
    closeSubscribers: 0,
  }

  private readonly transcriptSubs = new Set<(event: RealtimeSessionTranscriptEvent) => void>()
  private readonly bargeInSubs = new Set<(event: RealtimeSessionBargeInEvent) => void>()
  private readonly errorSubs = new Set<(event: RealtimeSessionErrorEvent) => void>()
  private readonly closeSubs = new Set<(event: RealtimeSessionCloseEvent) => void>()
  private closed = false

  constructor(opts: { id?: string; providerId?: string } = {}) {
    this.id = opts.id ?? 'fake-session-1'
    this.providerId = opts.providerId ?? 'mock'
  }

  close(): Promise<void> {
    this.recording.closeCalls += 1
    if (this.closed) return Promise.resolve()
    this.closed = true
    this.emitClose({
      reason: 'user-stop',
      durationMs: 0,
    })
    return Promise.resolve()
  }

  interrupt(): void {
    this.recording.interruptCalls += 1
  }

  speak(text: string, _signal?: AbortSignal): Promise<ReturnType<typeof VoiceAudioRef>> {
    const ref = `fake-audio-${this.recording.speakCalls.length + 1}`
    this.recording.speakCalls.push({ text, returnedRef: ref })
    return Promise.resolve(VoiceAudioRef(ref))
  }

  onTranscript(handler: (event: RealtimeSessionTranscriptEvent) => void): () => void {
    this.transcriptSubs.add(handler)
    this.recording.transcriptSubscribers = this.transcriptSubs.size
    return () => {
      this.transcriptSubs.delete(handler)
      this.recording.transcriptSubscribers = this.transcriptSubs.size
    }
  }

  onBargeIn(handler: (event: RealtimeSessionBargeInEvent) => void): () => void {
    this.bargeInSubs.add(handler)
    this.recording.bargeInSubscribers = this.bargeInSubs.size
    return () => {
      this.bargeInSubs.delete(handler)
      this.recording.bargeInSubscribers = this.bargeInSubs.size
    }
  }

  onError(handler: (event: RealtimeSessionErrorEvent) => void): () => void {
    this.errorSubs.add(handler)
    this.recording.errorSubscribers = this.errorSubs.size
    return () => {
      this.errorSubs.delete(handler)
      this.recording.errorSubscribers = this.errorSubs.size
    }
  }

  onClose(handler: (event: RealtimeSessionCloseEvent) => void): () => void {
    this.closeSubs.add(handler)
    this.recording.closeSubscribers = this.closeSubs.size
    return () => {
      this.closeSubs.delete(handler)
      this.recording.closeSubscribers = this.closeSubs.size
    }
  }

  /** Drive a transcript event into every subscriber. The bridge only commits a
   * `voice/user-turn` + `user/message` for finalized transcripts (`partial: false`),
   * but the seam surface accepts both. */
  emitTranscript(event: RealtimeSessionTranscriptEvent): void {
    for (const handler of [...this.transcriptSubs]) handler(event)
  }

  /** Drive a barge-in event into every subscriber. */
  emitBargeIn(event: RealtimeSessionBargeInEvent): void {
    for (const handler of [...this.bargeInSubs]) handler(event)
  }

  /** Drive a session-end event into every subscriber. Idempotent: each `close()`
   * already fires `reason: 'user-stop'` once. Use this to simulate provider-initiated
   * closes (idle / error / barge-in) without going through `close()`. */
  emitClose(event: RealtimeSessionCloseEvent): void {
    for (const handler of [...this.closeSubs]) handler(event)
  }
}

/** Provider that hands out a single `FakeRealtimeSession` per `start()` call. */
export class MockRealtimeProvider implements RealtimeProvider {
  readonly id: string
  readonly sessions: FakeRealtimeSession[] = []

  constructor(id: string = 'mock') {
    this.id = id
  }

  available(): boolean {
    return true
  }

  start(_options: RealtimeSessionStartOptions): Promise<FakeRealtimeSession> {
    const session = new FakeRealtimeSession({ id: `mock-session-${this.sessions.length + 1}`, providerId: this.id })
    this.sessions.push(session)
    return Promise.resolve(session)
  }
}

/** Convenience: build a `RealtimeRegistry` and register a mock provider on it. */
export function buildRegistryWithMock(provider: MockRealtimeProvider = new MockRealtimeProvider()): {
  registry: RealtimeRegistry
  provider: MockRealtimeProvider
} {
  const ctx = new Context()
  const registry = new RealtimeRegistry(ctx)
  registry.registerProvider(provider)
  return { registry, provider }
}
