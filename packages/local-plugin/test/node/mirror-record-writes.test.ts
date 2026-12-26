/**
 * Session progress is in memory; `mirrors.json` holds workspace bindings only.
 *
 * The event path used to rewrite the whole workspace document once per streamed
 * event (and again on every poll that advanced `lastSeq`), even though neither
 * path changed anything the file contains. That write sat inside the stream's
 * own `try`, so a full disk also ended the stream. These cases pin the contract:
 * following and catching up never touch the record file, while a real binding
 * change still persists it, and divergence is judged from the in-memory floor.
 *
 * The file is made unwritable the way a full disk refuses it: `mirrors.json` is
 * replaced by a directory, so a temp+rename write cannot land. That needs no
 * seam in the service; any attempted write is observable as a warning and as the
 * directory being replaced or reported.
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, statSync } from 'node:fs'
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

function wroteRecord(warnings: readonly string[]): boolean {
  return warnings.some(line => /could not write|mirror record|mirrors\.json|persist workspace title/u.test(line))
}

describe('session progress does not write mirrors.json', () => {
  it('projects streamed events and a polling catch-up with the record path unwritable', async () => {
    const test = harness()
    const statePath = join(test.stateDir, 'mirrors.json')
    try {
      const { local, runtime } = await mounted(test, statePath)
      assert.equal(runtime.record.lastSeq, 3, 'the seed set the floor in memory')
      fillDisk(statePath)

      test.pushEvent(parent.sessionId, say(2, 'after the disk filled', 3))
      await waitFor(
        () => local.snapshotEvents().some(event => JSON.stringify(event.data).includes('after the disk filled')),
        'the first streamed event is projected',
      )
      test.pushEvent(parent.sessionId, say(2, 'and the one after it', 4))
      await waitFor(
        () => local.snapshotEvents().some(event => JSON.stringify(event.data).includes('and the one after it')),
        'the stream keeps following after the first event',
      )
      assert.equal(runtime.record.lastSeq, 5, 'streamed events advance the in-memory floor')
      assert.notEqual(runtime.stream, undefined, 'the stream is still open')

      // A poll that advances `lastSeq` is session progress too, not a binding change.
      const polled = [...HISTORY, ...OPEN, say(2, 'streamed one', 3), say(2, 'streamed two', 4), say(2, 'arrived by poll', 5)]
      test.setSnapshot(parent.sessionId, snapshotOf(polled, true, 6))
      await test.poll(parent.sessionId)
      assert.ok(
        local.snapshotEvents().some(event => JSON.stringify(event.data).includes('arrived by poll')),
        'the polling catch-up is projected',
      )
      assert.equal(runtime.record.lastSeq, 6, 'the poll advances the in-memory floor')
      assert.equal(runtime.stopped, false, 'neither path stops the mirror')
      assert.ok(statSync(statePath).isDirectory(), 'no write replaced the record path')
      assert.equal(wroteRecord(test.warnings), false, `no record-write warning: ${test.warnings.join(' | ')}`)
    } finally {
      freeDisk(statePath)
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('still persists a real workspace binding change', async () => {
    const test = harness()
    const statePath = join(test.stateDir, 'mirrors.json')
    try {
      await mounted(test, statePath)
      fillDisk(statePath)
      test.pushEvent(parent.sessionId, say(2, 'progress only', 3))
      await waitFor(
        () => test.service.mirrorRecords().some(record => record.lastSeq === 4),
        'the streamed event advanced the in-memory record',
      )
      assert.equal(wroteRecord(test.warnings), false, 'following session progress wrote no record')

      freeDisk(statePath)
      await test.service.applyRemoteTitle('host-test', 'remote-workspace', 'Renamed project')
      const saved = JSON.parse(await readFile(statePath, 'utf8')) as {
        version: number
        workspaces: Record<string, { title?: string; remoteTitle?: string }>
      }
      assert.equal(saved.version, 3, 'the binding document is still persisted')
      const titles = Object.values(saved.workspaces).map(record => record.remoteTitle)
      assert.ok(titles.includes('Renamed project'), `the new binding title reached disk: ${JSON.stringify(saved.workspaces)}`)
    } finally {
      freeDisk(statePath)
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('judges divergence from the in-memory floor', async () => {
    const test = harness()
    const statePath = join(test.stateDir, 'mirrors.json')
    try {
      const { runtime } = await mounted(test, statePath)
      // The floor never comes from disk, so an in-memory position is evidence even
      // when no write happens anywhere in the test.
      runtime.record.lastSeq = 10
      test.setSnapshot(parent.sessionId, snapshotOf([...HISTORY, ...OPEN], true, 2))
      await test.poll(parent.sessionId)
      assert.notEqual(runtime.diverged, undefined, 'a cursor behind the in-memory floor latches divergence')
      assert.equal(runtime.stopped, true, 'and the mirror stops following')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
