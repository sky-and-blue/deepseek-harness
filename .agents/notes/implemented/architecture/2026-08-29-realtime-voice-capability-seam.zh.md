# Agent Note：实时语音会话能力接缝 — `ctx.realtime`、传输、音频附件与桥接模式工具

Status: implemented

[English](2026-08-29-realtime-voice-capability-seam.md) | 中文

## 问题

Harness 目前通过文本向用户暴露模型：系统提示是文本、每个工具结果是文本、会话日志是文本。想和 agent 对话的用户必须打字。行业方向是实时多模态——语音输入、语音输出，延迟足够低以支持轮换发言与打断——而模型自身的 provider 生态（OpenAI Realtime、Google geminirealtime、Anthropic 即将推出的语音通道、xAI 等）提供的传输形态 API，harness 暂未支持。

临时增加语音会让至少四个独立变化的关切耦合在一起：

1. **音频契约** —— 语音会话向消费者暴露什么（生命周期、转写事件、TTS 播放、打断）。
2. **provider** —— harness 今天对接哪种实时传输（首选 OpenAI `gpt-4o-realtime-preview`；后续自建链路）。
3. **消费者接口** —— 模型调用的 `voice_start` / `voice_stop` 工具、浏览器接入的 host WebSocket 传输，以及渲染会话卡片的 Chat 节点。
4. **存储** —— 原始 PCM、opus 帧、合成 TTS 片段存放在哪里，后续回放如何重建。

