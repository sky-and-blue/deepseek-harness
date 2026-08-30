# Agent Note：语音会话事件——对 `SessionEventMap` 的增量 `voice/*` 扩展，并通过对 `ctx.attachments` 的 `VoiceAudioRef` 引用

Status: implemented

[English](2026-08-29-voice-session-event-map.md) | 中文

## 问题

实时语音会话在用户与 agent 之间产生连续的双向流：用户说话，ASR 转写落入 user turn；agent 应答，TTS 片段落入 assistant turn；用户可在中途打断。会话日志是每个模型可见事实以及回放、fork、投影、压缩的可信单一来源；[architecture](../../../../docs/architecture.zh.md) 明确指出到达模型请求的一切必须从中重建，而 [fail-closed 会话事件词汇决策](../simplification/2026-08-25-fail-closed-session-event-vocabulary.zh.md) 使每个 `SessionEventMap` 成员都是读取必需项：不认识 `voice/*` 类型的读者会拒绝日志，而不是静默丢弃证据。

三个独立事实让语音会话区别于文本会话，每一点都塑造事件词汇：

1. **同时存在两条并行流。** 单一语音会话在两个不对齐的时钟上同时产生用户音频与助手音频：用户可能打断 agent；agent 可能仍在说话而用户已开始；转写在对应音频片段完成前到达。单一文本形态的 `user/message` + `assistant/message` 顺序会丢失 fork/replay/投影所需的事件间顺序。
2. **音频字节很大。** 一分钟单声道 16 kHz PCM 流约 1.9 MB；opus 在典型比特率下每分钟仍数十至数百 KB。[defensive-patterns](../../../../docs/defensive-patterns.zh.md) 规则对每个发射值应用字节上限，而既有附件接缝（[`ctx.attachments`](../../../../docs/capability-seams.zh.md)）已通过保留与配额解决内容寻址持久化——LLM provider 处理图像附件使用的同一形态。
3. **当底层音频不可识别时，`model-visible ⟺ logged` 不变量仍必须对转写成立。** 模型通过 `agent.followup(createUserMessage(...))` 喂到转写文本；日志必须以在 fork、压缩、重投影过程中存活的形态承载该文本，且回放时不依赖供应商特定的音频解码器。

如果一个语音会话让 PCM 流只在进程内存中跑而不落日志，会静默破坏回放。如果一个语音会话把原始 PCM 内联进 `assistant/chunk` 类事件，会把日志膨胀超过其字节上限。如果一个语音会话发出 `voice/*` 事件，则该事件是读取必需项：按 [fail-closed 词汇决策](../simplification/2026-08-25-fail-closed-session-event-vocabulary.zh.md)，不认识该类型的读者会拒绝日志，而不是带着残缺的语音内容继续——这是失败关闭读取的既定取舍。

## 决策

向 `SessionEventMap` 增量添加 `voice/*` 族。这些事件是读取必需项成员：生成的 `KNOWN_SESSION_EVENT_TYPES` 集合通过 `pnpm run gen-persistence-catalog` 从合并后的 map 重新生成，缺乏实时能力的读者会按 [fail-closed 词汇规则](../simplification/2026-08-25-fail-closed-session-event-vocabulary.zh.md) 拒绝含它们的日志，而不是静默丢弃证据。语音事件不属于三个 `SurfaceEventType`（`user/message`、`assistant/chunk`、`assistant/message`）；它们是会话证据事件，与 surface 事件并行，并由实时 Consumer（`dsh-tool-voice`）在桥接处翻译为 surface 词汇。实时 Provider 永不直接发 surface 事件——桥是 `user/message` 在语音场景的唯一写入者，这使 `model-visible ⟺ logged` 不变量可以通过一个 Consumer 可验证。

六种事件类型：

```
voice/session-start     { provider: string; mode: 'realtime' | 'push-to-talk'; sampleRate?: number }
voice/session-end       { reason: 'user-stop' | 'idle' | 'barge-in' | 'error'; durationMs: number; code?: string }
voice/user-turn         { audioRef: VoiceAudioRef; transcript: string; partial: false; tStartMs: number; tEndMs: number }
voice/assistant-chunk   { audioRef?: VoiceAudioRef; text?: string; partial: boolean; tStartMs: number }
voice/assistant-message { audioRef: VoiceAudioRef; text: string; tStartMs: number; tEndMs: number; interrupted?: boolean }
voice/user-interrupt    { atMs: number; resolvedAssistantMessageSeq?: number }
```

