/**
 * Copy templates with `{name}` parameters.
 *
 * The page and its sections all render messages this way, so the helper lives here:
 * a component should not import the whole panel to format one sentence. It stays
 * `CopyKey`-typed rather than `formatUiText`, whose keys are the host/client contract
 * for cross-process messages — these sentences never leave the browser.
 *
 * @module dsh-waypoint/client/fill
 */
import type { CopyKey, Translate } from './locale.ts'

/**
 * Fill `{name}` placeholders in a panel-local message.
 *
 * Deliberately not `formatUiText`: that one takes a `UiText` key, which is the
 * host/client contract for cross-process messages. These sentences never leave
 * the browser, so typing them as `CopyKey` keeps the shared key list honest —
 * adding them there would advertise UI-only copy as a stable error code.
 */
export function fill(t: Translate, key: CopyKey, params: Record<string, string> = {}): string {
  let value = t(key)
  for (const [name, parameter] of Object.entries(params)) value = value.replaceAll(`{${name}}`, parameter)
  return value
}
