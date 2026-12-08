/**
 * A small action menu anchored to a trigger button.
 *
 * Rendered into a fixed layer rather than as a positioned child: the Settings
 * slot can clip overflow, and a menu inside it would be cut off near the last
 * host card. Fixed placement costs a reposition on scroll and resize, which is
 * cheaper than depending on the host container's overflow.
 *
 * @module dsh-waypoint/client/HostActionMenu
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

/** One entry in the menu. */
export interface MenuAction {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  /** Draw a divider above this entry. */
  readonly separated?: boolean
  readonly disabled?: boolean
  /**
   * Label to swap in on the first click, for an action that needs a second one.
   *
   * The second click runs it; closing the menu or pressing Escape disarms it. A
   * destructive entry earns one wordless confirmation ("确认移除？") right where the
   * decision was made, instead of a dialog somewhere else on the page.
   */
  readonly confirmLabel?: string
  readonly run: () => void
}

/** Props for {@link HostActionMenu}. */
export interface HostActionMenuProps {
  /** Accessible name for the trigger and the popup. */
  readonly label: string
  readonly actions: readonly MenuAction[]
}

/** Gap between the trigger and the popup. */
const OFFSET = 4
/** Minimum distance kept from the viewport edge. */
const MARGIN = 8

/** Which way a key press moves the focus inside the popup. */
export type MenuMove = 'next' | 'previous' | 'first' | 'last'

/**
 * The key that moves focus in the popup, if any.
 *
 * Exported and value-shaped because that is the whole ARIA menu keyboard
 * contract, and it is the part a DOM-less test can decide: whether the handler
 * then calls `focus()` on the right entry is one line, while which key means
 * which move, and whether Escape or Tab is claimed at all, is the decision worth
 * pinning. `role="menu"` without these keys describes an interface that does not
 * exist — ArrowDown used to fall through `contain`, which stops propagation but
 * not the default, so the page scrolled and focus stayed on the first entry.
 *
 * @param key - the `event.key` of the key press.
 * @returns the move it requests, `'close'` for the keys that dismiss, or `null`.
 */
export function menuMoveForKey(key: string): MenuMove | 'close' | null {
  switch (key) {
    case 'ArrowDown': return 'next'
    case 'ArrowUp': return 'previous'
    case 'Home': return 'first'
    case 'End': return 'last'
    // The menu is a fixed layer over the page. Letting Tab continue inside it
    // walks off the end of the entries into controls the user cannot see, and
    // the entries are not in the document's reading order; closing hands focus
    // back to the trigger, which keeps the tab order continuous.
    case 'Tab': return 'close'
    default: return null
  }
}

/**
 * The index a move lands on, given the enabled entries and where focus is.
 *
 * @param from - index of the entry holding focus, or -1 when focus is elsewhere
 *   (the popup itself, which is a legitimate target for a click on its padding).
 * @param direction - the move to apply.
 * @param length - how many enabled entries there are.
 * @returns the index to focus, or `null` when there is nowhere to go.
 */
export function menuMoveTarget(from: number, direction: MenuMove, length: number): number | null {
  if (length === 0) return null
  if (direction === 'first') return 0
  if (direction === 'last') return length - 1
  // -1 wraps to the far end rather than going nowhere: the first press after a
  // click on the popup's padding should land on an entry, not be swallowed.
  if (from === -1) return direction === 'next' ? 0 : length - 1
  return (from + (direction === 'next' ? 1 : -1) + length) % length
}

/**
 * Keep an event inside the popup.
 *
 * The entries are rendered inside whatever element hosted the trigger, and a
 * Settings row acts on its own click and key press. Letting one through means
 * two things happen per gesture: the entry runs, and the row behind it expands
 * or folds.
 *
 * @param event - the event to stop at the popup.
 */
function contain(event: { stopPropagation: () => void }): void {
  event.stopPropagation()
}

/**
 * Trigger button plus its popup.
 *
 * @param props - the menu label and its entries.
 * @returns the trigger and, while open, the popup layer.
 */
