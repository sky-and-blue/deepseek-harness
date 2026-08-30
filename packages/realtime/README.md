---
description: "Realtime voice conversation capability family: how to open a realtime provider seam, choose a provider, and surface transcripts to the agent turn loop through a bridge Consumer."
kind: "package-group"
---

# realtime/ — realtime voice conversation capability

English | [中文](README.zh.md)

## Summary

The `realtime/` family gives the agent a realtime voice conversation: `ctx.realtime` is the Service Definition seam and `tool-voice` is the bridge Consumer that registers the model-facing tools. Audio bytes ride on `ctx.attachments` and are referenced by `VoiceAudioRef`; the bridge tool translates ASR transcripts to `agent.followup()` without changing `agent-loop`. Choose this family when you need a realtime voice conversation with a provider-agnostic seam: the MVP ships one Service Definition and one bridge, with one test-fixture `MockRealtimeProvider` and three follow-up Provider / transport / chat-node packages planned. Boundary: no production Provider is shipped yet — `voice_start` fails with `REALTIME_PROVIDER_UNAVAILABLE` until a Provider package lands.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

One Service Definition seam and one bridge Consumer ship in the MVP; the table maps each direct package and its cordis surface.

| Package | Role | ctx key |
|---|---|---|
| [`realtime/`](realtime/README.md) | Service Definition — `ctx.realtime` provider registry, session lifecycle, transcript / barge-in / close events | `ctx.realtime` |
| [`tool-voice/`](tool-voice/README.md) | Consumer — `voice_start` / `voice_stop` model-facing tools, bridges ASR transcripts to `agent.followup()` | registers on `ctx.tools` |

<a id="related-documentation"></a>
## Related documentation

Start with the subsystem page for the seam contract, then the two Agent Notes that record the additive `voice/*` session-event vocabulary.

- [Realtime voice conversation subsystem](../../docs/subsystems/realtime.md) — provider / session contract, audio transport, and the generated `ctx.realtime` API.
- [Realtime voice capability seam](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.md) — five-package split, attachment reuse, bridge mode without `agent-loop` changes.
- [Voice session event map](../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md) — the six required-on-read `voice/*` events, `VoiceAudioRef = AttachmentId`, and the single-writer bridge invariant.

<a id="dev-note"></a>
## Dev Note

None.