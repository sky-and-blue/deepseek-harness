---
description: "Realtime voice conversation capability seam (`ctx.realtime`): provider registry, session lifecycle, transcript / barge-in / close event vocabulary, and provider-selection semantics for plugin authors adding a Provider or Consumer."
kind: "package-reference"
---

# @deepseek-ai/dsh-realtime

English | [中文](README.zh.md)

## Summary

`dsh-realtime` is the realtime voice conversation capability seam. It is not user-facing on its own: it registers `ctx.realtime`, declares the `voice/*` `SessionEventMap` members, and defines provider-selection semantics shared with `ctx.web`. The model never calls its API directly — Consumers like `dsh-tool-voice` do. Choose this package when you are authoring a new realtime Provider or Consumer and need the seam; it carries no provider or model-facing tool by itself. No shipped composition enables it yet: a Provider must be mounted before `voice_start` can open a session. Provider selection mirrors `ctx.web`: configured id wins if registered and `available()`, otherwise the lone registered usable provider, otherwise one of four stable error codes.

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

Mount this seam when a composition needs the realtime voice capability: a Provider registers on `ctx.realtime.registerProvider` and a Consumer (such as `dsh-tool-voice`) opens sessions through `ctx.realtime.start()`. The seam owns provider selection, session lifecycle, and the typed event surface; audio bytes live on `ctx.attachments` and are referenced by `VoiceAudioRef`.

### When to choose it

Choose this package when you are authoring a realtime Provider or a model-facing Consumer for the voice capability seam. It is the right home for any plugin that must register on `ctx.realtime`, declare new `voice/*` session events, or wire the Provider-selection error codes into a tool execution surface. Consumers depend only on this package and never on a specific Provider; `verify-package-paths` enforces that boundary.

### Minimal configuration

Load this package in a composition; a Provider and a Consumer (such as `dsh-tool-voice`) must also be mounted before `voice_start` can resolve a session. The single `Config` field pins the selected Provider when more than one is registered and `available()`; the same field is overridden by `$DSH_REALTIME_PROVIDER`, and the env override is equivalent to the config field rather than a hidden priority chain.

```yaml
- name: '@deepseek-ai/dsh-realtime'
  config:
    provider: openai-realtime
```

| Field | Default | Meaning |
|---|---|---|
| `provider` | required | Explicit realtime Provider id; omitted = auto-select when exactly one registered Provider is `available()`. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-realtime) is the exhaustive source for every accepted field and its JSDoc.

### Extension points

| Goal | Mechanism |
|---|---|
| Add a new realtime Provider (Realtime API vendor) | Implement `RealtimeProvider`, register via `ctx.realtime.registerProvider`; selection follows the `ctx.web` semantics. |
| Add a model-facing voice tool (push-to-talk, conference mode) | New Consumer package under `packages/realtime/tool-*`; depend only on `@deepseek-ai/dsh-realtime` and never on a specific Provider. |
| Capture audio bytes durably | Reuse `ctx.attachments`; reference via `VoiceAudioRef` (brand-equal to `AttachmentId`). |
| Surface a new session event | Add to `SessionEventMap` as a required-on-read member; `KNOWN_SESSION_EVENT_TYPES` regenerates via `pnpm run gen-persistence-catalog`; `SESSION_FORMAT_VERSION` does not bump. |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the seam's design and points at the code that realizes it; observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The Service Definition owns the provider registry, session lifecycle, and selection semantics. Providers implement `RealtimeProvider`; Consumers consume `RealtimeSession`. The bridge tool (`dsh-tool-voice`) is the single writer of `voice/*` session events and the only translator of ASR transcripts to `user/message` — the seam itself publishes no independent observation stream and carries no runtime invariant.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `RealtimeRegistry` service, `RealtimeConfig`, `RealtimeError`, provider-selection rules, `registerProvider` / `start` |
| [`src/types.ts`](src/types.ts) | `RealtimeProvider`, `RealtimeSession`, `RealtimeSessionStartOptions`, transcript / barge-in / error / close event types |
| [`src/events.ts`](src/events.ts) | Additive `voice/*` members of `SessionEventMap` (`session-start`, `session-end`, `user-chunk`, `user-turn`, `assistant-chunk`, `assistant-message`, `user-interrupt`) |
| [`src/invariant.ts`](src/invariant.ts) | Invariant companion (no runtime invariant; selection and lifecycle are enforced on each call) |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared subsystem reference to the decision evidence behind the seam and the additive session events.

- [Realtime voice conversation subsystem](../../../docs/subsystems/realtime.md) — provider / session contract, audio transport, and the generated `ctx.realtime` API.
- [Realtime voice capability seam](../../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.md) — five-package split, attachment reuse, bridge mode without `agent-loop` changes.
- [Voice session event map](../../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.md) — the six required-on-read `voice/*` events, `VoiceAudioRef = AttachmentId`, and the single-writer bridge invariant.
- [Capability seams](../../../docs/capability-seams.md) — the Service Definition / Service Provider / Consumer split this seam follows.
- [`dsh-tool-voice` package](../tool-voice/README.md) — the first Consumer that opens `RealtimeSession` through `ctx.realtime.start()`.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-voice`, which registers the `voice_start` and `voice_stop` tools and bridges ASR transcripts into the agent turn loop.

#### KV Cache effect

Independent: the seam registers no system-prompt section or tool schema of its own, so it does not change the request prefix. Provider availability is unchanged across requests; a second Provider registered under the same id replaces the same id-keyed prefix anchor without breaking an already-reusable prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define when the seam is a poor fit or needs special operational care. They are current package constraints, not a general capability-seam comparison or a task backlog.

- **Provider selection with mixed modalities** — the seam treats `mode: 'realtime' | 'push-to-talk'` as the only axis; a future Provider that supports only `push-to-talk` will silently fail `available()` for `mode: 'realtime'` callers. Deferred until a second Provider exposes a different mode set.
- **Per-session VAD tuning** — VAD threshold is a Provider-level config today, not a per-`start()` option; a session-level override would require extending `RealtimeSessionStartOptions`. Deferred until a Provider ships a per-session knob.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>