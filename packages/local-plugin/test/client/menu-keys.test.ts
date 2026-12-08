/**
 * The keyboard contract a `role="menu"` popup advertises.
 *
 * `HostActionMenu` renders `role="menu"` with `role="menuitem"` children, which
 * is a promise about keys as well as about roles: the ARIA menu pattern requires
 * ArrowUp/ArrowDown to walk the entries and Home/End to jump to the ends. Only
 * the first entry was focused when the menu opened, so every arrow key fell
 * through the popup's `contain` handler — which stops propagation but not the
 * browser default — and the page scrolled while focus stayed on the first entry.
 * A keyboard user could not reach the second action at all.
 *
 * The mapping and the index arithmetic are exported (`menuMoveForKey`,
 * `menuMoveTarget`) because they *are* the contract; a `react-test-renderer`
 * tree has no DOM focus to observe, so a case that "pressed ArrowDown" would end
 * up asserting on the harness. What is left in the component is one `focus()`
 * call on the node these functions choose.
 *
 * @module test/client/menu-keys
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { menuMoveForKey, menuMoveTarget, type MenuMove } from '../../src/client/HostActionMenu.tsx'

describe('menu keyboard navigation', () => {
  it('maps the four navigation keys the menu pattern names', () => {
    assert.equal(menuMoveForKey('ArrowDown'), 'next')
    assert.equal(menuMoveForKey('ArrowUp'), 'previous')
    assert.equal(menuMoveForKey('Home'), 'first')
    assert.equal(menuMoveForKey('End'), 'last')
  })

  it('hands Tab back to the page instead of walking a fixed layer', () => {
    // The popup is positioned fixed over the page, so its entries are not in the
    // document's reading order. Letting Tab continue inside it walks off the end
    // of the entries into controls the user cannot see; closing and returning to
    // the trigger keeps the tab order continuous.
    assert.equal(menuMoveForKey('Tab'), 'close')
  })

  it('claims nothing else', () => {
    // Enter, Space and every printable key belong to the entry that holds focus:
    // those are how a menu item is chosen, and swallowing them here would make
    // the menu unusable.
    for (const key of ['Enter', ' ', 'a', 'Escape', 'PageDown', 'ArrowLeft', 'F5']) {
      assert.equal(menuMoveForKey(key), null, `${key} is not a navigation key`)
    }
  })

  it('wraps at both ends so the walk never dead-ends', () => {
    // Three enabled entries. The wrap is what makes Down/Up a cycle; without it
    // the last entry would be a stop with no way to reach the first.
    assert.equal(menuMoveTarget(0, 'next', 3), 1)
    assert.equal(menuMoveTarget(1, 'next', 3), 2)
    assert.equal(menuMoveTarget(2, 'next', 3), 0, 'past the last entry it returns to the first')
    assert.equal(menuMoveTarget(0, 'previous', 3), 2, 'before the first entry it goes to the last')
    assert.equal(menuMoveTarget(1, 'previous', 3), 0)
  })

  it('jumps to either end', () => {
    assert.equal(menuMoveTarget(2, 'first', 5), 0)
    assert.equal(menuMoveTarget(0, 'last', 5), 4)
  })

  it('starts from an end when focus is not on an entry', () => {
    // -1 is the popup itself, which is a legitimate click target (its padding).
    // The next press has to land on an entry rather than be swallowed, which is
    // what a plain `index + 1` on -1 would do.
    assert.equal(menuMoveTarget(-1, 'next', 3), 0, 'down from the popup starts at the top')
    assert.equal(menuMoveTarget(-1, 'previous', 3), 2, 'up from the popup starts at the bottom')
    assert.equal(menuMoveTarget(-1, 'first', 3), 0)
    assert.equal(menuMoveTarget(-1, 'last', 3), 2)
  })

  it('answers null when the menu has no enabled entries', () => {
    // A menu whose every entry is disabled (an outdated agent disables all three
    // mutations) must not throw on a key press, and must not focus a disabled
    // button, which cannot take focus anyway.
    assert.equal(menuMoveTarget(0, 'next', 0), null)
    assert.equal(menuMoveTarget(-1, 'last', 0), null)
  })

  it('walks a single enabled entry to itself', () => {
    // With one entry, next and previous are the same place. Returning 0 rather
    // than null keeps the handler honest: it still focuses something.
    const moves: MenuMove[] = ['next', 'previous']
    for (const direction of moves) {
      assert.equal(menuMoveTarget(0, direction, 1), 0, `${direction} on one entry stays on it`)
    }
  })
})