没有显式接缝，把 OpenAI 传输换成自建链路（或者换成把 ASR/LLM/TTS 拆成独立服务的 provider）会搅动面向模型的工具 schema、浏览器 Chat 节点以及会话日志投影——而这些本应在 provider 选择变更时保持稳定。接缝也提供一个地方来表达**选择语义**（配置的 id、单一可用自动选取、missing/ambiguous/unavailable 错误），与既有 [`ctx.web`](../../../../docs/capability-seams.zh.md#ctxweb--webruntime) 接缝已命名的语义一致，避免第二个能力重新发明这套词汇。

语音能力还必须与既有 agent 循环、会话日志、以及 [`architecture.md`](../../../../docs/architecture.zh.md#session-log) 中 "model-visible ⟺ logged" 不变量共存。用户说的每个字节、agent 回应的每个字节都必须能从日志重建；一个让 PCM 流只在进程内存中跑而不落日志的实时语音会话，会静默破坏回放、fork 与投影。音频数据本身又足够大，把它们内联进 `assistant/chunk` 类事件会膨胀日志；接缝需要的是**存储契约**而非仅仅事件契约。

## 决策

实时语音是一个能力接缝，遵循与 `ctx.shell`、`ctx.fs`、`ctx.subprocess`、`ctx.web`、`ctx.subagents` 相同的形态：

- **`@deepseek-ai/dsh-realtime`（`packages/realtime/realtime`）** 是 **Service Definition**。它在 `Context` 上声明 `ctx.realtime`，拥有词汇（`RealtimeSession`、`RealtimeProvider`、`RealtimeConfig`、`VoiceAudioRef`），并拥有 provider 选择语义——`available()` 检查、configured-id-vs-auto-pick、四个错误码（`CONFIG_MISSING`、`CONFIG_UNAVAILABLE`、`AMBIGUOUS`、`UNAVAILABLE`），仿照 [`ctx.web`](../../../../docs/capability-seams.zh.md#ctxweb--webruntime)。会话句柄负责生命周期（`close()`、`interrupt()`、`speak()`）、类型化事件面（`onUserTranscript`、`onUserSpeechStart`、`onError`、`onClose`），以及单次失败关闭契约：`start()` 期间抛错的 provider 不会泄露半构造会话。Service Definition 仅依赖它需要的 agent 词汇（`@deepseek-ai/dsh-agent` 中的 `Agent`）、音频引用所需的 `@deepseek-ai/dsh-attachments`，以及 `@deepseek-ai/cordis`。
- **`@deepseek-ai/dsh-realtime-openai-realtime`（`packages/realtime/realtime-openai-realtime`）** 是首个 **Service Provider**。它针对 OpenAI Realtime API（默认 `gpt-4o-realtime-preview`，可配置 voice / `vad_threshold` / `baseURL`）实现 `RealtimeProvider`；它拥有 websocket 重连阶梯、session.update 载荷构造，以及把 OpenAI 的 `response.audio.delta` / `conversation.item.input_audio_transcription.completed` 事件逐块翻译到接缝类型化事件面的逻辑。该包没有 Service Definition 已经暴露之外的面向模型的契约。
- **`@deepseek-ai/dsh-tool-voice`（`packages/realtime/tool-voice`）** 是把语音桥接进 agent 循环的 **Consumer**。它在 `ctx.tools` 上注册 `voice_start` 与 `voice_stop`；`voice_start` 打开一个 `RealtimeSession`，订阅 `onUserTranscript` 与 `onUserSpeechStart`，并把每个最终转写通过 `exec.agent.followup(createUserMessage({ source: { kind: 'voice' } }))` 桥入 agent。打断调用 `session.interrupt()` 与 `agent.cancel({ kind: 'voice-barge-in' })`。agent 的文本响应回流到 `session.speak(...)`。每个被桥接的事件通过 `voice/*` 会话事件（定义在[专用 Note](2026-08-29-voice-session-event-map.zh.md)）落到会话日志。
- **`@deepseek-ai/dsh-host-realtime-transport`（`packages/host/host-realtime-transport`）** 是线缆的 **host 半边**：`ctx.webServer` 上的 `/realtime/ws` 路由，接受浏览器 AudioWorklet 帧，按 `sessionId` 复用到正确的 `RealtimeSession`，并为 WebRTC 对端暴露 ICE 服务器。它仅依赖 `ctx.webServer` 与 `ctx.realtime`；浏览器侧永不导入 Node 协议代码。
- **`@deepseek-ai/dsh-client-realtime-chat-node`（`packages/client/client-realtime-chat-node`）** 是 **浏览器 Chat 节点**（`ConversationNodeDefinition` + `conversation.chat.node` keyed renderer），渲染语音会话卡（麦克风交互、波形、转写叠加、音频播放）并拥有把采集到的 PCM 流到 host 传输的 AudioWorklet。它是唯一接触 `getUserMedia`、`AudioContext`、`MediaRecorder`、`RTCPeerConnection` 的包。

音频数据——采集的 PCM、合成 TTS 片段、ASR 转写——流经 `ctx.attachments`（既有持久化内容寻址附件接缝），在会话事件中通过 `VoiceAudioRef`（一个 `@deepseek-ai/dsh-attachments` 的品牌化 `AttachmentId`）被引用。日志存储不透明引用和重建字节序列所需的元数据；字节本身存放在附件存储中，沿用既有的保留与过期规则——与图像及其他用户提供媒体一致。这是 LLM provider 处理图像附件使用的相同形态，所以 [`ctx.attachments`](../../../../docs/capability-seams.zh.md#ctxattachments--attachmentruntime) 已经强制执行的 "host commit-before-publish" 契约无需新接缝即可沿用。

Service Definition 拒绝了父级 [capability-seams Agent Note](2026-06-13-capability-seams.zh.md) 因同样理由拒绝的"始终合并角色"路径。首个发布携带一个 provider 与一个 consumer；拆分是因为 provider 选择独立可换（今日 OpenAI、明日自建链路）而 consumer 形态独立可换（今日工具调用驱动、明日 push-to-talk UI）。接缝面很小，现在拆分很便宜；合并会让第二个 provider 搅动所有浏览器侧和工具侧包。

Service Definition 也拒绝了 [`packages/llm`](../../../../docs/capability-seams.zh.md#ctxllm--llmadapterregistry) 使用的"把 Service Definition 折进 Consumer"路径。实时不是循环形态：agent 循环调用 `ctx.llm.stream()` 并拿到流；语音会话由模型**发起**且与循环**并行**运行，循环不拥有音频传输。把接缝与循环合并会迫使 `ctx.llm` 的每个消费者都了解实时——而 LLM 接缝刻意规避了这点。

Service Definition **不**直接依赖 `@deepseek-ai/dsh-llm`——provider 把 provider-native 帧翻译到接缝的类型化事件；消费者看不到 provider 线缆类型。一个返回 ASR 转写和 LLM token 作为独立流的自建链路仍然遵守相同的 `RealtimeProvider` 接口；provider 包负责组合。

## 备选考虑

**把语音作为 `ctx.tools` 或 `ctx.agents` 的新 `mode`。** 拒绝：语音不是工具也不是 agent——它是一个与 agent 循环并行运行的传输，拥有独立于任何单个工具调用或 turn 的音频缓冲与生命周期。把它放进 `ctx.tools` 会迫使每个语音会话穿过工具管道（`tools/pre-execute` 策略、`tools/execute` 包装、结果元数据），而 [tool execution pipeline Agent Note](../../../../.agents/notes/implemented/architecture/2026-06-11-runtime-arg-validation.zh.md) 已指出这对长跑音频传输是错误形态。放进 `ctx.agents` 会迫使每次 agent 创建都包含语音接线，无论用户是否想要。

**把语音折进 `ctx.web`（search/fetch）。** 拒绝：`ctx.web` 是请求/响应形态——一个查询进、一个正文出，无连续音频流。给 `ctx.web` 增加连续流与打断会改变它的选择语义和事件词汇。能力接缝规则为一个角色保留一套词汇；实时四个关切（转写、音频 delta、打断、传输生命周期）无法塞进 "search result" 或 "fetch body" 类型。未来按语音搜索的消费者仍可 `inject: ['web', 'realtime']` 进行组合。

**把原始 PCM 内联存储在 `assistant/chunk` 类事件中。** 拒绝：16 kHz 单声道 PCM 下一分钟对话每条流 ~1.9 MB（用户 + agent）；会话日志意在可重放 JSON 且按事件有界，[defensive-patterns](../../../../docs/defensive-patterns.zh.md#apply-bounds-to-the-complete-result) 规则对每个发射或保留值命名了字节上限。附件接缝已解决内容寻址存储、淘汰与配额；复用它只需一套保留策略。

**把 OpenAI provider 作为接缝的首个稳定面打开（而不是一个精简 Service Definition + 独立 provider 包）。** 拒绝，因为接缝不能引用 provider 线缆类型；父级 [capability-seams Note](2026-06-13-capability-seams.zh.md) 将此命名为让 consumer 与 provider 耦合的失败模式。代价仅一对包；相对未来 provider 切换带来的锁定式搅动，这一代价很小。

**把音频桥接推进循环（`agent-loop` 接受语音帧作为一等输入）。** 被 [plugins-not-loop-changes 规则](../../../../AGENTS.md#plugins-not-loop-changes) 拒绝。修改 `agent-loop` 让它了解音频传输会让每个循环变更（取消、持久化、压缩、快照）都耦合到音频传输；循环不应知道其输入来自人类键入、粘贴、followup 注入还是麦克风。桥接属于消费者边界；ASR 转写就是 user message，user message 已经是循环的输入形态。

**端到端 WebRTC（浏览器 → provider）跳过 host 传输。** 拒绝：浏览器 → provider 直连会把 provider API key 泄露到浏览器，破坏 credentials 接缝，并阻止 host 为会话代记音频事件。WebRTC 在需要 ICE 中继时仍作为 host 传输内的后备存在，但默认路径是浏览器 → host WebSocket → provider，host 拥有凭证与会话日志提交。

**把语音作为 `packages/` 之外的第三方插件。** 拒绝，理由与 `packages/llm/llm-pi-ai`（以及整个能力家族）相同：契约是产品可见且共享的，模型像看到其他工具一样看到 `voice_start` 与 `voice_stop`，且接缝的会话事件影响 fork/replay/投影。第一方接缝让我们以增量方式锚定 `SessionEventMap` 并复用既有附件存储。

## 后果

买入：实时语音成为一级能力，遵循 harness 中其他每个可换能力的相同形态；首个 provider（OpenAI Realtime）与首个 consumer（`voice_start` / `voice_stop`）独立发布；音频数据复用 `ctx.attachments`，所以保留、淘汰、配额与图像一致；agent 循环不变；会话日志仍是可信单一来源（音频引用落在 `voice/*` 事件中，依据 [event-map Note](2026-08-29-voice-session-event-map.zh.md)）；桥接模式让语音只是"另一个用户输入源"，fork/replay/投影/标题压缩全部继续工作；未来 provider（自建链路、Gemini realtime、Anthropic voice）作为同级包加入，不触及工具 schema 或浏览器代码；未来 consumer（push-to-talk UI、会议模式、语言检测）作为同级包加入，不触及 provider 或会话事件。

代价：一个新的 group（`packages/realtime/`）含五个包——一个 Service Definition、一个 MVP provider、一个 Consumer、一个 host 传输、一个浏览器 Chat 节点——以及对 `SessionEventMap` 的一项小型增量 `voice/*` 事件扩展。接缝的每个消费者必须依赖 `@deepseek-ai/dsh-realtime`（Service Definition）而非特定 provider；这由 `verify-package-paths` 与禁止 `packages/*/*/src/**` 跨组导入的 lint 强制。浏览器侧为每个活跃会话增加一个 per-session `AudioContext` 与一个 ICE/WS 句柄——[defensive-patterns](../../../../docs/defensive-patterns.zh.md#dispose-must-reach-quiescence-not-just-request-it) 释放阶梯适用：`session.close()` 必须等待传输静默（关闭 WS、排空在途音频帧、关闭 AudioContext）后才能让所属 fiber 卸载，否则重载会话会收到上一个会话的幽灵帧。`ctx.realtime` 在 `start()` 时选择 provider 与 `ctx.web` 相同，所以已配置但缺失的 provider 会以 `REALTIME_PROVIDER_CONFIGURED_MISSING` 快速失败，而非返回半个工作的会话。