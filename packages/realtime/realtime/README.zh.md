---
description: "实时语音会话能力 seam（`ctx.realtime`）：provider 注册表、会话生命周期、转写 / 打断 / 关闭事件词汇与 provider 选择语义，面向新增 Provider 或 Consumer 的插件作者。"
kind: "package-reference"
---

# @deepseek-ai/dsh-realtime

[English](README.md) | 中文

## 概述

`dsh-realtime` 是实时语音会话能力 seam。它本身并非面向用户：它注册 `ctx.realtime`、声明 `voice/*` 的 `SessionEventMap` 成员，并定义与 `ctx.web` 共享的 provider 选择语义。模型从不直接调用其 API——由 `dsh-tool-voice` 等 Consumer 调用。当你正在编写新的实时 Provider 或 Consumer、需要 seam 时选择本包；它既不带 provider，也不自带模型可见工具。尚无已发布组合启用它：在 Provider 挂载前 `voice_start` 无法开启会话。Provider 选择沿用 `ctx.web`：配置 id 注册且 `available()` 时胜出，否则取唯一可用 provider，否则抛出四个稳定错误码之一。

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

当组合需要实时语音能力时挂载本 seam：Provider 通过 `ctx.realtime.registerProvider` 注册，Consumer（如 `dsh-tool-voice`）通过 `ctx.realtime.start()` 开启会话。Seam 持有 provider 选择、会话生命周期与类型化事件面；音频字节存放在 `ctx.attachments`，通过 `VoiceAudioRef` 引用。

### 何时选择

当你正在为语音能力 seam 编写实时 Provider 或模型可见 Consumer 时选择本包。任何需要在 `ctx.realtime` 上注册、声明新的 `voice/*` 会话事件、或把 provider 选择错误码接入工具执行面的插件都应归属此处。Consumer 仅依赖本包，绝不依赖具体 Provider；该边界由 `verify-package-paths` 强制。

### 最小配置

在组合中加载本包；`voice_start` 解析会话前还需挂载 Provider 与 Consumer（如 `dsh-tool-voice`）。唯一的 `Config` 字段在多个 provider 注册且 `available()` 时钉住所选 Provider；同一字段由 `$DSH_REALTIME_PROVIDER` 覆盖，且环境变量覆盖等价于该配置字段，并非隐藏的优先级链。

```yaml
- name: '@deepseek-ai/dsh-realtime'
  config:
    provider: openai-realtime
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `provider` | 必填 | 显式实时 Provider id；缺省 = 仅有一个可用 Provider 时自动选择。 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-realtime)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 扩展点

| 目标 | 机制 |
|---|---|
| 新增实时 Provider（Realtime API 厂商） | 实现 `RealtimeProvider`，通过 `ctx.realtime.registerProvider` 注册；选择沿用 `ctx.web` 语义。 |
| 新增模型可见语音工具（push-to-talk、会议模式） | 在 `packages/realtime/tool-*` 下新建 Consumer 包；只依赖 `@deepseek-ai/dsh-realtime`，绝不依赖具体 Provider。 |
| 持久捕获音频字节 | 复用 `ctx.attachments`；通过 `VoiceAudioRef`（与 `AttachmentId` brand-equal）引用。 |
| 暴露新会话事件 | 以 required-on-read 成员加入 `SessionEventMap`；通过 `pnpm run gen-persistence-catalog` 重新生成 `KNOWN_SESSION_EVENT_TYPES`；`SESSION_FORMAT_VERSION` 不递增。 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释 seam 的设计并指出实现它的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计概念

Service Definition 持有 provider 注册表、会话生命周期与选择语义。Providers 实现 `RealtimeProvider`；Consumers 消费 `RealtimeSession`。桥接工具（`dsh-tool-voice`）是 `voice/*` 会话事件的唯一写入者，也是把 ASR 转写翻译为 `user/message` 的唯一角色——seam 本身既不发布独立观察流，也不携带运行时不变式。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：`RealtimeRegistry` 服务、`RealtimeConfig`、`RealtimeError`、provider 选择规则、`registerProvider` / `start` |
| [`src/types.ts`](src/types.ts) | `RealtimeProvider`、`RealtimeSession`、`RealtimeSessionStartOptions`，以及转写 / 打断 / 错误 / 关闭事件类型 |
| [`src/events.ts`](src/events.ts) | `SessionEventMap` 的 `voice/*` 附加成员（`session-start`、`session-end`、`user-chunk`、`user-turn`、`assistant-chunk`、`assistant-message`、`user-interrupt`） |
| [`src/invariant.ts`](src/invariant.ts) | 不变式伴生插件（无运行时不变式；选择与生命周期在每次调用时强制） |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享子系统参考逐步深入 seam 与附加会话事件背后的决策证据。

- [实时语音会话子系统](../../../docs/subsystems/realtime.zh.md)——provider / 会话约定、音频传输与生成的 `ctx.realtime` API。
- [实时语音能力 seam](../../../.agents/notes/implemented/architecture/2026-08-29-realtime-voice-capability-seam.zh.md)——五包拆分、附件复用、不改 `agent-loop` 的桥接模式。
- [语音会话事件映射](../../../.agents/notes/implemented/architecture/2026-08-29-voice-session-event-map.zh.md)——六个 required-on-read 的 `voice/*` 事件、`VoiceAudioRef = AttachmentId` 与桥接工具单一写入者不变量。
- [能力 seam](../../../docs/capability-seams.zh.md)——本 seam 遵循的 Service Definition / Service Provider / Consumer 拆分。
- [`dsh-tool-voice` 包](../tool-voice/README.zh.md)——通过 `ctx.realtime.start()` 开启 `RealtimeSession` 的首个 Consumer。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-tool-voice`——它注册 `voice_start` 与 `voice_stop` 工具，并把 ASR 转写桥入 agent 循环。

#### KV Cache 影响

独立：seam 本身既不注册系统提示词片段，也不注册工具 schema，因此不改变请求前缀。跨请求的 Provider 可用性不变；以同一 id 注册的第二个 Provider 替换同一个 id-keyed 前缀锚点，不会破坏已经可复用的前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明本 seam 在何种情况下不合适，或需要特别的运维关注。它们是当前包约束，不是通用能力 seam 对比，也不是任务积压。

- **混合模态下的 Provider 选择**——seam 只把 `mode: 'realtime' | 'push-to-talk'` 作为唯一轴；若未来某个 Provider 仅支持 `push-to-talk`，则 `mode: 'realtime'` 的调用者会静默地 `available()` 失败。延期至第二个 Provider 暴露不同的 mode 集合。
- **单会话 VAD 调参**——VAD 阈值当前是 Provider 级配置，而非按 `start()` 的选项；单会话覆盖需要扩展 `RealtimeSessionStartOptions`。延期至某个 Provider 提供单会话开关。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>