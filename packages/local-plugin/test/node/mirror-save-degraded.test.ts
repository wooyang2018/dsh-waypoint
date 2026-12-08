/**
 * A disk that cannot take the record must not stop the mirror.
 *
 * `#followStream` wrote `mirrors.json` once per remote event, and that `await` sat
 * inside the method's own `try`. A full disk made it throw, the `catch` logged one
 * warning and returned, and the SSE loop was over: the poll kept running but
 * nothing restarted the stream until a later mount, so the mirror sat silently on
 * the last event it had received. Both arrival paths stopped at once, which is what
 * made it invisible — there was no second path left to report it.
 *
 * The write is an optimisation: the poll loop persists the same records, so the
 * stream only has to record "I could not write" and keep following. What it must
 * not do either is let that fault dress up as the remote's: the divergence check
 * compares the remote's cursor against `lastSeq`, and declaring divergence is
 * irreversible — it stops the stream, latches the runtime and writes a hole into
 * the transcript. A conclusion that expensive waits until this side can show it
 * wrote the position it is judging.
 *
 * The write fails the way a full disk fails: `mirrors.json` is replaced by a
 * directory, so the temp file is written and the rename onto that name cannot
 * land. That is a real `rename` refusal on both platforms and needs no seam in the
 * service — a hook added only for the test would be a hook the production path
 * does not take.
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

import { harness, parent } from '../support/mirror-fixture.ts'

/** A remote event before the fake host stamps it: everything but its time. */
type RawEvent = Omit<RemoteSessionEvent, 'time'>

function snapshotOf(events: RawEvent[], live = false, cursor?: number) {
  return {
    cursor: cursor ?? (events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0) + 1),
    live,
    truncated: false,
    events: events.map(event => ({ ...event, time: Date.parse('2026-12-08T00:00:00.000Z') })),
  }
}

const start = (turn: number, seq: number): RawEvent => ({ seq, type: 'turn/start', data: { turn } })
const say = (turn: number, text: string, seq: number): RawEvent => ({
  seq,
  type: 'user/message',
  data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

/** A live turn, so the mount starts the stream under test. */
const HISTORY: RawEvent[] = [start(1, 0), say(1, 'hello', 1)]
const OPEN: RawEvent[] = [start(2, 2)]

/** Wait for a condition the mirror satisfies on its own stream. */
async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

type Fixture = ReturnType<typeof harness>

/** Mount one live mirror, with the record path ready to be taken away. */
async function mounted(test: Fixture, statePath: string) {
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 3))
  await test.service.start()
  const record = Object.values((await test.state()).sessions)
    .find(candidate => candidate.remoteSessionId === parent.sessionId)
  assert.ok(record !== undefined, 'the remote Session was mirrored')
  const local = test.sessions.get(record.localSessionId)
  const runtime = test.service.runtimeForLocalSession(record.localSessionId)
  assert.ok(local !== undefined && runtime !== undefined)
  void statePath
  return { record, local, runtime }
}

/** Replace the record file with a directory, so every later write is refused. */
function fillDisk(statePath: string): void {
  rmSync(statePath, { recursive: true, force: true })
  mkdirSync(statePath)
}

/** Give the directory back to the file. */
function freeDisk(statePath: string): void {
  rmSync(statePath, { recursive: true, force: true })
}

describe('a mirror whose record cannot be written', () => {
  it('keeps following the remote instead of ending the stream', async () => {
    const test = harness()
    const statePath = join(test.stateDir, 'mirrors.json')
    try {
      const { local, runtime } = await mounted(test, statePath)
      assert.equal(runtime.persistDegraded, false, 'a healthy disk is not degraded')

      fillDisk(statePath)
      // A live event arrives through the stream, which writes per event and used to
      // end the whole loop on the first refusal.
      test.pushEvent(parent.sessionId, say(2, 'after the disk filled', 3))
      await waitFor(
        () => local.snapshotEvents().some(event => JSON.stringify(event.data).includes('after the disk filled')),
        'the event is projected even though the record could not be written',
      )
      // A second event is what separates "the loop survived" from "it finished the
      // one event it was already carrying when the write failed": an SSE iterator
      // that returned would never deliver this one.
      test.pushEvent(parent.sessionId, say(2, 'and the one after it', 4))
      await waitFor(
        () => local.snapshotEvents().some(event => JSON.stringify(event.data).includes('and the one after it')),
        'the stream kept following the remote after the record write was refused',
      )
      assert.equal(runtime.stopped, false, 'a write fault does not stop the mirror')
      assert.notEqual(runtime.stream, undefined, 'the stream is still open, not ended by the fault')
      await waitFor(() => runtime.persistDegraded, 'the fault is recorded on the runtime')
      assert.ok(
        test.warnings.some(line => /could not write the mirror record/u.test(line)),
        'the log says the record could not be written',
      )
    } finally {
      freeDisk(statePath)
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('does not latch divergence while the record it judges is not persisted', async () => {
    // The divergence check asks whether the remote's cursor is behind the mirror's
    // position, and it answers by stopping the mirror for good. `lastSeq` came from
    // a record this side may have failed to write, so while `persistDegraded` is set
    // the answer is "not yet": the remote really moving backwards is visible again on
    // the first pass after a write lands. This case sets that position directly,
    // because reaching it through the write path alone needs an earlier mount whose
    // write failed and whose record was then read back — `#transcriptBeyondRecord`
    // already repairs that shape, and the invariant here is about the latch itself.
    const test = harness()
    const statePath = join(test.stateDir, 'mirrors.json')
    let mountedRecord: Awaited<ReturnType<typeof mounted>>
    try {
      mountedRecord = await mounted(test, statePath)
      const { runtime } = mountedRecord

      fillDisk(statePath)
      test.pushEvent(parent.sessionId, say(2, 'fills the disk', 3))
      await waitFor(() => runtime.persistDegraded, 'the write failed')

      // The remote answers with a cursor behind `lastSeq`: the shape of a restarted
      // log, and equally the shape of a position this side could not persist.
      runtime.record.lastSeq = 10
      test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 2))
      await test.poll(parent.sessionId)
      assert.equal(runtime.diverged, undefined, 'a position that may not be on disk is not proof about the remote')
      assert.equal(runtime.stopped, false, 'so the mirror is not stopped on it')

      // The disk comes back and a write lands, so the same evidence now counts.
      freeDisk(statePath)
      writeFileSync(statePath, '{"version":1,"sessions":{},"workspaces":{}}')
      runtime.record.lastSeq = 3
      test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN, say(2, 'grew', 3)], true, 5))
      await test.poll(parent.sessionId)
      assert.equal(runtime.persistDegraded, false, 'a successful write clears the degraded state')
      assert.ok(
        (await readFile(statePath, 'utf8')).includes(mountedRecord.record.localSessionId),
        'and the record file holds the mirror again',
      )

      runtime.record.lastSeq = 10
      test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 2))
      await test.poll(parent.sessionId)
      assert.notEqual(runtime.diverged, undefined, 'a persisted position does still detect a log that moved back')
    } finally {
      freeDisk(statePath)
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
