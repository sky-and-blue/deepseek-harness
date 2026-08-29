/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-tool-voice`.
 * @module @deepseek-ai/dsh-tool-voice/invariant
 */

/* jscpd:ignore-start */
import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-tool-voice'

/** Cordis companion plugin name. */
export const name = 'tool-voice-invariant'
/** Services this companion requires before it can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the bridge owns its own WeakMap of active sessions and
 * appends `voice/*` events on the same `appendSessionEvent` transaction as the
 * corresponding `user/message` (where applicable), so the
 * `model-visible ⟺ logged` invariant for the bridge is enforced in the bridge
 * implementation rather than observed here. The Consumer also writes the
 * `source.kind = 'voice'` discriminator that downstream readers may filter on,
 * which is a producer concern, not an observation invariant.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
/* jscpd:ignore-end */
