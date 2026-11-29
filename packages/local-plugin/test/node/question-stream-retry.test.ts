/**
 * A question stream that cannot open is reported once, not once per sync pass.
 *
 * `#ensureQuestionStream` re-opens a host's stream on every sync while that host is
 * connected, so a failure that persists — an agent older than this route, a tunnel
 * that can reach the host but not its agent — would otherwise log at the sync
 * cadence for as long as it lasts. The first line is the diagnosis; the rest bury it.
 *
 * Two properties are asserted here: the same failure is not repeated at `warn`
 * level, and a *different* failure is, because the second one is news about a host
 * that was reachable a moment ago. The record is cleared by any frame the stream
 * delivers, which is what the agent's opening `ready` is; that path needs a stream
 * that recovers, which this fixture cannot model without ending an open one.
 *
 * @module test/question-stream-retry
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { removalFixture } from '../support/workspace-removal-fixture.ts'

/** Let the stream's opening run its catch and drop its controller. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

/** The warning lines that are about one host's question stream. */
function streamWarnings(warnings: readonly unknown[], hostId: string): string[] {
  return warnings
    .map(args => Array.isArray(args) ? args.map(String).join(' ') : String(args))
    .filter(line => line.includes('question stream') && line.includes(hostId))
}

describe('a question stream that cannot open', () => {
  it('is reported once for the same failure, and again for a different one', async () => {
    const f = await removalFixture()
    f.failQuestionStream('the agent does not speak the question stream')
    try {
      await f.service.start()
      await settle()
      await f.service.sync()
      await settle()
      const repeated = streamWarnings(f.warnings, f.host.id)
      assert.equal(repeated.length, 1, 'the repeat went to debug instead of warning twice')
      assert.match(repeated[0]!, /host-a/, 'and the line names the host that failed')

      f.failQuestionStream('the agent answered 404 for the question stream')
      await f.service.sync()
      await settle()
      const both = streamWarnings(f.warnings, f.host.id)
      assert.equal(both.length, 2, 'a different failure is reported, because it is news')
      assert.match(both[1]!, /404/, 'with the message that describes it')
    } finally {
      await f.close()
    }
  })
})
