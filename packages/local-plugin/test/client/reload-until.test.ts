/**
 * The waiting rule behind a panel action that has already landed.
 *
 * The behaviour worth pinning is not "it retries". It is the two decisions this
 * module makes that the previous inline loop got wrong:
 *
 * - the window is a *duration* measured against the pass being waited for, so a
 *   value that arrives after several intervals still counts;
 * - a failed read is neither success nor a verdict, because the action it follows
 *   was already accepted by the host.
 *
 * The cases drive `now` rather than real timers, so "the deadline passed" is a fact
 * about the test instead of a wall-clock guess.
 *
 * @module test/client/reload-until
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RELOAD_DEADLINE_MS, RELOAD_INTERVAL_MS, reloadUntil } from '../../src/client/reload-until.ts'

/** A clock the test advances by hand, and the interval sleep advanced with it. */
function clock() {
  let value = 0
  return {
    now: () => value,
    advance: (ms: number) => { value += ms },
    at: () => value,
  }
}

describe('reloadUntil', () => {
  it('ships a window far longer than the interval it sleeps between reads', () => {
    // The defect this replaces was a window shorter than the reconcile pass. Stating
    // the relationship rather than the numbers keeps the guarantee if either moves.
    assert.ok(RELOAD_DEADLINE_MS >= RELOAD_INTERVAL_MS * 10,
      `the deadline (${String(RELOAD_DEADLINE_MS)}ms) must span many intervals (${String(RELOAD_INTERVAL_MS)}ms)`)
  })

  it('settles as soon as a read satisfies the caller', async () => {
    let reads = 0
    const settled = await reloadUntil(
      async () => { reads += 1; return 'active' },
      value => value === 'active',
      { deadlineMs: 10_000, intervalMs: 500 },
    )
    assert.equal(settled, true)
    assert.equal(reads, 1, 'the first answer already settled it')
  })

  it('keeps asking while the answer lags, which the old four-attempt window could not', async () => {
    // The row flips on the seventh read. Four attempts — the loop this replaces —
    // gave up before it. Anything that only retries a fixed handful of times fails
    // here, which is the point: the window is time, not tries.
    const c = clock()
    let reads = 0
    const settled = await reloadUntil(
      async () => { reads += 1; return reads >= 7 ? 'active' : 'removed' },
      value => value === 'active',
      {
        deadlineMs: 60_000,
        intervalMs: 500,
        now: c.now,
      },
    )
    assert.equal(settled, true, 'a row that flips on the seventh read must still count')
    assert.equal(reads, 7)
  })

  it('reports failure once the deadline passes, after asking at least once', async () => {
    const c = clock()
    let reads = 0
    const settled = await reloadUntil(
      async () => { reads += 1; c.advance(1_000); return 'removed' },
      value => value === 'active',
      { deadlineMs: 2_500, intervalMs: 500, now: c.now },
    )
    assert.equal(settled, false, 'a row that never flips is reported as not caught up')
    assert.ok(reads >= 2, `it asked more than once before giving up (asked ${String(reads)})`)
    assert.ok(c.at() >= 2_500, 'the loop stopped only after the deadline')
  })

  it('treats a failed read as neither success nor a verdict', async () => {
    // The action already landed on the host. Returning on the first failure would
    // report "not caught up" for a list that was merely unreadable this instant,
    // and swallowing it would report success for a row nobody managed to read.
    const c = clock()
    let reads = 0
    const settled = await reloadUntil(
      async () => {
        reads += 1
        if (reads <= 2) throw new Error('host is reconnecting')
        return 'active'
      },
      value => value === 'active',
      { deadlineMs: 30_000, intervalMs: 500, now: c.now },
    )
    assert.equal(settled, true, 'a read that failed twice and then answered still settles')
    assert.equal(reads, 3)
  })

  it('gives up rather than looping forever when every read fails', async () => {
    const c = clock()
    let reads = 0
    const settled = await reloadUntil(
      async () => { reads += 1; c.advance(1_000); throw new Error('still down') },
      () => true,
      { deadlineMs: 3_000, intervalMs: 500, now: c.now },
    )
    assert.equal(settled, false)
    assert.ok(reads >= 2 && reads < 100, `it asked a bounded number of times (asked ${String(reads)})`)
  })

  it('performs one read even when the window is already closed', async () => {
    // A caller that passes no time still learns the current value; returning before
    // the first attempt would report "not caught up" for a list it never asked for.
    let reads = 0
    const settled = await reloadUntil(
      async () => { reads += 1; return 'removed' },
      value => value === 'active',
      { deadlineMs: 0, intervalMs: 500, now: () => 0 },
    )
    assert.equal(settled, false)
    assert.equal(reads, 1)
  })
})

describe('a predicate that can be satisfied by a missing row', () => {
  /**
   * The shape `Restore mirror` had: look the row up by the id it carried, then ask
   * whether that row is not removed.
   *
   * Re-registering a directory mints a new workspace id, so the lookup misses,
   * `?.mirror` is `undefined`, and `undefined !== 'removed'` answers "caught up" on
   * the very first attempt — the list is never re-read and the row stays grey while
   * the host already reports `active` for that path.
   */
  type Row = { readonly id: string, readonly path: string, readonly mirror: string }
  const byId = (current: readonly Row[], id: string) => current.find(row => row.id === id)?.mirror !== 'removed'
  const byPath = (current: readonly Row[], path: string) =>
    current.some(row => row.path === path && row.mirror !== 'removed')

  it('lets the by-id form settle while the row for that path is still removed', async () => {
    // The host minted a new id; the row the caller remembers is gone from the list.
    const list: readonly Row[] = [{ id: 'new-id', path: '/tmp/project', mirror: 'removed' }]
    const settled = await reloadUntil(async () => list, value => byId(value, 'old-id'), { deadlineMs: 0, intervalMs: 1 })
    assert.equal(settled, true, 'the absence of the old id is what the old predicate counted as success')
  })

  it('refuses to settle while a row for that path is still removed', async () => {
    const list: readonly Row[] = [{ id: 'new-id', path: '/tmp/project', mirror: 'removed' }]
    const settled = await reloadUntil(async () => list, value => byPath(value, '/tmp/project'), { deadlineMs: 0, intervalMs: 1 })
    assert.equal(settled, false, 'the row is still there and still removed, whatever id it has now')
  })

  it('refuses to settle on a list where the path is momentarily absent', async () => {
    // The restore re-creates the row under a new id, so a read taken mid-flight can
    // contain no row for the path at all. "No removed row for this path" is satisfied
    // by that snapshot and stops the wait there; the row then stays grey on screen
    // while the route answers `active` for the same path.
    const settled = await reloadUntil(async () => [] as readonly Row[], value => byPath(value, '/tmp/project'), { deadlineMs: 0, intervalMs: 1 })
    assert.equal(settled, false, 'an absent row is not a restored one')
  })

  it('settles once the row for that path is no longer removed', async () => {
    const list: readonly Row[] = [{ id: 'new-id', path: '/tmp/project', mirror: 'active' }]
    const settled = await reloadUntil(async () => list, value => byPath(value, '/tmp/project'), { deadlineMs: 0, intervalMs: 1 })
    assert.equal(settled, true)
  })
})
