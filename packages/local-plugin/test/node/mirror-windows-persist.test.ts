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

/** Wait for the sidecar, written off the event path, to appear. */
async function waitForWindows(file: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await readFile(file, 'utf8')
      return
    } catch {
      if (Date.now() > deadline) throw new Error(`no mirror window file at ${file}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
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
      await waitForWindows(file)
      const windows = await loadWindows(file)
      assert.ok(windows !== undefined, 'the mount wrote the sidecar')
      const table = windows[REF]
      assert.ok(table !== undefined, 'the sidecar is keyed like the mirror state')
      assert.ok(table.length > 0, 'the mount stored a table')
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
      await waitForWindows(file)
      const mounted = (await loadWindows(file))?.[REF]
      assert.ok(mounted !== undefined && mounted.length > 0, 'the mount stored a table')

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
