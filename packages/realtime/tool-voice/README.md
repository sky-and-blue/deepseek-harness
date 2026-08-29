# `@deepseek-ai/dsh-tool-voice`

English | [中文](README.zh.md)



The model-facing Consumer of the [`ctx.realtime`](../realtime/README.md) capability seam. Registers `voice_start` and `voice_stop` on `ctx.tools` and bridges ASR transcripts into the agent turn loop via `agent.followup()` without modifying `agent-loop`. The bridge is the **single writer** of `voice/*` session events and the only place where voice evidence becomes model-visible input (see [the Agent Note](../../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md)).

## Service API

Two tools are registered on `ctx.tools`:

- `voice_start` opens a `RealtimeSession` through `ctx.realtime.start()` and wires the typed event surface (transcripts, barge-in, close) to the durable session log and to `agent.followup()` / `agent.cancel()`. The session id is returned to the model.
- `voice_stop` closes the active session and emits `voice/session-end { reason: 'user-stop' }`; no-op when no session is open.

### Config

```yaml
# Default mode for voice_start when the model omits `mode`.
# realtime   — audio transport open, both directions concurrently
# push-to-talk — microphone on user key-down (provider owns key plumbing)
defaultMode: realtime
```

## Model Experience

### Request context and condition

#### What the model sees

Two tool schemas join the model-facing surface: `voice_start { mode?, duration_limit_s? }` opens a realtime voice session and returns `{ kind: 'voice-session', sessionId, providerId, mode }`; `voice_stop {}` closes the active session and returns `{ kind: 'closed' | 'no-active-session' }`. The model's `mode` enum is `['realtime', 'push-to-talk']`. The provider selection error codes (`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`) surface through tool execution metadata when `ctx.realtime.start()` throws.

##### Voice session tool descriptions

```markdown
voice_start { mode?: 'realtime' | 'push-to-talk', duration_limit_s?: number }
  → { kind: 'voice-session', sessionId: string, providerId: string, mode: 'realtime' | 'push-to-talk' }

voice_stop {}
  → { kind: 'closed' | 'no-active-session' }
```

#### Token effect

Two tool schemas are appended to the request prefix at assembly time. The `voice_start` description and `voice_stop` description together are a small fixed token cost per session that opens the tools.

#### KV Cache effect

Append-only, prefix-stable: the two tool schemas are part of the registered tools collection and are added once when the registry mounts. A session that opens one voice session, then closes it, then opens another does not invalidate the request prefix.

## Known Limitations and Deferred Work

- **Multi-speaker conference mode** — the bridge currently assumes one agent + one voice session. Conference mode (multiple audio streams, speaker tagging) would require a separate Consumer package; deferred until a provider ships a per-speaker API.
- **Per-session VAD tuning** — VAD threshold is a Provider-level config today; a per-`voice_start` override would require extending `RealtimeSessionStartOptions`. Deferred until a Provider ships a per-session knob.
- **TTS voice selection** — `voice_start` does not yet expose a TTS voice selector (only the configured provider default is used). Deferred until a provider ships an end-user-selectable voice option.