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

import { uiForErrorCode, type UiText } from '../messages.ts'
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

/** Render one failure without leaking host-side prose. */
export function localizedError(t: Translate, failure: unknown, fallback: string): string {
  if (failure instanceof RemoteUiError) {
    if (failure.ui !== undefined) return formatUiText(t, failure.ui)
    // `uiForErrorCode` answers `error.internal` for a code it does not know,
    // which is the one answer this function must not render: the caller's
    // fallback names the operation that failed, while "internal" does not.
    const text = uiForErrorCode(failure.code)
    if (text.key !== 'error.internal') return formatUiText(t, text)
  }
  return fallback
}
