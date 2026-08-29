# Realtime Voice Conversation

English | [中文](realtime.zh.md)

The realtime voice conversation seam — a [capability seam](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.md) that owns the **session lifecycle**, the **transcript / barge-in / close event vocabulary**, and the **provider-selection semantics** shared with [`ctx.web`](web.md) (configured id, single-usable auto-pick, four stable error codes). One Service Definition in [`@deepseek-ai/dsh-realtime`](../../packages/realtime/realtime); the first Provider lands in a follow-up commit alongside the OpenAI provider, with the MVP test entry `MockRealtimeProvider` standing in; the bridge Consumer ([`@deepseek-ai/dsh-tool-voice`](../../packages/realtime/tool-voice)) registers `voice_start` and `voice_stop` on `ctx.tools` and bridges ASR transcripts into the agent turn loop via `agent.followup()` without modifying `agent-loop`.

Audio bytes never live in this seam — they ride on [`ctx.attachments`](attachment.md) and are referenced by `VoiceAudioRef` (a branded `AttachmentId`). The session log carries the transport evidence on `voice/*` events with `ignorable: true` envelopes, so existing readers that do not load `dsh-realtime` see a gap-free text-only reconstruction (see [the session-event-map Agent Note](../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md)).

Source: [`packages/realtime/realtime/src/types.ts`](../../packages/realtime/realtime/src/types.ts)

## Provider contract

A Provider registers on `ctx.realtime.registerProvider` and is selected at `ctx.realtime.start()` call time using the same semantics as `ctx.web`: configured id wins if registered and `available()`; otherwise the lone registered usable provider; otherwise one of four stable error codes (`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`). The Provider owns the audio transport — the seam does not see a wire protocol; the bridge tool never sees provider wire types either.

```ts type-equiv
/**
 * One realtime provider. Registered with `ctx.realtime.registerProvider`. `id` is a stable
 * string, unique within the registry. `available()` is a cheap local check (key present,
 * config loaded) — it must not make network calls.
 */
interface RealtimeProvider {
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
```

```ts type-equiv
/**
 * Inputs to {@link RealtimeProvider.start}. The Provider never sees the agent's session
 * log directly — the bridge tool owns log writes and feeds the agent's text responses back
 * to {@link RealtimeSession.speak}. `signal` cancels `start()` itself; session lifecycle
 * after `start()` resolves is owned by the returned handle.
 */
interface RealtimeSessionStartOptions {
  readonly agent: Agent
  readonly mode: RealtimeSessionMode
  readonly audio: RealtimeAudioOptions
  readonly signal?: AbortSignal
}
```

```ts type-equiv
/**
 * The realtime voice session handle. Owns lifecycle (`close()`, `interrupt()`, `speak()`)
 * and a typed event surface. Provider implementations must drain event subscribers before
 * settling `close()` (see `defensive-patterns.md#dispose-must-reach-quiescence`).
 */
interface RealtimeSession {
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
```

## Event vocabulary

The session handle exposes four typed event surfaces; the Provider must drain every subscriber before settling `close()` (see [defensive-patterns](../../docs/defensive-patterns.md#dispose-must-reach-quiescence-not-just-request-it)). The bridge tool (`dsh-tool-voice`) is the only place where these typed events become session-log evidence or model-visible input:

| Provider event | Session-log event | Model-visible effect |
|---|---|---|
| `onTranscript { text, partial: false, audioRef }` | `voice/user-turn` + `user/message { source.kind: 'voice' }` | New turn carrying the transcript |
| `onTranscript { text, partial: true }` | (none — interim, not durable) | (none — UI waveform only) |
| `onBargeIn { atMs }` | `voice/user-interrupt { atMs }` | `agent.cancel({ kind: 'user' })` |
| `onError { error }` | `voice/session-end { reason: 'error', code }` on close | (none — failure surfaces) |
| `onClose { reason, durationMs, code? }` | `voice/session-end { reason, durationMs, code? }` | (none — terminal bracket) |

The provider never writes `assistant/chunk` / `user/message` directly; the loop commits the agent's text reply from its own model-visible path and the bridge feeds it back to `RealtimeSession.speak()`. SESSION_FORMAT_VERSION does not bump for the additive `voice/*` vocabulary.

## Audio transport

The seam does not own bytes. `VoiceAudioRef` is brand-equal to `AttachmentId`; the host commits the attachment **before** appending the `voice/*` event that references it (the same commit-before-publish contract [`ctx.attachments`](attachment.md) enforces for image attachments). The browser half runs an AudioWorklet that streams frames to a host `/realtime/ws` endpoint; the host multiplexes the stream to the right `RealtimeSession` by `sessionId` and forwards it to the Provider. WebRTC + ICE stay inside the host transport as an optional fallback for browsers that cannot reach the WebSocket directly; the default path is browser → host WebSocket → provider, with the host owning the credential and the session-log commit.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxrealtime--realtimeregistry"></a>

### `ctx.realtime` — `RealtimeRegistry`

The realtime voice conversation service. Registered as `ctx.realtime` (one instance per context).

Selection semantics (resolved at `start()` time, never order-dependent):

- A configured id that is registered and `available()` → that provider.
- A configured id not registered → `REALTIME_PROVIDER_CONFIGURED_MISSING`.
- A configured id registered but unavailable → `REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE`.
- No id configured, exactly one registered usable provider → that provider.
- No id configured, multiple usable providers → `REALTIME_PROVIDER_AMBIGUOUS`.
- No id configured, no usable provider → `REALTIME_PROVIDER_UNAVAILABLE`.

```ts cordis-catalog
/**
 * Register a realtime provider. Throws {@link RealtimeError} `REALTIME_DUPLICATE_PROVIDER`
 * if its id is already registered. Returns a disposer; disposed with the calling fiber.
 * @param provider - the provider; its `id` is the registry key.
 * @returns the disposer that unregisters the provider.
 */
registerProvider(provider: RealtimeProvider): () => void

/**
 * Open one realtime voice session on the selected provider. Resolves the provider at call
 * time with the selection rules above; throws {@link RealtimeError} when the capability
 * cannot run. The returned {@link RealtimeSession} owns its lifecycle; the caller (a
 * tool-consumer plugin) is responsible for `close()` on shutdown and for forwarding the
 * typed events to the session log via `ctx.sessions`.
 * @param options - agent identity, mode, and audio transport options.
 * @returns the provider's live session.
 */
async start(options: RealtimeSessionStartOptions): Promise<RealtimeSession>
```

Source: [`packages/realtime/realtime/src/index.ts`](../../packages/realtime/realtime/src/index.ts)
<!-- END GENERATED cordis-surface -->