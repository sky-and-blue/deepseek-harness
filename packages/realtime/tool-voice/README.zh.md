---
description: "实时能力 seam 的语音会话桥接 Consumer：`voice_start` 与 `voice_stop` 工具、把转写桥入 agent 循环的 followup 通道，以及 `voice/*` 会话事件的唯一写入者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-voice

[English](README.md) | 中文

## 概述

`dsh-tool-voice` 是 `ctx.realtime` 能力 seam 的模型可见 Consumer。它在 `ctx.tools` 上注册 `voice_start` 与 `voice_stop`，并通过 `agent.followup()` 把 ASR 转写桥入 agent 循环，而**不修改** `agent-loop`。它是 `voice/*` 会话事件的唯一写入者，也是语音证据成为模型可见输入的唯一位置。当 agent 需要与用户开启实时语音会话时选择本包。需要一个已注册的 Provider——MVP 自带 `MockRealtimeProvider` 测试装置，但未提供生产 Provider；因此在生产 Provider 落地前 `voice_start` 会以 `REALTIME_PROVIDER_UNAVAILABLE` 失败。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 `ctx.realtime` 的 Provider 与 `dsh-realtime` seam 之后挂载本 Consumer；agent 就此获得 `voice_start` 与 `voice_stop` 模型可见工具。桥接工具把已结束的 ASR 转写送入下一轮模型可见输入、通过 Provider 的 TTS 播放回复，并在打断时中断正在合成的 TTS、取消当前 agent 步骤。

### 何时选择

当 agent 需要与用户开启实时语音会话时选择本包。它是任何需要 `voice_start` 与 `voice_stop` 工具的组合的合适归属。没有 Provider 时请勿使用——`voice_start` 通过 `ctx.realtime.start()` 解析 Provider，并在不可用时通过工具执行元数据暴露四个 `REALTIME_PROVIDER_*` 选择错误码。桥接工具从不修改 `agent-loop`；`agent.followup()` 与 `agent.cancel({ kind: 'user' })` 是它触及的唯一 agent 接口。

### 最小配置

在 `@deepseek-ai/dsh-realtime` 与 Provider 之后挂载本 Consumer；唯一的 `Config` 字段是 `defaultMode`，即模型在 `voice_start` 中省略 `mode` 时的回退值。

```yaml
- name: '@deepseek-ai/dsh-realtime'
- name: '@deepseek-ai/dsh-realtime-openai-realtime'
- name: '@deepseek-ai/dsh-tool-voice'
  config:
    defaultMode: realtime
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `defaultMode` | `realtime` | 模型省略时 `voice_start` 的默认 mode：`realtime` 保持音频传输开放并双向并发流式收发；`push-to-talk` 仅在用户按住按键时打开麦克风（按键由 Provider 负责）。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-voice)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 工具说明

两个工具随已注册工具集合加入模型可见接口面：

```markdown
voice_start { mode?: 'realtime' | 'push-to-talk', duration_limit_s?: number }
  → { kind: 'voice-session', sessionId: string, providerId: string, mode: 'realtime' | 'push-to-talk' }

voice_stop {}
  → { kind: 'closed' | 'no-active-session' }