`VoiceAudioRef` 是来自 `@deepseek-ai/dsh-attachments` 的品牌化 `AttachmentId`；它标识由附件存储持久化的单个 PCM/opus 附件，沿用已经应用于用户提供媒体的保留规则。运行时 host 在追加语音事件**之前**提交附件——这正是 [`ctx.attachments`](../../../../docs/capability-seams.zh.md) 对图像附件强制执行的契约——跟随 `audioRef` 的读者发现字节已在磁盘上，永不在传输中。音频字节绝不出现在任何会话事件内。

桥（`dsh-tool-voice`）将 `voice/user-turn` 翻译为面向模型消费的 `user/message`，来源类型标记为 `{ kind: 'voice' }` 并带 `voiceEventSeq` 字段指明来源 `voice/user-turn` 事件。相应的 surface `user/message` 事件在语音事件之后的同一次 `appendSessionEvent` 调用中落地，使持久化记录同时具备两种形态：语音证据（带 `audioRef` 的 `voice/user-turn`）与模型可见输入（带文本的 `user/message`）。任何 seq 处的 fork 同时保留两者；缺乏实时能力的 fork 在恢复时拒绝日志（失败关闭）并指名第一个未知 `voice/*` 事件，使任何纯文本回退成为有意识的选择而非静默遗漏。

`voice/assistant-chunk` 在 TTS 流式传输期间携带 `partial: true`，在最终化时携带 `partial: false`。桥绝不把 `voice/assistant-chunk` 翻译为 `assistant/chunk`；实时 API 选定的 TTS 音色不是模型可见 `assistant/chunk` 信封当前承载的属性，模型已通过其文本响应的 `assistant/message` 表达。`voice/assistant-chunk` 存在是为了让未来客户端波形渲染器能对照转写时间戳回放音频，并让未来将 TTS delta 流到独立通道的 provider 能在不丢失音频的情况下持久落地。

`voice/assistant-message` 是助手文本回复的持久对应物：它承载合成音频的 `audioRef`、模型发出的 `text`，以及用于时间线对齐的 `tStartMs` / `tEndMs`。它在循环提交 `assistant/message` 之后发出，因此磁盘顺序是 `assistant/message` → `voice/assistant-message`。如果助手文本被中断，则设 `interrupted: true`；在这种情况下，下一个事件是命名 `resolvedAssistantMessageSeq` 的 `voice/user-interrupt`，使 fork 或投影能把助手消息标记为截断。

`voice/user-interrupt` 是打断标记。它命名用户开始说话时正在被合成的 `voice/assistant-message` seq，使回放能渲染 TTS 音频至打断点并在那里停止。桥还调用 `agent.cancel({ kind: 'user' })` 并在同一或下一 seq 发出一条承载打断转写的 `user/message`；日志同时保留两者。

`voice/session-start` 与 `voice/session-end` 划定会话边界并标识 provider 与模式。`voice/session-end` 在用户中途终止会话时携带 `reason: 'barge-in'`；在 `args.duration_limit_s` 无活动后自动关闭时携带 `'idle'`；在传输失败时携带稳定的 `code` 与 `'error'`。同一 agent 没有中间 `voice/session-end` 就出现新的 `voice/session-start` 被视为强制重启：先前会话的证据保留在日志中，在新会话开始所推导的关闭点上追加 `voice/session-end`。

`SESSION_FORMAT_VERSION` **不**因本次新增而升：[fail-closed 词汇决策](../simplification/2026-08-25-fail-closed-session-event-vocabulary.zh.md) 把版本升级保留给结构性变更（header 形态、信封形态、surface 事件语义、surface-op 变体），并把新增事件类型视为词汇增长——旧读者会拒绝确切的未知 `voice/*` 类型，而不是误读日志。生成的 `KNOWN_SESSION_EVENT_TYPES` 集合通过 `pnpm run gen-persistence-catalog` 从合并后的 map 重新生成；JSONL 与 SQLite 后端无需变更。

会话日志投影（`ctx.sessionProjections`）不合成语音专属投影单元——语音证据承载于既有投影单元，由浏览器 Chat 节点从类型化事件流渲染。中途打开的语音会话是已知边界：投影缓存从最近 checkpoint 与持久化尾部重放，尾部中的任何 `voice/*` 事件像其他事件一样落入 host 流。`ctx.sessionProjectionCache` 中不存在语音专属投影状态。

## 备选考虑

