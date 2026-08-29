# realtime/ — 实时语音会话能力

[English](README.md) | 中文

实时语音会话能力家族。seam（`ctx.realtime`）拥有会话生命周期、转写 / 打断 / 关闭事件词汇，以及与 [`ctx.web`](../web/web/README.zh.md) 共享的 provider 选择语义。Providers 实现 [`RealtimeProvider`](./realtime/src/types.ts) 契约；桥接工具（`tool-voice`）通过 `agent.followup()` 把 ASR 转写喂入既有 agent 循环，而**不修改** `agent-loop`。音频字节从不驻留在本 group——它们承载于 `ctx.attachments`，通过 `VoiceAudioRef`（品牌化的 `AttachmentId`）被引用。

本 MVP 发布两个包。其余三个（`realtime-openai-realtime/`、`host-realtime-transport/`、`client-realtime-chat-node/`）是 Phase 2 / 3 的后续工作，命名见 [seam Agent Note](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md)；MVP 阶段测试用 `packages/realtime/tool-voice/tests/fixtures/mock-realtime-provider.ts` 中的 `MockRealtimeProvider` 替代首个 provider，桥接测试用真实 Cordis context、真实 `RealtimeRegistry`、真实 `ToolRuntime` 来覆盖完整的模型可见流程，不需要线协议。

| Package | Role | ctx key |
|---|---|---|
| [`realtime/`](./realtime/README.zh.md) | Service Definition — `ctx.realtime` registry, session lifecycle, transcript / barge-in / close events | `ctx.realtime` |
| [`tool-voice/`](./tool-voice/README.zh.md) | Consumer — `voice_start` / `voice_stop` model-facing tools, bridges transcripts to `agent.followup()` | (registers on `ctx.tools`) |

Consumers depend only on `dsh-realtime` (the Service Definition) and never on a specific provider; this is enforced by `verify-package-paths` and the lint that forbids a `packages/*/*/src/**` import from a sibling group.

## Decision references

The seam topology, the bridge-mode contract, and the additive `voice/*` session-event extension are recorded in two Agent Notes (2026-08-29); a third note covering the bridge-mode semantics lands in the follow-up that adds the first provider:

- [`2026-08-29-realtime-voice-capability-seam`](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md) — five-package split, attachment reuse, bridge mode without loop changes
- [`2026-08-29-voice-session-event-map`](../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.zh.md) — six `voice/*` events with `ignorable: true`, `VoiceAudioRef = AttachmentId`, single-writer bridge invariant
- (planned) `2026-08-29-voice-bridge-mode` — transcript-to-followup bridge, barge-in coordination with `agent.cancel`, `source: { kind: 'voice' }`

Selection semantics mirror `ctx.web`: configured id wins if registered and `available()`; otherwise the lone registered usable provider; otherwise one of four stable error codes (`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`).

## Lifecycle

A voice session is opened by `tool-voice` through `ctx.realtime.start({ agent, mode, audio })`. The seam resolves a provider at call time, hands the agent and audio options to `provider.start()`, and returns a `RealtimeSession` whose event subscribers (`onTranscript`, `onBargeIn`, `onError`, `onClose`) are the only place providers surface post-start failures. The bridge tool persists each subscriber callback into `voice/*` session events and bridges transcripts into `user/message` events; `SESSION_FORMAT_VERSION` does not bump for the additive `voice/*` vocabulary.