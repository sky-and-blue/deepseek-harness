---
description: "实时语音会话能力族：如何打开实时 provider seam、选择 provider，并通过桥接 Consumer 把转写接入 agent 循环。"
kind: "package-group"
---

# realtime/ — 实时语音会话能力

[English](README.md) | 中文

## 概述

`realtime/` 家族为 agent 提供实时语音会话：`ctx.realtime` 是 Service Definition seam，`tool-voice` 是注册模型可见工具的桥接 Consumer。音频字节承载于 `ctx.attachments`，通过 `VoiceAudioRef` 引用；桥接工具把 ASR 转写送入 `agent.followup()` 而不改动 `agent-loop`。当你需要 provider 无关的实时语音会话 seam 时选择本家族：MVP 发布一个 Service Definition 与一个桥接工具，自带一个测试用 `MockRealtimeProvider`，并计划三个后续 Provider / 传输 / Chat node 包。边界：尚未发布生产 Provider——在 Provider 包落地前 `voice_start` 会以 `REALTIME_PROVIDER_UNAVAILABLE` 失败。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发备注](#dev-note)

-----

<a id="packages"></a>
## 包

MVP 发布一个 Service Definition seam 与一个桥接 Consumer；下表列出每个直接包及 cordis 接口面。

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`realtime/`](realtime/README.zh.md) | Service Definition — `ctx.realtime` provider 注册表、会话生命周期、转写 / 打断 / 关闭事件 | `ctx.realtime` |
| [`tool-voice/`](tool-voice/README.zh.md) | Consumer — `voice_start` / `voice_stop` 模型可见工具，把 ASR 转写桥入 `agent.followup()` | 注册到 `ctx.tools` |

<a id="related-documentation"></a>
## 相关文档

先从子系统页了解 seam 约定，再看记录 `voice/*` 会话事件词汇的两份 Agent Note。

- [实时语音会话子系统](../../docs/subsystems/realtime.zh.md)——provider / 会话约定、音频传输与生成的 `ctx.realtime` API。
- [实时语音能力 seam](../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md)——五包拆分、附件复用、不改 `agent-loop` 的桥接模式。
- [语音会话事件映射](../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.zh.md)——六个 required-on-read 的 `voice/*` 事件、`VoiceAudioRef = AttachmentId` 与桥接工具单一写入者不变量。

<a id="dev-note"></a>
## 开发备注

无。