**在 `assistant/chunk` 类事件中内联原始 PCM。** 拒绝：[defensive-patterns](../../../../docs/defensive-patterns.zh.md) 规则对每个发射或保留值应用字节上限，每条流单分钟单声道 16 kHz PCM 约 1.9 MB。附件接缝已通过淘汰与配额解决内容寻址存储；复用它在图像、音频以及任何未来媒体类型之间维持一套保留故事。内联 PCM 还会迫使每个后端（JSONL、SQLite、BFF 线缆）学习今天并不存在的字节数组压缩策略。

**将 `voice/*` 事件标记为 required-on-read（无 `ignorable`）。** 本笔记撰写时被拒绝，因为当时的 log-versioning 规则把新事件类型默认为 *required*，并把缺失标记视为危险情形。上游的 [fail-closed 会话事件词汇决策](../simplification/2026-08-25-fail-closed-session-event-vocabulary.zh.md) 后来彻底移除了 `ignorable` 字段，并采纳的正是这一选项：每个事件类型都是读取必需项，生成的 `KNOWN_SESSION_EVENT_TYPES` 守卫在重建时拒绝未知类型。本笔记遵循该决策。

**把 `voice/assistant-chunk` 翻译成 `assistant/chunk`。** 拒绝：实时 API 的 TTS 音色与音频格式今天不是模型可见 `assistant/chunk` 信封的一部分，且 `voice/assistant-chunk` 不是模型输入——模型已经发出文本，循环已经提交 `assistant/message`。把一个翻译为另一个会让传输证据与模型可见输入混淆，并迫使每个 `assistant/chunk` 消费者去学习语音。

**把 `voice/assistant-message` 作为 `assistant/message` 的替代。** 同样理由拒绝：语音是带音频的传输，文本是模型输出。桥按顺序发出两者（同一或跟随 seq 上的 `assistant/message` 然后 `voice/assistant-message`），因此模型可见消息独立于语音证据提交；对语音一无所知的读者会在第一个 `voice/*` 事件处拒绝日志，而不是在没有音频的情况下继续。

**仅在会话被回放时才持久化 TTS 音频。** 拒绝：从中段语音 seq 的 fork 将没有音频可回放，投影重建将没有时间戳来对齐波形与转写。在语音事件上持久化 `audioRef` 让每个读者保持诚实——字节在 `ctx.attachments` 中内容寻址，引用随事件流转，保留策略仍能让它们过期。

**用实时 provider 的原生事件 id 作为持久标识符。** 拒绝：provider 事件 id 在重连时不稳定，不保证在会话生命周期内单调，并将日志耦合到某一家 provider 的 id 格式。会话日志 seq 是持久标识符；`audioRef`（品牌化的 `AttachmentId`）是字节标识符；provider id 是 Provider 可在内存中持有但不写入日志的传输证据。

## 后果

买入：语音会话成为会话日志的一部分；用户说与 agent 答的每个字节都可重建；任何 seq 处的 fork 同时承载语音证据与模型看到的 surface 文本；投影重建把语音事件与其他事件一样重放进客户端流；桥仍是 `voice/user-turn` 变为 `user/message` 的单点，这使 `model-visible ⟺ logged` 不变量可通过一个 Consumer 验证；`SESSION_FORMAT_VERSION` 不升；后端与 BFF 线缆不变。

代价：`SessionEventMap` 中新增六种 required-on-read 事件类型；一个新品牌化类型 `VoiceAudioRef`，由 `@deepseek-ai/dsh-realtime` 重导出；生成的 `KNOWN_SESSION_EVENT_TYPES` 集合新增六项；实时 Consumer 必须**先于**相应 surface 事件在同一次 `appendSessionEvent` 调用中追加语音事件，因此它们之间的崩溃不会把 `voice/*` 事件孤立于其 surface 对应之外（`agent-loop` 中的持久中止已处理 surface 半边；桥为 voice 半边加上同样的失败关闭模式）。在 `voice/session-start` 落地前失败的语音会话不发出任何东西——缺乏 `voice/session-start` 本身就是会话从未开始的信号，这与既有规则一致：一次 `appendSessionEvent` 失败会被记录，会话在没有缺失记录的情况下继续。

## 测试

本 MVP 附带桥接工具的真实入口路径测试，位于 `packages/realtime/tool-voice/tests/tool-voice.spec.ts`；它用 `MockRealtimeProvider` fixture 引导实时 seam，并断言增量 `voice/*` 事件流以及桥接到 user/message 的翻译与持久化会话日志的一致性。落地 `examples/realtime-demo/` 的后续 commit 将添加一个无密钥 `voice-bridge` 快照，锁定一次 MVP 会话的已组装转写与事件顺序。该后续不改变 seam 的公共接口；桥接测试已覆盖本 Agent Note 所守的模型可见行为。