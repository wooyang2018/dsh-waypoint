/**
 * The plugin's one lightweight toast.
 *
 * `routing.ts` grew this first for "could not create a remote session"; the
 * archive-failure notice needs the same thing. DSH's own toast registry is not
 * reachable from here (its injection face is not public), so both callers share
 * this instead of each keeping a copy that drifts in styling or lifetime.
 *
 * @module dsh-waypoint/client/toast
 */

/** How long a toast stays on screen, in milliseconds. */
const TOAST_TTL_MS = 6_000

/**
 * Show one short, non-blocking message.
 *
 * Silently does nothing when there is no document — the mirror adapters this
 * serves also run under `node --test`, where no UI exists to notify.
 *
 * The node is a live region (`role="status"` + `aria-live="polite"`), and that
 * is a functional requirement, not decoration: several of these toasts are the
 * *only* report that something succeeded ("synced", "workspace deleted"). A bare
 * `<div>` announces nothing to a screen reader, so a blind user got no feedback
 * at all for an action whose whole result is this line. `polite` rather than
 * `assertive` because the message must not interrupt a sentence being read.
 *
 * @param text - already-localized message.
 */
export function showToast(text: string): void {
  if (typeof document === 'undefined' || typeof window === 'undefined'
    || typeof document.createElement !== 'function' || document.body == null) return
  const toast = document.createElement('div')
  toast.setAttribute('role', 'status')
  toast.setAttribute('aria-live', 'polite')
  toast.setAttribute('aria-atomic', 'true')
  toast.textContent = text
  toast.style.cssText = 'position:fixed;z-index:9999;left:50%;bottom:28px;transform:translateX(-50%);max-width:min(560px,90vw);padding:10px 14px;border-radius:10px;background:rgba(30,30,32,.96);color:#fff;font:13px/1.5 system-ui,-apple-system,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.35)'
  document.body.append(toast)
  window.setTimeout(() => { toast.remove() }, TOAST_TTL_MS)
}
