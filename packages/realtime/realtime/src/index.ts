/**
 * Service Definition for the realtime voice conversation capability seam (`ctx.realtime`):
 * provider registry, session lifecycle, transcript / barge-in / close event vocabulary, and the
 * selection semantics shared with {@link WebRuntime} / `ctx.shell` / `ctx.fs`. Duplicate ids are
 * rejected. At execution time, a configured provider must exist and be usable; without one,
 * exactly one usable provider is required, so selection never depends on registration order.
 *
 * Audio bytes never live in this seam — they ride on `ctx.attachments` (or any future
 * content-addressed storage) and are referenced by `VoiceAudioRef` (a branded `AttachmentId`).
 * @module @deepseek-ai/dsh-realtime
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { RealtimeProvider, RealtimeSession, RealtimeSessionStartOptions } from './types.ts'
import type {} from './events.ts'
export type { RealtimeSessionTranscriptEvent, RealtimeSessionErrorEvent, RealtimeSessionCloseEvent, RealtimeSessionBargeInEvent } from './types.ts'
export type {
  VoiceAudioRef as VoiceAudioRefType,
  VoiceSessionMode,
  VoiceSessionEndReason,
  VoiceUserTurnEvent,
  VoiceUserChunkEvent,
  VoiceAssistantChunkEvent,
  VoiceAssistantMessageEvent,
  VoiceUserInterruptEvent,
  VoiceSessionStartEvent,
  VoiceSessionEndEvent,
} from './events.ts'

export type {
  RealtimeProvider,
  RealtimeSession,
  RealtimeSessionStartOptions,
} from './types.ts'

/**
 * Reference to durable audio bytes persisted by the configured attachment backend.
 * Brand-equal to `AttachmentId`; the realtime seam does not own the bytes.
 */
export type VoiceAudioRef = AttachmentId

/**
 * Type-safe constructor for {@link VoiceAudioRef} values produced by an attachment backend.
 * @param value - backend-produced opaque identifier.
 * @returns the branded `VoiceAudioRef`.
 */
export function VoiceAudioRef(value: string): VoiceAudioRef {
  return value as VoiceAudioRef
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    realtime: RealtimeRegistry
  }
}

/**
 * Typed realtime error with a machine-routable `code` and chained `cause`. Provider-specific
 * codes are tolerated by consumers; shared codes cover unavailable, missing, unusable,
 * ambiguous, or duplicate providers, cancellation, session start failure, and provider runtime
 * failure. Tool execution surfaces the code in structured error metadata.
 */
export class RealtimeError extends HarnessError {}

/**
 * Code carried by a {@link RealtimeError}. Provider-specific codes are allowed as the underlying
 * `HarnessError` keeps its open-string type, but a fixed set is shared across providers so
 * consumers can route the common cases.
 */
export type RealtimeErrorCode =
  | 'REALTIME_DUPLICATE_PROVIDER'
  | 'REALTIME_PROVIDER_CONFIGURED_MISSING'
  | 'REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE'
  | 'REALTIME_PROVIDER_AMBIGUOUS'
  | 'REALTIME_PROVIDER_UNAVAILABLE'
  | 'REALTIME_SESSION_START_FAILED'
  | 'REALTIME_SESSION_ABORTED'
  | 'REALTIME_PROVIDER_RUNTIME_FAILURE'

/**
 * Config for the realtime seam. `provider` pins which provider wins when more than one is
 * registered and usable; omitted = auto-select when exactly one usable. Operational env
 * overrides feed the SAME field (`DSH_REALTIME_PROVIDER`) rather than introduce a hidden
 * priority chain.
 */
export interface RealtimeConfig {
  /** Explicit realtime provider id; omitted = auto-select when exactly one usable. */
  readonly provider?: string
}

/**
 * Selection inputs for execution-time provider resolution. Shared shape with `ctx.web`
 * (see `packages/web/web/src/index.ts`); reusing it keeps the four selection error codes
 * (`CONFIGURED_MISSING` / `CONFIGURED_UNAVAILABLE` / `AMBIGUOUS` / `UNAVAILABLE`) aligned.
 */
interface Selection<P> {
  readonly configuredId?: string
  readonly providers: ReadonlyMap<string, P>
}

