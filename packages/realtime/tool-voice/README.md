---
description: "Voice session bridge Consumer for the realtime capability seam: `voice_start` and `voice_stop` tools, transcript-to-followup bridging into the agent turn loop, and the single writer of `voice/*` session events."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-voice

English | [中文](README.zh.md)

## Summary

`dsh-tool-voice` is the model-facing Consumer of the `ctx.realtime` capability seam. It registers `voice_start` and `voice_stop` on `ctx.tools` and bridges ASR transcripts into the agent turn loop through `agent.followup()` without modifying `agent-loop`. It is the single writer of `voice/*` session events and the only place where voice evidence becomes model-visible input. Choose it when the agent should open a realtime voice conversation with the user. A Provider must be registered — the MVP ships a `MockRealtimeProvider` test fixture but no production Provider, so `voice_start` fails with `REALTIME_PROVIDER_UNAVAILABLE` until one lands.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this Consumer alongside a Provider for `ctx.realtime` and the `dsh-realtime` seam; the agent then gains `voice_start` and `voice_stop` model-facing tools. The bridge forwards finalized ASR transcripts into the next model-visible turn, replies through the Provider's TTS, and handles barge-in by interrupting the in-flight synthesis and cancelling the current agent step.

### When to choose it

Choose this package when the agent should open a realtime voice conversation with the user. It is the right home for any composition that needs the `voice_start` and `voice_stop` tools. Do not use it without a registered Provider — `voice_start` resolves the Provider through `ctx.realtime.start()` and surfaces the four `REALTIME_PROVIDER_*` selection error codes through tool execution metadata when no Provider is available. The bridge never modifies `agent-loop`; `agent.followup()` and `agent.cancel({ kind: 'user' })` are the only agent surfaces it touches.

### Minimal configuration

Mount this Consumer after `@deepseek-ai/dsh-realtime` and a Provider; the only `Config` field is `defaultMode`, the fallback when the model omits `mode` from `voice_start`.

```yaml
- name: '@deepseek-ai/dsh-realtime'
- name: '@deepseek-ai/dsh-realtime-openai-realtime'
- name: '@deepseek-ai/dsh-tool-voice'
  config:
    defaultMode: realtime
```

| Field | Default | Meaning |
|---|---|---|
| `defaultMode` | `realtime` | Default `voice_start` mode when the model omits it: `realtime` keeps the audio transport open and streams both directions concurrently; `push-to-talk` opens the microphone only on user key-down (the Provider owns key plumbing). |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-voice) is the exhaustive source for every accepted field and its JSDoc.

### Tool descriptions

The two tools join the model-facing surface as part of the registered tools collection:

```markdown
voice_start { mode?: 'realtime' | 'push-to-talk', duration_limit_s?: number }
  → { kind: 'voice-session', sessionId: string, providerId: string, mode: 'realtime' | 'push-to-talk' }

voice_stop {}
  → { kind: 'closed' | 'no-active-session' }
```

`voice_start` opens a `RealtimeSession` through `ctx.realtime.start()` and wires its event subscribers (transcripts, barge-in, close) to the durable session log and to `agent.followup()` / `agent.cancel({ kind: 'user' })`. `voice_stop` closes the active session, or returns `{ kind: 'no-active-session' }` when none is open.

### Provider-selection errors

When `ctx.realtime.start()` throws, the bridge forwards the `RealtimeError` code through tool execution metadata: `REALTIME_PROVIDER_CONFIGURED_MISSING`, `REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE`, `REALTIME_PROVIDER_AMBIGUOUS`, or `REALTIME_PROVIDER_UNAVAILABLE`. The MVP ships no production Provider, so `REALTIME_PROVIDER_UNAVAILABLE` is the expected failure until a Provider lands.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the bridge wires the Provider's event surface into the agent turn loop; observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The bridge subscribes to four `RealtimeSession` event channels and routes each into the right destination:

