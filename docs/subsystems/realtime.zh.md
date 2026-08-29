# 实时语音会话

[English](realtime.md) | 中文

实时语音会话 seam 是一个[能力 seam](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md)，拥有 **会话生命周期**、**转写 / 打断 / 关闭事件词汇**，以及与 [`ctx.web`](web.zh.md) 共享的 **provider 选择语义**（configured id、单一可用自动选取、四个稳定错误码）。Service Definition 位于 [`@deepseek-ai/dsh-realtime`](../../packages/realtime/realtime)；首个 Provider 与 OpenAI provider 一起在后续 commit 落地，MVP 用测试入口 `MockRealtimeProvider` 替代；桥接 Consumer（[`@deepseek-ai/dsh-tool-voice`](../../packages/realtime/tool-voice)）在 `ctx.tools` 上注册 `voice_start` 与 `voice_stop`，并通过 `agent.followup()` 把 ASR 转写桥入 agent 循环，而**不修改** `agent-loop`。

音频字节从不驻留在该 seam 内——它们承载于 [`ctx.attachments`](attachment.zh.md) 并通过 `VoiceAudioRef`（品牌化的 `AttachmentId`）被引用。会话日志把传输证据承载在 `voice/*` 事件上，信封携带 `ignorable: true`，因此未加载 `dsh-realtime` 的既有读者看到无间隙的纯文本重建（参见 [session-event-map Agent Note](../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.zh.md)）。

源码：[`packages/realtime/realtime/src/types.ts`](../../packages/realtime/realtime/src/types.ts)

## Provider 契约

Provider 在 `ctx.realtime.registerProvider` 上注册，并在 `ctx.realtime.start()` 调用时按与 `ctx.web` 相同的语义被选中：配 id 注册且 `available()` 时胜出；否则为唯一注册可用者；否则抛四个稳定错误码之一（`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`）。Provider 拥有音频传输——seam 看不到线协议；桥接工具同样看不到 provider 线类型。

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

## 事件词汇

会话句柄暴露四个类型化事件面；Provider 在 `close()` 收尾前必须排空每个订阅者（见 [defensive-patterns](../../docs/defensive-patterns.zh.md#dispose-must-reach-quiescence-not-just-request-it)）。桥接工具（`dsh-tool-voice`）是唯一把这些类型化事件转化为会话日志证据或模型可见输入的位置：

| Provider 事件 | 会话日志事件 | 模型可见效果 |
|---|---|---|
| `onTranscript { text, partial: false, audioRef }` | `voice/user-turn` + `user/message { source.kind: 'voice' }` | 携带转写的新 turn |
| `onTranscript { text, partial: true }` | （无——中间态，不持久化） | （无——仅 UI 波形） |
| `onBargeIn { atMs }` | `voice/user-interrupt { atMs }` | `agent.cancel({ kind: 'user' })` |
| `onError { error }` | 关闭时 `voice/session-end { reason: 'error', code }` | （无——失败呈现） |
| `onClose { reason, durationMs, code? }` | `voice/session-end { reason, durationMs, code? }` | （无——终止括号） |

Provider 永不直接写 `assistant/chunk` / `user/message`；循环从其自身的模型可见路径提交 agent 的文本回复，桥接再把它回灌到 `RealtimeSession.speak()`。`SESSION_FORMAT_VERSION` 不因增量 `voice/*` 词汇而升。

## 音频传输

seam 不拥有字节。`VoiceAudioRef` 与 `AttachmentId` 同品牌；host 在追加引用它的 `voice/*` 事件**之前**提交附件（与 [`ctx.attachments`](attachment.zh.md) 对图像附件强制执行的 commit-before-publish 契约相同）。浏览器半边运行 AudioWorklet，把帧流到 host `/realtime/ws` 端点；host 按 `sessionId` 复用到正确的 `RealtimeSession` 并转发给 Provider。WebRTC + ICE 在 host 传输内作为可选后备，对无法直连 WebSocket 的浏览器；默认路径是浏览器 → host WebSocket → provider，host 拥有凭证与会话日志提交。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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