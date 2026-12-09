/**
 * Where the mirror's two persistence files come from.
 *
 * `mirrors.json` is rewritten once per remote event (`#followStream`), and it
 * now carries only the record: `lastSeq` is still written with the event that
 * advanced it, the replay table is not written here at all. The table lives in
 * `mirror-windows.json`, written whole but through a merged queue.
 *
 * The save path driven here is `advance()` — the harness `poll` helper — which
 * ends in the same `#save()` the live stream calls per event. `#followStream`
 * itself is not exercised: it needs a connected follower against the fake host,
 * and the write under test is identical, so a live-follow case would only
 * duplicate this one.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { key } from '../../src/mirror/util.ts'
import { loadWindows, windowsFile } from '../../src/mirror/windows-store.ts'
import {
  REMOTE_EVENT_TIME,
  harness,
  parent,
  parentSnapshot,
} from '../support/mirror-fixture.ts'

/** The key `#state.sessions` uses for the fixture's parent Session. */
const REF = key('host-test', parent.sessionId)

/** Mount the fixture's parent Session and wait for its record to be on disk. */
async function mirror() {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the fixture must mirror the parent Session')
  return { ...test, localSessionId: record.localSessionId }
}

/**
 * Wait until the sidecar holds a table for `ref`.
 *
 * Waiting for the *file* is not enough, and that is what made this case fail on
 * macOS while passing everywhere else. `#writeRecords` awaits the `mirrors.json`
 * write but only *requests* the sidecar write (`#requestWindowsSave` kicks off a
 * merged, throttled queue), so by the time `poll()` resolves the file may be
 * absent — or present from an earlier request that snapshotted no table yet, and
 * `saveWindows` replaces the whole file each time. On a slower filesystem the
 * read then lands between those two states and finds no key.
 *
 * Nothing about the product is wrong here: a table is advisory, and the reader
 * treats a missing one as "nothing can be proved" (see `windows-store.ts`). It is
 * the case that assumed a stronger guarantee than the code gives.
 *
 * @param file - the sidecar path.
 * @param ref - the mirror key the table must be filed under.
 * @param timeoutMs - how long the write may take.
 * @returns the table, once it exists.
 */
async function waitForWindows(file: string, ref: string, timeoutMs = 5_000): Promise<Array<[number, number]>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const windows = await loadWindows(file)
    const table = windows?.[ref]
    if (table !== undefined && table.length > 0) return table
    if (Date.now() > deadline) {
      const seen = windows === undefined ? 'no readable file' : `keys ${JSON.stringify(Object.keys(windows))}`
      throw new Error(`no replay table for ${ref} in ${file} (${seen})`)
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('mirror replay-window persistence', () => {
  it('keeps the replay table out of the per-event record file', async () => {
    const test = await mirror()
    try {
      await test.poll(parent.sessionId)
      const text = await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')
      assert.equal(
        text.includes('replayWindow'),
        false,
        'the per-event file no longer carries tables',
      )
      assert.ok(text.includes('lastSeq'), 'the replay floor still travels with the record')

      const file = windowsFile(test.stateDir)
      // The wait returns the table, so "the sidecar is keyed like the mirror
      // state" and "the mount stored a table" are what it proves rather than two
      // assertions that could each be reached too early.
      const table = await waitForWindows(file, REF)
      const windows = await loadWindows(file)
      assert.ok(windows !== undefined, 'the mount wrote the sidecar')
      for (const pair of table) {
        assert.equal(pair.length, 2)
        assert.ok(
          pair.every(seq => typeof seq === 'number' && Number.isInteger(seq)),
          `a stored entry is a pair of seqs: ${JSON.stringify(pair)}`,
        )
      }
      for (let index = 1; index < table.length; index += 1) {
        assert.equal(
          table[index]![0],
          table[index - 1]![0] + 1,
          'the stored range stays contiguous on the remote side',
        )
      }
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps the mounted table across the saves that follow it', async () => {
    const test = await mirror()
    let disposed = false
    try {
      const file = windowsFile(test.stateDir)
      const mounted = await waitForWindows(file, REF)

      // Grow the remote log one event at a time, so each poll is a separate
      // save: the merged write must not lose the table a previous save stored.
      const seeded = parentSnapshot([])
      const grown = [...seeded.events]
      const additions: Array<Omit<RemoteSessionEvent, 'time'>> = [
        { seq: seeded.cursor, type: 'turn/start', data: { turn: 2 } },
        {
          seq: seeded.cursor + 1,
          type: 'user/message',
          data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] },
        },
      ]
      for (const event of additions) {
        grown.push({ ...event, time: REMOTE_EVENT_TIME })
        test.setSnapshot(parent.sessionId, {
          cursor: event.seq + 1,
          live: true,
          truncated: false,
          events: [...grown],
        })
        await test.poll(parent.sessionId)
      }

      // `dispose()` flushes the merged queue, so this reads the state after the
      // last save rather than one write behind it.
      await test.service.dispose()
      disposed = true

      const text = await readFile(join(test.stateDir, 'mirrors.json'), 'utf8')
      const record = (JSON.parse(text) as { sessions: Record<string, { lastSeq: number }> })
        .sessions[REF]
      assert.ok(record !== undefined, 'the record survived the polls')
      assert.ok(record.lastSeq > seeded.cursor, 'the polls advanced the durable replay floor')

      const final = await loadWindows(file)
      assert.ok(final !== undefined, 'the sidecar is still readable')
      const table = final[REF]
      assert.ok(table !== undefined, 'the trailing write kept the Session entry')
      assert.deepEqual(
        table.slice(0, mounted.length),
        mounted,
        'the newest table still holds every pair the mount stored',
      )
    } finally {
      if (!disposed) await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
