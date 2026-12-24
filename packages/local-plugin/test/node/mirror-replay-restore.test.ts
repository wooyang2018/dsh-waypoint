/**
 * A saved replay table is a claim, not a fact. These cases pin what the pure
 * pairwise check accepts: only pairs whose remote and local event types still
 * agree, a window shrunk to what the snapshot can prove, and refusal of the
 * whole table on one disagreement.
 *
 * @module test/mirror-replay-restore
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { restoreReplayMapping } from '../../src/mirror/replay-restore.ts'

function types(entries: readonly (readonly [number, string])[]): Map<number, string> {
  return new Map(entries)
}

describe('restoring a replay table', () => {
  it('returns nothing for absent or empty pairs without consulting event types', () => {
    const absent = restoreReplayMapping(undefined, types([[0, 'user/message']]), types([[0, 'user/message']]))
    assert.equal(absent, undefined)
    const empty = restoreReplayMapping([], types([[0, 'user/message']]), types([[0, 'user/message']]))
    assert.equal(empty, undefined)
    const mismatchedButEmpty = restoreReplayMapping([], types([[0, 'user/message']]), types([[0, 'turn/end']]))
    assert.equal(mismatchedButEmpty, undefined, 'no saved pair means nothing to verify or reject')
  })

  it('keeps an increasing mapping and reports its remote bounds from the verified pairs', () => {
    const remote = types([[10, 'user/message'], [11, 'assistant/message'], [12, 'turn/end']])
    const local = types([[4, 'user/message'], [7, 'assistant/message'], [9, 'turn/end']])
    const restored = restoreReplayMapping([[10, 4], [11, 7], [12, 9]], remote, local)
    assert.ok(restored !== undefined)
    assert.deepEqual([...restored.mapping], [[10, 4], [11, 7], [12, 9]])
    assert.deepEqual(restored.window, { first: 10, last: 12 })
    restored.mapping.set(13, 10)
    assert.equal(restored.mapping.get(13), 10, 'the result is a fresh mutable map for the runtime')
    assert.equal(remote.has(13), false)
  })

  it('drops pairs the snapshot no longer reaches and shrinks the window to the provable range', () => {
    const remote = types([[20, 'assistant/message'], [22, 'turn/end']])
    const local = types([[11, 'assistant/message'], [14, 'turn/end']])
    const restored = restoreReplayMapping([[18, 9], [19, 10], [20, 11], [21, 13], [22, 14]], remote, local)
    assert.ok(restored !== undefined)
    assert.deepEqual([...restored.mapping], [[20, 11], [22, 14]], 'only pairs present in the current snapshot survive')
    assert.deepEqual(restored.window, { first: 20, last: 22 }, 'bounds name remote seqs, not local seqs')
  })

  it('rejects the whole table when any verifiable pair disagrees with its local event type', () => {
    const remote = types([[10, 'user/message'], [11, 'assistant/message'], [12, 'turn/end']])
    const local = types([[4, 'user/message'], [7, 'assistant/message'], [9, 'user/message']])
    assert.equal(restoreReplayMapping([[10, 4], [11, 7], [12, 9]], remote, local), undefined)
    assert.equal(
      restoreReplayMapping([[10, 4], [12, 9], [11, 7]], remote, local),
      undefined,
      'the mismatch is rejected regardless of pair order',
    )
  })

  it('rejects the whole table when a local seq the remote still proves is absent locally', () => {
    const remote = types([[30, 'turn/end']])
    assert.equal(restoreReplayMapping([[30, 8]], remote, types([])), undefined)
  })

  it('returns nothing when every saved pair falls outside the remote snapshot', () => {
    const remote = types([[50, 'turn/end']])
    const local = types([[10, 'turn/end']])
    assert.equal(restoreReplayMapping([[40, 8], [41, 9]], remote, local), undefined)
  })

  it('checks only saved pairs and never accepts extra event types by position', () => {
    const remote = types([[1, 'a'], [2, 'b'], [3, 'c']])
    const local = types([[0, 'a'], [1, 'b'], [2, 'c']])
    const restored = restoreReplayMapping([[2, 1]], remote, local)
    assert.ok(restored !== undefined)
    assert.deepEqual([...restored.mapping], [[2, 1]])
    assert.deepEqual(restored.window, { first: 2, last: 2 })
  })
})