/**
 * The realtime voice conversation service. Registered as `ctx.realtime` (one instance per
 * context).
 *
 * Selection semantics (resolved at `start()` time, never order-dependent):
 * - A configured id that is registered and `available()` → that provider.
 * - A configured id not registered → `REALTIME_PROVIDER_CONFIGURED_MISSING`.
 * - A configured id registered but unavailable →
 *   `REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE`.
 * - No id configured, exactly one registered usable provider → that provider.
 * - No id configured, multiple usable providers → `REALTIME_PROVIDER_AMBIGUOUS`.
 * - No id configured, no usable provider → `REALTIME_PROVIDER_UNAVAILABLE`.
 */
export class RealtimeRegistry extends Service {
  /**
   * Provider selection config. Operational env overrides feed the SAME field:
   * `$DSH_REALTIME_PROVIDER` is equivalent to `provider` and is NOT a hidden priority chain.
   */
  static Config: z<RealtimeConfig> = z.object({
    provider: z.string(),
  })

  private readonly providers = new Map<string, RealtimeProvider>()
  private readonly configuredId: string | undefined

  constructor(ctx: Context, config: RealtimeConfig = {}) {
    super(ctx, 'realtime')
    this.configuredId = config.provider ?? process.env.DSH_REALTIME_PROVIDER
  }

  /**
   * Register a realtime provider. Throws {@link RealtimeError} `REALTIME_DUPLICATE_PROVIDER`
   * if its id is already registered. Returns a disposer; disposed with the calling fiber.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerProvider(provider: RealtimeProvider): () => void {
    if (this.providers.has(provider.id)) {
      throw new RealtimeError(
        `a realtime provider with id "${provider.id}" is already registered`,
        'REALTIME_DUPLICATE_PROVIDER',
      )
    }
    const dispose = this.ctx.effect(function* (this: RealtimeRegistry) {
      this.providers.set(provider.id, provider)
      yield () => this.providers.delete(provider.id)
    }.bind(this), 'realtime.registerProvider()')
    return () => void dispose()
  }

  /**
   * Open one realtime voice session on the selected provider. Resolves the provider at call
   * time with the selection rules above; throws {@link RealtimeError} when the capability
   * cannot run. The returned {@link RealtimeSession} owns its lifecycle; the caller (a
   * tool-consumer plugin) is responsible for `close()` on shutdown and for forwarding the
   * typed events to the session log via `ctx.sessions`.
   * @param options - agent identity, mode, and audio transport options.
   * @returns the provider's live session.
   */
  async start(options: RealtimeSessionStartOptions): Promise<RealtimeSession> {
    const provider = this.resolveProvider({
      providers: this.providers,
      ...this.configuredId !== undefined ? { configuredId: this.configuredId } : {},
    })
    let session: RealtimeSession
    try {
      session = await provider.start(options)
    } catch (cause) {
      throw new RealtimeError(
        `realtime provider "${provider.id}" failed to start a session`,
        'REALTIME_SESSION_START_FAILED',
        { cause },
      )
    }
    return session
  }

  private resolveProvider(selection: Selection<RealtimeProvider>): RealtimeProvider {
    const { configuredId, providers } = selection
    if (configuredId !== undefined) {
      const provider = providers.get(configuredId)
      if (!provider) {
        throw new RealtimeError(
          `configured realtime provider "${configuredId}" is not registered`,
          'REALTIME_PROVIDER_CONFIGURED_MISSING',
        )
      }
      if (!provider.available()) {
        throw new RealtimeError(
          `configured realtime provider "${configuredId}" is registered but unavailable`,
          'REALTIME_PROVIDER_CONFIGURED_UNAVAILABLE',
        )
      }
      return provider
    }
    const usable = [...providers.values()].filter(provider => provider.available())
    const [single] = usable
    if (single === undefined) {
      throw new RealtimeError(
        'no usable realtime provider is registered',
        'REALTIME_PROVIDER_UNAVAILABLE',
      )
    }
    if (usable.length > 1) {
      const ids = usable.map(provider => provider.id).join(', ')
      throw new RealtimeError(
        `multiple usable realtime providers are registered (${ids}); configure one explicitly`,
        'REALTIME_PROVIDER_AMBIGUOUS',
      )
    }
    return single
  }
}

export default RealtimeRegistry

// Re-export the agent type so consumers can write `import type { Agent } from '@deepseek-ai/dsh-realtime'`
// without taking on a direct dependency on `@deepseek-ai/dsh-agent` for the type surface only.
export type { Agent }
