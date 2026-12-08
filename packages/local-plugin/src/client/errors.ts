/**
 * Localize failures that crossed the host RPC boundary.
 *
 * Raw host messages are intentionally not rendered: they are logs/tool text and
 * may be written in the host's development language, not the user's DSH
 * locale. The stable `ui` key, then the error code, then the caller fallback are
 * used in that order.
 *
 * The code table lives in `messages.ts` (`ERROR_CODE_KEYS`), not here: the host
 * marks a failure with the same table, and a client copy of a subset is how
 * `port/invalid`, `port/forward-failed` and `mirror/unsupported` ended up
 * rendering as "operation failed" while the host could localize them.
 *
 * @module dsh-waypoint/client/errors
 */

import { uiForErrorCode, type UiText, type UiTextKey } from '../messages.ts'
import type { CopyKey, Translate } from './locale.ts'
import { RemoteUiError } from './api.ts'

/** Render one stable UI message, replacing `{param}` placeholders. */
export function formatUiText(t: Translate, text: UiText): string {
  let value = t(text.key as CopyKey)
  for (const [key, parameter] of Object.entries(text.params ?? {})) {
    value = value.replaceAll(`{${key}}`, String(parameter))
  }
  return value
}

/**
 * Render a stable code through the shared table, keeping its parameters.
 *
 * Two callers need this and neither holds an `Error`: `localizedError` reads the
 * code off a rejected RPC, and `SshDiscoveryResult.error` carries a code from a
 * scan that succeeded. Both must resolve through `ERROR_CODE_KEYS` — a second
 * table is how the client once dropped `port/invalid` and rendered "operation
 * failed" for a code the host could localize.
 *
 * `error.internal` is the table's answer for a code it does not know, and it is
 * the one answer neither caller may render: a fallback that names the operation
 * beats a sentence that names nothing.
 *
 * @param t - translator bound to this plugin's namespace.
 * @param code - the stable code the host emitted.
 * @param params - values its template substitutes.
 * @param fallback - what to say when the code has no entry.
 * @returns the sentence for this locale.
 */
export function localizedCode(
  t: Translate,
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  fallback: string = '',
): string {
  const text = uiForErrorCode(code)
  if (text.key === 'error.internal') return fallback
  return formatUiText(t, { key: text.key as UiTextKey, params })
}

/** Render one failure without leaking host-side prose. */
export function localizedError(t: Translate, failure: unknown, fallback: string): string {
  if (failure instanceof RemoteUiError) {
    if (failure.ui !== undefined) return formatUiText(t, failure.ui)
    return localizedCode(t, failure.code, {}, fallback)
  }
  return fallback
}