export function HostActionMenu({ label, actions }: HostActionMenuProps) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  /** The entry armed for its second click, if any. */
  const [confirmFor, setConfirmFor] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  /**
   * Place the popup under the trigger, right-aligned, kept inside the viewport.
   *
   * Runs before paint so the popup never flashes at the wrong spot.
   */
  const place = useCallback(() => {
    const trigger = triggerRef.current
    const popup = popupRef.current
    if (trigger === null || popup === null) return
    const anchor = trigger.getBoundingClientRect()
    const width = popup.offsetWidth
    const height = popup.offsetHeight
    const maxLeft = window.innerWidth - width - MARGIN
    const left = Math.max(MARGIN, Math.min(anchor.right - width, maxLeft))
    // Flip above the trigger when there is no room below it.
    const below = anchor.bottom + OFFSET
    const top = below + height > window.innerHeight - MARGIN && anchor.top - height - OFFSET > MARGIN
      ? anchor.top - height - OFFSET
      : below
    setPosition({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!open) { setPosition(null); return }
    place()
  }, [open, place])
  // Closing the menu disarms whatever was waiting for its second click: the
  // confirmation belongs to this opening, not to the entry forever.
  useEffect(() => {
    if (!open) setConfirmFor(null)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (popupRef.current?.contains(target) === true) return
      if (triggerRef.current?.contains(target) === true) return
      setOpen(false)
    }
    /**
     * Move focus between enabled entries.
     *
     * The key mapping and the landing index come from {@link menuMoveForKey} and
     * {@link menuMoveTarget}, which are exported because they are the part of the
     * ARIA menu pattern this popup can be held to without a browser. What is left
     * here is the DOM half: read the enabled entries, then focus the target.
     */
    const move = (from: HTMLElement | null, direction: MenuMove | 'close'): void => {
      if (direction === 'close') {
        // Tab: give focus back to the trigger so the tab order continues from the
        // control the menu was opened from, instead of walking off the end of a
        // fixed layer into entries the user cannot see.
        setOpen(false)
        triggerRef.current?.focus()
        return
      }
      const entries = popupRef.current === null
        ? []
        : [...popupRef.current.querySelectorAll<HTMLButtonElement>('button')]
          .filter(entry => !entry.disabled)
      const index = from === null ? -1 : entries.findIndex(entry => entry === from)
      const target = menuMoveTarget(index, direction, entries.length)
      if (target !== null) entries[target]?.focus()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
        return
      }
      const action = menuMoveForKey(event.key)
      if (action === null) return
      // Claim the key: the page under this fixed layer would otherwise scroll on
      // ArrowDown/ArrowUp/Home/End. That default is exactly what made the keys
      // look dead — `contain` stops propagation, not the browser's own scroll.
      event.preventDefault()
      move(event.target as HTMLElement | null, action)
    }
    // Reposition rather than close: the anchor moves with the list.
    const onScroll = (): void => { place() }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    // Focus the first entry so the menu is usable from the keyboard.
    popupRef.current?.querySelector('button')?.focus()
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [open, place])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="dshwp-button dshwp-button-small dshwp-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={event => {
          // The trigger sits inside a row whose click expands the host; without
          // this the menu would open and the row would toggle at once.
          event.stopPropagation()
          setOpen(current => !current)
        }}
      >
        ⋯
      </button>
      {open && (
        <div
          ref={popupRef}
          className="dshwp-menu"
          role="menu"
          aria-label={label}
          style={position === null
            ? { visibility: 'hidden' }
            : { top: `${position.top}px`, left: `${position.left}px` }}
          // The popup is a fixed layer, so it reads as detached from the row that
          // opened it — in the document it is still a child of that row, and the
          // row expands and folds on a click. Without this, picking an entry also
          // folded the very card the menu was opened over.
          onClick={contain}
          onKeyDown={contain}
        >
          {actions.map(action => {
            const armed = confirmFor === action.id
            return (
              <button
                key={action.id}
                type="button"
                role="menuitem"
                className={[
                  'dshwp-menu-item',
                  action.danger === true ? 'dshwp-menu-item-danger' : '',
                  action.separated === true ? 'dshwp-menu-item-separated' : '',
                ].filter(Boolean).join(' ')}
                disabled={action.disabled === true}
                onClick={() => {
                  // A destructive entry arms on the first click and runs on the
                  // second, so a menu item that removes a host cannot be one stray
                  // Enter away from doing it — and the confirmation appears where the
                  // choice was made instead of somewhere else on the page.
                  if (action.confirmLabel !== undefined && !armed) {
                    setConfirmFor(action.id)
                    return
                  }
                  setOpen(false)
                  setConfirmFor(null)
                  action.run()
                }}
              >
                {armed && action.confirmLabel !== undefined ? action.confirmLabel : action.label}
              </button>
            )
          })}
        </div>
      )}
    </>
  )
}
