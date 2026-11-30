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
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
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