- Final transcripts (`partial: false`) append a `voice/user-turn` event and call `agent.followup(createUserMessage({ source: { kind: 'voice' } }))`, so the next model-visible turn carries the ASR transcript.
- Interim transcripts (`partial: true`) are ignored for session-log writes; they reach the UI waveform only.
- Barge-in calls `session.interrupt()`, appends `voice/user-interrupt`, and calls `agent.cancel({ kind: 'user' })` so the in-flight TTS playback stops and the current agent step is cancelled.
- Close events append `voice/session-end` with `reason: 'user-stop' | 'idle' | 'barge-in' | 'error'` (and `code` on `'error'`), then clear the per-agent bridge entry.

The bridge appends `voice/user-turn` and the corresponding `user/message` in the same `Session.append` call, so a crash between them cannot strand a voice event without its surface counterpart.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `voice_start` and `voice_stop` tool registration, transcript / barge-in / close subscriber wiring, per-agent bridge state |
| [`src/invariant.ts`](src/invariant.ts) | Invariant companion (the bridge carries its own event-gate invariant for the `voice/*` single-writer rule) |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the subsystem reference to the seam and event-map decisions, and to the durable audio-bytes owner.

- [Realtime voice conversation subsystem](../../../docs/subsystems/realtime.md) — provider / session contract, audio transport, and the generated `ctx.realtime` API.
- [Realtime voice capability seam](../../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.md) — five-package split, attachment reuse, bridge mode without `agent-loop` changes.
- [Voice session event map](../../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md) — the seven required-on-read `voice/*` events, `VoiceAudioRef = AttachmentId`, and the single-writer bridge invariant.
- [`dsh-realtime` package](../realtime/README.md) — the seam this Consumer registers on.
- [`ctx.attachments` package](../../attachment/README.md) — where durable audio bytes live; referenced by `VoiceAudioRef`.

-----

<a id="model-experience"></a>
## Model Experience

### Request context and condition

#### What the model sees

Two tool schemas join the model-facing surface: `voice_start { mode?, duration_limit_s? }` opens a realtime voice session and returns `{ kind: 'voice-session', sessionId, providerId, mode }`; `voice_stop {}` closes the active session and returns `{ kind: 'closed' | 'no-active-session' }`. The model's `mode` enum is `['realtime', 'push-to-talk']`. The Provider-selection error codes (`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`) surface through tool execution metadata when `ctx.realtime.start()` throws. Finalized ASR transcripts land as `user/message` events with `source.kind = "voice"`, carrying the transcript text, the session id, and the provider id; the agent's text replies flow back through `RealtimeSession.speak()`.

##### Voice session tool descriptions

```markdown
voice_start { mode?: 'realtime' | 'push-to-talk', duration_limit_s?: number }
  → { kind: 'voice-session', sessionId: string, providerId: string, mode: 'realtime' | 'push-to-talk' }

voice_stop {}
  → { kind: 'closed' | 'no-active-session' }
```

#### Token effect

Two tool schemas are appended to the request prefix at assembly time. The `voice_start` and `voice_stop` descriptions together are a small fixed token cost per session that opens the tools; the bridge itself does not contribute additional prompt or tool-schema text per turn.

#### KV Cache effect

Append-only, prefix-stable: the two tool schemas are part of the registered tools collection and are added once when the registry mounts. A session that opens one voice session, then closes it, then opens another does not invalidate the request prefix; only the bridged `user/message` events from finalized transcripts add new request tokens for that turn.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the bridge is a poor fit or needs special operational care. They are current package constraints, not a general tool-bridge comparison or a task backlog.

- **Multi-speaker conference mode** — the bridge assumes one agent and one voice session. Conference mode (multiple audio streams, speaker tagging) would require a separate Consumer package; deferred until a Provider ships a per-speaker API.
- **Per-session VAD tuning** — VAD threshold is a Provider-level config today; a per-`voice_start` override would require extending `RealtimeSessionStartOptions`. Deferred until a Provider ships a per-session knob.
- **TTS voice selection** — `voice_start` does not yet expose a TTS voice selector (only the configured Provider default is used). Deferred until a Provider ships an end-user-selectable voice option.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>