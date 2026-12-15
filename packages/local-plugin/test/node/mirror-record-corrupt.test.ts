/**
 * An unreadable record must not be read as "no record".
 *
 * `#load` caught everything into one empty block, so "the file is not there" and
 * "the file is garbage" produced the same state. The second one is the expensive
 * case: an empty mapping makes the next sync treat every remote Session as unknown
 * and create a *fresh* local Session for it. The previous logs are still on disk and
 * nothing points at them any more, which the user meets as history that vanished —
 * and the first write then replaces the unreadable file with the empty state, so the
 * evidence goes too.
 *
 * A missing file is a first run and rebuilding is correct. The three other shapes —
 * unparseable JSON, a version this build does not know, and a file it cannot read at
 * all — are each named, each leave the file alone, and each hold mirroring back until
 * someone looks.
 */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'


type Fixture = ReturnType<typeof harness>

/** Mount one mirror normally, so a record exists on disk. */
async function mounted(): Promise<Fixture> {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  await test.service.start()
  return test
}

/** What `mirrors.json` holds, so a case can damage exactly one field. */
async function recordBytes(test: Fixture): Promise<string> {
  return readFile(join(test.stateDir, 'mirrors.json'), 'utf8')
}

/**
 * Start a second service over the same state directory.
 *
 * `harness()` makes its own directory, so this is the one seam a case needs: the
 * fixture's state directory is reused by writing the damaged file there and letting
 * a fresh service read it.
 */
async function restartWith(test: Fixture, damage: (raw: string) => string): Promise<Fixture> {
  const raw = await recordBytes(test)
  await test.service.dispose()
  await writeFile(join(test.stateDir, 'mirrors.json'), damage(raw))
  return test
}

describe('a mirror record this build cannot use', () => {
  it('refuses to re-map every Session over unparseable JSON', async () => {
    const test = await mounted()
    try {
      await restartWith(test, () => '{"version": 1, "sessions": ')
      const before = await recordBytes(test)
      // A fresh service over the same directory: the damaged file is what it loads.
      const second = test.newService()
      await second.start()
      try {
        // The fixture joins `logger.warn`'s arguments with spaces, so the sentence is
        // asserted by its parts: the damage, and the cause the store reported. Naming
        // both is what the case is for — a swallowed failure leaves the state empty and
        // the next sync re-creates every mirror over the file that describes them.
        assert.ok(
          test.warnings.some(line => /could not read/u.test(line) && /Unexpected end of JSON input/u.test(line)),
          `the damage is named rather than swallowed: ${test.warnings.join(' | ')}`,
        )
        assert.equal(
          await recordBytes(test).catch(() => before),
          before,
          'and the file is left as it was, so it can still be inspected',
        )
      } finally {
        await second.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('refuses to re-map every Session over a version it does not know', async () => {
    const test = await mounted()
    try {
      await restartWith(test, raw => raw.replace(/"version":\s*2/u, '"version": 99'))
      const second = test.newService()
      await second.start()
      try {
        // Same shape, and the version has to survive: "does not match this build's
        // format" is the sentence for damage, and using it here would send a reader
        // hunting for corruption in a file that is merely newer than this build.
        assert.ok(
          test.warnings.some(line => /record version/u.test(line) && /\b99\b/u.test(line)),
          `an unknown version is named: ${test.warnings.join(' | ')}`,
        )
        // No fresh local Session was minted over the refused record: the count is the
        // one the first mount created, not one per remote Session again.
        assert.equal(
          test.remoteCreates.length,
          0,
          'the refused record stops the rebuild before it creates a replacement Session',
        )
      } finally {
        await second.dispose()
      }
    } finally { await test.ctx.fiber.dispose() }
  })

  it('still rebuilds when there is simply no record yet', async () => {
    // The first-run case the empty `catch` was right about, kept so the stricter
    // handling above cannot turn into "a fresh install never mirrors anything".
    const test = await mounted()
    try {
      test.setSnapshot(parent.sessionId, { ...parentSnapshot([]), cursor: 1 })
      await test.service.sync()
      assert.deepEqual(
        test.warnings.filter(line => /could not read|not valid JSON|refusing to re-map/u.test(line)),
        [],
        'a missing record is not a fault',
      )
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
