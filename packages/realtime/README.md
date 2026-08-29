# realtime/ — realtime voice conversation capability

English | [中文](README.zh.md)

The realtime voice conversation capability family. The seam (`ctx.realtime`) owns session lifecycle, transcript / barge-in / close event vocabulary, and provider-selection semantics shared with [`ctx.web`](../web/web/README.md). Providers implement the [`RealtimeProvider`](./realtime/src/types.ts) contract; the bridge tool (`tool-voice`) feeds ASR transcripts into the existing agent turn loop via `agent.followup()` without modifying `agent-loop`. Audio bytes never live in this group — they ride on `ctx.attachments` and are referenced by `VoiceAudioRef` (a branded `AttachmentId`).

| Package | Role | ctx key |
|---|---|---|
| [`realtime/`](./realtime/README.md) | Service Definition — `ctx.realtime` registry, session lifecycle, transcript / barge-in / close events | `ctx.realtime` |
| [`realtime-openai-realtime/`](./realtime-openai-realtime/README.md) | Service Provider — OpenAI Realtime API (`gpt-4o-realtime-preview` and compatible) | (registered into `ctx.realtime`) |
| [`tool-voice/`](./tool-voice/README.md) | Consumer — `voice_start` / `voice_stop` model-facing tools, bridges transcripts to `agent.followup()` | (registers on `ctx.tools`) |
| [`host-realtime-transport/`](./host-realtime-transport/README.md) | Host half of the wire — `/realtime/ws` browser AudioWorklet transport multiplexed to provider sessions | (registers on `ctx.webServer`) |
| [`client-realtime-chat-node/`](./client-realtime-chat-node/README.md) | Browser Chat node — `ConversationNodeDefinition` + AudioWorklet client | (registers on `ctx.client.chat`) |

Consumers depend only on `dsh-realtime` (the Service Definition) and never on a specific provider; this is enforced by `verify-package-paths` and the lint that forbids a `packages/*/*/src/**` import from a sibling group.

## Decision references

The seam topology, the bridge-mode contract, and the additive `voice/*` session-event extension are recorded in three Agent Notes (2026-08-29):

- `2026-08-29-realtime-voice-capability-seam.md` — five-package split, attachment reuse, bridge mode without loop changes
- `2026-08-29-voice-session-event-map.md` — six `voice/*` events with `ignorable: true`, `VoiceAudioRef = AttachmentId`, single-writer bridge invariant
- `2026-08-29-voice-bridge-mode.md` — transcript-to-followup bridge, barge-in coordination with `agent.cancel`, `source: { kind: 'voice' }`

Selection semantics mirror `ctx.web`: configured id wins if registered and `available()`; otherwise the lone registered usable provider; otherwise one of four stable error codes (`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`).

## Lifecycle

A voice session is opened by `tool-voice` through `ctx.realtime.start({ agent, mode, audio })`. The seam resolves a provider at call time, hands the agent and audio options to `provider.start()`, and returns a `RealtimeSession` whose event subscribers (`onTranscript`, `onBargeIn`, `onError`, `onClose`) are the only place providers surface post-start failures. The bridge tool persists each subscriber callback into `voice/*` session events and bridges transcripts into `user/message` events; `SESSION_FORMAT_VERSION` does not bump for the additive `voice/*` vocabulary.