# `@deepseek-ai/dsh-realtime`

English | [中文](README.zh.md)

Realtime voice conversation capability seam (`ctx.realtime`): provider registry, session lifecycle, transcript / barge-in / close event vocabulary, and the selection semantics shared with [`ctx.web`](../../web/web/README.md). One Service Definition in this package; providers live in sibling packages and Consumers (model-facing tools) live in the same group's `tool-*` packages. Audio bytes never live here — they ride on `ctx.attachments` and are referenced by `VoiceAudioRef` (a branded `AttachmentId`).

## Service API

`ctx.realtime` is a `RealtimeRegistry` (`Service` subclass). It carries one `Config` field, `provider`, that pins the selected provider when more than one is registered and `available()`. The same field is overridden by `$DSH_REALTIME_PROVIDER`; operational env overrides are equivalent to the config field, not a hidden priority chain.

```ts
declare module '@deepseek-ai/cordis' {
  interface Context { realtime: RealtimeRegistry }
}

class RealtimeRegistry extends Service {
  static Config: z<RealtimeConfig> // { provider?: string }

  registerProvider(provider: RealtimeProvider): () => void
  start(options: RealtimeSessionStartOptions): Promise<RealtimeSession>
}
```

`RealtimeProvider` and `RealtimeSession` are declared in [`./src/types.ts`](./src/types.ts); providers implement `RealtimeProvider`, Consumers (or future UI clients) consume `RealtimeSession`. Selection semantics:

- configured id registered and `available()` → that provider
- configured id not registered → `REALTIME_PROVIDER_CONFIGURED_MISSING`
- configured id registered but `available() === false` → `REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE`
- no configured id, exactly one registered usable provider → that provider
- no configured id, multiple usable providers → `REALTIME_PROVIDER_AMBIGUOUS`
- no configured id, no usable provider → `REALTIME_PROVIDER_UNAVAILABLE`

## Events

The seam owns **no** session events; the bridge tool (`tool-voice`) is the single writer of `voice/*` session events and of `user/message` for voice. Provider failure modes surface through `RealtimeSession.onError`; `RealtimeSession.onClose` always fires exactly once with `{ reason: 'user-stop' | 'idle' | 'barge-in' | 'error', durationMs, code? }`. The seam does not publish a registry observation stream and carries no independent runtime invariant (see [`./src/invariant.ts`](./src/invariant.ts)).

## Extension points

| Goal | Mechanism |
|---|---|
| Add a new realtime provider (Realtime API vendor) | implement `RealtimeProvider`, register via `ctx.realtime.registerProvider` |
| Add a model-facing voice tool (push-to-talk, conference mode) | new Consumer package under `packages/realtime/tool-*`; depend only on `@deepseek-ai/dsh-realtime` |
| Capture audio bytes durably | reuse `ctx.attachments`; reference via `VoiceAudioRef` |
| Surface a new session event | add to `SessionEventMap` with `ignorable: true` in the envelope; SESSION_FORMAT_VERSION does not bump |

## Model Experience

### Request context and condition

#### What the model sees

The voice seam contributes two model-facing tools (`voice_start`, `voice_stop`) through the [`tool-voice`](../tool-voice/README.md) Consumer package, plus the `source: { kind: 'voice' }` discriminator on `user/message` events it bridges. The seam itself is not directly model-visible; its surface is the provider selection error codes surfaced through tool execution metadata.

##### Verbatim text for this field, when needed

The tool description of `voice_start` is owned by the `tool-voice` package and not duplicated here.

#### Token effect

Zero direct token effect: this package does not emit any `system-prompt` sections or tool schemas. The Consumer package owns prompt-side effects.

#### KV Cache effect

Independent: `ctx.realtime` registers no system-prompt section or tool schema, so it does not change the request prefix. A second provider that registers under the same id would replace the same prefix-anchor (id-keyed registration) without breaking an already-reusable prefix; provider availability is unchanged across requests.

## Known Limitations and Deferred Work

- **Provider selection with mixed modalities** — the seam treats `mode: 'realtime' | 'push-to-talk'` as the only axis; a future provider that supports only `push-to-talk` will silently fail `available()` for `mode: 'realtime'` callers. Deferred until a second provider exposes a different mode set.
- **Per-session VAD tuning** — VAD threshold is a Provider-level config (`Config.apiKey` style), not a per-`start()` option; a session-level override would require extending `RealtimeSessionStartOptions`. Deferred until a Provider ships a per-session knob.