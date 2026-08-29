# Agent Note：语音会话事件——对 `SessionEventMap` 的增量 `voice/*` 扩展，并通过对 `ctx.attachments` 的 `VoiceAudioRef` 引用

Status: implemented

[English](2026-08-29-voice-session-event-map.md) | 中文

## 问题

实时语音会话在用户与 agent 之间产生连续的双向流：用户说话，ASR 转写落入 user turn；agent 应答，TTS 片段落入 assistant turn；用户可在中途打断。会话日志是每个模型可见事实以及回放、fork、投影、压缩的可信单一来源；[architecture](../../../../docs/architecture.zh.md#session-log) 明确指出到达模型请求的一切必须从中重建，而 [log-versioning Agent Note](2026-08-10-session-log-version-mechanism.zh.md) 明确指出日志通过添加事件类型来增长，新增事件在信封中携带 `ignorable: true`。

三个独立事实让语音会话区别于文本会话，每一点都塑造事件词汇：

1. **同时存在两条并行流。** 单一语音会话在两个不对齐的时钟上同时产生用户音频与助手音频：用户可能打断 agent；agent 可能仍在说话而用户已开始；转写在对应音频片段完成前到达。单一文本形态的 `user/message` + `assistant/message` 顺序会丢失 fork/replay/投影所需的事件间顺序。
2. **音频字节很大。** 一分钟单声道 16 kHz PCM 流约 1.9 MB；opus 在典型比特率下每分钟仍数十至数百 KB。[defensive-patterns](../../../../docs/defensive-patterns.zh.md#apply-bounds-to-the-complete-result) 规则对每个发射值应用字节上限，而既有附件接缝（[`ctx.attachments`](../../../../docs/capability-seams.zh.md#ctxattachments--attachmentruntime)）已通过保留与配额解决内容寻址持久化——LLM provider 处理图像附件使用的同一形态。
3. **当底层音频不可识别时，`model-visible ⟺ logged` 不变量仍必须对转写成立。** 模型通过 `agent.followup(createUserMessage(...))` 喂到转写文本；日志必须以在 fork、压缩、重投影过程中存活的形态承载该文本，且回放时不依赖供应商特定的音频解码器。

如果一个语音会话让 PCM 流只在进程内存中跑而不落日志，会静默破坏回放。如果一个语音会话把原始 PCM 内联进 `assistant/chunk` 类事件，会把日志膨胀超过其字节上限。如果一个语音会话发出 `voice/*` 事件却不带 `ignorable: true`，则每个既有 runtime 都会拒绝解释日志，因为 [log-versioning 决策](2026-08-10-session-log-version-mechanism.zh.md) 把新事件类型默认为 *required*——缺失标记是危险的默认值：读者要么过度拒绝（每个旧 harness 拒绝一个本可恢复的会话），更糟的是，读者会静默跳过语音内容并产生一个残缺的回放。

## 决策

向 `SessionEventMap` 增量添加 `voice/*` 族。每个语音事件在信封中携带 `ignorable: true`，使既有读者把未知语音事件当作无操作而非拒绝日志；未挂载实时能力的既有读者看到无间隙的纯文本重建——这对他们是正确的。语音事件不属于三个 `SurfaceEventType`（`user/message`、`assistant/chunk`、`assistant/message`）；它们是会话证据事件，与 surface 事件并行，并由实时 Consumer（`dsh-tool-voice`）在桥接处翻译为 surface 词汇。实时 Provider 永不直接发 surface 事件——桥是 `user/message` 在语音场景的唯一写入者，这使 `model-visible ⟺ logged` 不变量可以通过一个 Consumer 可验证。

六种事件类型，全部携带 `ignorable: true`：

```
voice/session-start     { provider: string; mode: 'realtime' | 'push-to-talk'; sampleRate?: number }
voice/session-end       { reason: 'user-stop' | 'idle' | 'barge-in' | 'error'; durationMs: number; code?: string }
voice/user-turn         { audioRef: VoiceAudioRef; transcript: string; partial: false; tStartMs: number; tEndMs: number }
voice/assistant-chunk   { audioRef?: VoiceAudioRef; text?: string; partial: boolean; tStartMs: number }
voice/assistant-message { audioRef: VoiceAudioRef; text: string; tStartMs: number; tEndMs: number; interrupted?: boolean }
voice/user-interrupt    { atMs: number; resolvedAssistantMessageSeq?: number }
```

`VoiceAudioRef` 是来自 `@deepseek-ai/dsh-attachments` 的品牌化 `AttachmentId`；它标识由附件存储持久化的单个 PCM/opus 附件，沿用已经应用于用户提供媒体的保留规则。运行时 host 在追加语音事件**之前**提交附件——这正是 [`ctx.attachments`](../../../../docs/capability-seams.zh.md#ctxattachments--attachmentruntime) 对图像附件强制执行的契约——跟随 `audioRef` 的读者发现字节已在磁盘上，永不在传输中。音频字节绝不出现在任何会话事件内。

桥（`dsh-tool-voice`）将 `voice/user-turn` 翻译为面向模型消费的 `user/message`，来源类型标记为 `{ kind: 'voice' }` 并带 `voiceEventSeq` 字段指明来源 `voice/user-turn` 事件。相应的 surface `user/message` 事件在语音事件之后的同一次 `appendSessionEvent` 调用中落地，使持久化记录同时具备两种形态：语音证据（带 `audioRef` 的 `voice/user-turn`）与模型可见输入（带文本的 `user/message`）。任何 seq 处的 fork 同时保留两者；缺乏实时能力的 fork 仍看到 `user/message` 文本并在恢复时重新发出同一转写；语音证据是 `ignorable`，因此 fork 不会拒绝。

`voice/assistant-chunk` 在 TTS 流式传输期间携带 `partial: true`，在最终化时携带 `partial: false`。桥绝不把 `voice/assistant-chunk` 翻译为 `assistant/chunk`；实时 API 选定的 TTS 音色不是模型可见 `assistant/chunk` 信封当前承载的属性，模型已通过其文本响应的 `assistant/message` 表达。`voice/assistant-chunk` 存在是为了让未来客户端波形渲染器能对照转写时间戳回放音频，并让未来将 TTS delta 流到独立通道的 provider 能在不丢失音频的情况下持久落地。

`voice/assistant-message` 是助手文本回复的持久对应物：它承载合成音频的 `audioRef`、模型发出的 `text`，以及用于时间线对齐的 `tStartMs` / `tEndMs`。它在循环提交 `assistant/message` 之后发出，因此磁盘顺序是 `assistant/message` → `voice/assistant-message`。如果助手文本被中断，则设 `interrupted: true`；在这种情况下，下一个事件是命名 `resolvedAssistantMessageSeq` 的 `voice/user-interrupt`，使 fork 或投影能把助手消息标记为截断。

`voice/user-interrupt` 是打断标记。它命名用户开始说话时正在被合成的 `voice/assistant-message` seq，使回放能渲染 TTS 音频至打断点并在那里停止。桥还调用 `agent.cancel({ kind: 'voice-barge-in' })` 并在同一或下一 seq 发出一条承载打断转写的 `user/message`；日志同时保留两者。

`voice/session-start` 与 `voice/session-end` 划定会话边界并标识 provider 与模式。`voice/session-end` 在用户中途终止会话时携带 `reason: 'barge-in'`；在 `args.duration_limit_s` 无活动后自动关闭时携带 `'idle'`；在传输失败时携带稳定的 `code` 与 `'error'`。同一 agent 没有中间 `voice/session-end` 就出现新的 `voice/session-start` 被视为强制重启：先前会话的证据保留在日志中，在新会话开始所推导的关闭点上追加 `voice/session-end`。

`SESSION_FORMAT_VERSION` **不**因本次新增而升。[log-versioning 决策](2026-08-10-session-log-version-mechanism.zh.md) 明确指出：升版本发生于结构性变更（header 形态、信封形态、surface 事件语义、surface-op 变体）。新的 `ignorable` 事件类型是文档化的词汇增长路径，由合并后的 `SessionEventMap` 重新生成的 `KNOWN_SESSION_EVENT_TYPES` 集合针对未知类型做防护，而缺乏 `dsh-realtime` 挂载的读者仍能干净地解析日志。目录生成器以及 JSONL/SQLite 后端都已读取 `ignorable`（v0 之后）；无需后端变更。

会话日志投影（`ctx.sessionProjections`）不合成语音专属投影单元——语音证据承载于既有投影单元，由浏览器 Chat 节点从类型化事件流渲染。中途打开的语音会话是已知边界：投影缓存从最近 checkpoint 与持久化尾部重放，尾部中的任何 `voice/*` 事件像其他事件一样落入 host 流。`ctx.sessionProjectionCache` 中不存在语音专属投影状态。

## 备选考虑

**在 `assistant/chunk` 类事件中内联原始 PCM。** 拒绝：[defensive-patterns](../../../../docs/defensive-patterns.zh.md#apply-bounds-to-the-complete-result) 规则对每个发射或保留值应用字节上限，每条流单分钟单声道 16 kHz PCM 约 1.9 MB。附件接缝已通过淘汰与配额解决内容寻址存储；复用它在图像、音频以及任何未来媒体类型之间维持一套保留故事。内联 PCM 还会迫使每个后端（JSONL、SQLite、BFF 线缆）学习今天并不存在的字节数组压缩策略。

**将 `voice/*` 事件标记为 required-on-read（无 `ignorable`）。** 拒绝，因为 [log-versioning 决策](2026-08-10-session-log-version-mechanism.zh.md) 指出该默认是危险的——遗忘标记会静默损坏一个恢复的会话。默认是 *required*，因此每个语音事件需要显式的 `ignorable: true` 信封字段；随后 `KNOWN_SESSION_EVENT_TYPES` 集合从合并后的 map 重新生成，任何缺乏实时能力的读者仍能恢复纯文本会话。

**把 `voice/assistant-chunk` 翻译成 `assistant/chunk`。** 拒绝：实时 API 的 TTS 音色与音频格式今天不是模型可见 `assistant/chunk` 信封的一部分，且 `voice/assistant-chunk` 不是模型输入——模型已经发出文本，循环已经提交 `assistant/message`。把一个翻译为另一个会让传输证据与模型可见输入混淆，并迫使每个 `assistant/chunk` 消费者去学习语音。

**把 `voice/assistant-message` 作为 `assistant/message` 的替代。** 同样理由拒绝：语音是带音频的传输，文本是模型输出。桥按顺序发出两者（同一或跟随 seq 上的 `assistant/message` 然后 `voice/assistant-message`），因此一无所知的读者仍看到模型可见消息，且语音证据是 `ignorable`。

**仅在会话被回放时才持久化 TTS 音频。** 拒绝：从中段语音 seq 的 fork 将没有音频可回放，投影重建将没有时间戳来对齐波形与转写。在语音事件上持久化 `audioRef` 让每个读者保持诚实——字节在 `ctx.attachments` 中内容寻址，引用随事件流转，保留策略仍能让它们过期。

**用实时 provider 的原生事件 id 作为持久标识符。** 拒绝：provider 事件 id 在重连时不稳定，不保证在会话生命周期内单调，并将日志耦合到某一家 provider 的 id 格式。会话日志 seq 是持久标识符；`audioRef`（品牌化的 `AttachmentId`）是字节标识符；provider id 是 Provider 可在内存中持有但不写入日志的传输证据。

## 后果

买入：语音会话成为会话日志的一部分；用户说与 agent 答的每个字节都可重建；任何 seq 处的 fork 同时承载语音证据与模型看到的 surface 文本；投影重建把语音事件与其他事件一样重放进客户端流；桥仍是 `voice/user-turn` 变为 `user/message` 的单点，这使 `model-visible ⟺ logged` 不变量可通过一个 Consumer 验证；`SESSION_FORMAT_VERSION` 不升；后端与 BFF 线缆不变。

代价：`SessionEventMap` 中新增六种事件类型（增量的，`ignorable: true`）；一个新品牌化类型 `VoiceAudioRef`，由 `@deepseek-ai/dsh-realtime` 重导出；生成的 `KNOWN_SESSION_EVENT_TYPES` 集合新增六项；实时 Consumer 必须**先于**相应 surface 事件在同一次 `appendSessionEvent` 调用中追加语音事件，因此它们之间的崩溃不会把 `voice/*` 事件孤立于其 surface 对应之外（`agent-loop` 中的持久中止已处理 surface 半边；桥为 voice 半边加上同样的失败关闭模式）。在 `voice/session-start` 落地前失败的语音会话不发出任何东西——缺乏 `voice/session-start` 本身就是会话从未开始的信号，这与既有规则一致：一次 `appendSessionEvent` 失败会被记录，会话在没有缺失记录的情况下继续。

## 测试

`packages/realtime/realtime/tests/session-events.spec.ts` 覆盖信封（`ignorable: true`、品牌化 `VoiceAudioRef`）、通过 JSONL 与 SQLite 的事件载荷往返、有序追加（同一调用上的语音事件然后 surface 事件），以及强制重启规则（没有中间 `voice/session-end` 就出现新的 `voice/session-start` 在新会话开始处关闭）。`packages/realtime/tool-voice/tests/bridge.spec.ts` 覆盖 `voice/user-turn` 到 `user/message` 的翻译、`voice/user-interrupt` → `agent.cancel` + 新 `user/message` 序列，以及 `voice/assistant-message` 上的 `interrupted: true` 标记。`examples/realtime-demo/tests/snapshots/` 中的无密钥 `voice-bridge` 快照锁定一次 MVP 会话的已组装转写与事件顺序。