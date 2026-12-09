/**
 * The one clipboard write this plugin performs.
 *
 * Two callers need it — the Session row menu's **Copy remote id** and the
 * workspace row menu's **Copy path** — and they had drifted: the first reported
 * a refused write through a toast, the second swallowed it and said nothing. The
 * difference is visible to the user as one menu entry that silently does nothing
 * while the other explains itself, for the same failure.
 *
 * The failure is not hypothetical on either host. A browser refuses the write
 * when the document is not a secure context or the permission was denied; the
 * DSH desktop shell's main process grants every permission except `media`, so a
 * refusal there is rarer but still possible (a locked workstation, a policy).
 * Both hosts answer with a rejected promise rather than an absent API, which is
 * why the caller learns about it instead of guessing from `typeof`.
 *
 * @module dsh-waypoint/client/clipboard
 */

/**
 * Write one string to the clipboard.
 *
 * @param text - what to copy.
 * @returns true when the platform accepted the write; false when this page has
 *   no clipboard at all or the write was refused. Callers own the wording, so
 *   the two paths report with the same toast instead of inventing separately.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return false
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