```

`voice_start` 通过 `ctx.realtime.start()` 开启 `RealtimeSession`，并把其事件订阅者（转写、打断、关闭）接到持久会话日志以及 `agent.followup()` / `agent.cancel({ kind: 'user' })`。`voice_stop` 关闭当前会话，若无会话则返回 `{ kind: 'no-active-session' }`。

### Provider 选择错误

当 `ctx.realtime.start()` 抛出时，桥接工具把 `RealtimeError` 的 code 通过工具执行元数据转发：`REALTIME_PROVIDER_CONFIGURED_MISSING`、`REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE`、`REALTIME_PROVIDER_AMBIGUOUS` 或 `REALTIME_PROVIDER_UNAVAILABLE`。MVP 未发布生产 Provider，因此在 Provider 落地前 `REALTIME_PROVIDER_UNAVAILABLE` 是预期失败。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释桥接工具如何把 Provider 的事件面接到 agent 循环；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计概念

桥接工具订阅 `RealtimeSession` 的四个事件通道，并将每条事件路由到正确目标：

- 已结束转写（`partial: false`）追加 `voice/user-turn` 事件，并通过 `agent.followup(createUserMessage({ source: { kind: 'voice' } }))` 把下一轮模型可见输入送达，使其携带 ASR 转写。
- 中间转写（`partial: true`）不写入会话日志；只用于 UI 波形。
- 打断时调用 `session.interrupt()`，追加 `voice/user-interrupt`，并调用 `agent.cancel({ kind: 'user' })` 让正在进行的 TTS 播放停止，并取消当前 agent 步骤。
- 关闭事件追加 `voice/session-end`，携带 `reason: 'user-stop' | 'idle' | 'barge-in' | 'error'`（`'error'` 时附带 `code`），随后清除该 agent 的桥接状态。

桥接工具在同一次 `Session.append` 中追加 `voice/user-turn` 与对应的 `user/message`，因此两次写入之间崩溃也不会留下没有表面事件的孤立语音事件。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`voice_start` 与 `voice_stop` 工具注册、转写 / 打断 / 关闭订阅者接线、按 agent 的桥接状态 |
| [`src/invariant.ts`](src/invariant.ts) | 不变式伴生插件（桥接工具为 `voice/*` 单一写入者规则自带事件门控不变式） |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从子系统参考逐步深入 seam 与事件映射决策，并指向持久音频字节的所有者。

- [实时语音会话子系统](../../../docs/subsystems/realtime.zh.md)——provider / 会话约定、音频传输与生成的 `ctx.realtime` API。
- [实时语音能力 seam](../../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md)——五包拆分、附件复用、不改 `agent-loop` 的桥接模式。
- [语音会话事件映射](../../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.zh.md)——七个 required-on-read 的 `voice/*` 事件、`VoiceAudioRef = AttachmentId` 与桥接工具单一写入者不变量。
- [`dsh-realtime` 包](../realtime/README.zh.md)——本 Consumer 注册其上的 seam。
- [`ctx.attachments` 包](../../attachment/README.zh.md)——持久音频字节的归属；通过 `VoiceAudioRef` 引用。

-----

<a id="model-experience"></a>
## 模型体验

### 请求上下文与条件

#### 模型看到什么

两个工具 schema 加入模型可见接口面：`voice_start { mode?, duration_limit_s? }` 开启实时语音会话并返回 `{ kind: 'voice-session', sessionId, providerId, mode }`；`voice_stop {}` 关闭当前会话并返回 `{ kind: 'closed' | 'no-active-session' }`。模型的 `mode` 枚举为 `['realtime', 'push-to-talk']`。当 `ctx.realtime.start()` 抛出时，Provider 选择错误码（`REALTIME_PROVIDER_CONFIGURED_MISSING` / `_CONFIGURED_UNAVAILABLE` / `_AMBIGUOUS` / `_UNAVAILABLE`）通过工具执行元数据暴露。已结束的 ASR 转写以 `user/message` 事件落地，携带 `source.kind = "voice"`，包含转写文本、会话 id 与 provider id；agent 的文本回复通过 `RealtimeSession.speak()` 回流。

##### 语音会话工具描述

```markdown
voice_start { mode?: 'realtime' | 'push-to-talk', duration_limit_s?: number }
  → { kind: 'voice-session', sessionId: string, providerId: string, mode: 'realtime' | 'push-to-talk' }

voice_stop {}
  → { kind: 'closed' | 'no-active-session' }
```

#### Token 影响

两个工具 schema 在装配时追加到请求前缀。`voice_start` 与 `voice_stop` 的描述合在一起，对打开这些工具的会话构成一个小的固定 token 成本；桥接工具本身不向每一轮增加额外的提示词或工具 schema 文本。

#### KV Cache 影响

仅追加、前缀稳定：两个工具 schema 属于已注册工具集合，在工具注册表挂载时一次性加入。先开启、再关闭、再开启一个语音会话的会话不会让请求前缀失效；只有已结束转写桥接过来的 `user/message` 事件会为那一轮增加新的请求 token。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明桥接工具在何种情况下不合适，或需要特别的运维关注。它们是当前包约束，不是通用工具桥对比，也不是任务积压。

- **多说话人会议模式**——桥接工具当前假设一个 agent 与一个语音会话。会议模式（多路音频流、说话人标签）需要单独的 Consumer 包；延期至某个 Provider 提供按说话人 API。
- **单会话 VAD 调参**——VAD 阈值当前是 Provider 级配置；按 `voice_start` 覆盖需要扩展 `RealtimeSessionStartOptions`。延期至某个 Provider 提供单会话开关。
- **TTS 音色选择**——`voice_start` 尚未暴露 TTS 音色选择器（仅使用配置的 Provider 默认值）。延期至某个 Provider 提供终端用户可选音色。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>