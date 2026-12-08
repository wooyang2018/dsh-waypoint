/**
 * Provenance is what separates a menu offer from a mistyped local path.
 *
 * Two existing cases encode opposite answers for the same input shape: an
 * absolute POSIX path absent from this machine. One wants a refusal (the user
 * mistyped a local path), the other wants a forward (the remote `@` menu produced
 * it). On Windows neither reaches the disagreement — `classifyDirectory` rules a
 * `/…` spelling cannot be local there, so both take the "remote" branch and pass
 * for the wrong reason. On POSIX they collide, which is what CI reported.
 *
 * This case drives the POSIX branch deliberately and makes the filesystem
 * explicit, so the only variable left is provenance:
 *
 * - a path the menu recorded → forwarded as text, never read here;
 * - a path nothing recorded → refused, because this machine cannot hold it.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harness, parent, parentSnapshot } from '../support/mirror-fixture.ts'

/**
 * A filesystem that can hold *any* path, so the disk answers "readable" for both
 * inputs and provenance is the only thing that can separate them.
 *
 * That is the shape of the real disagreement: on POSIX both paths are spellable
 * locally, so "can this machine hold it" says yes to a menu offer too. A disk that
 * misses everything makes the two inputs indistinguishable for the opposite
 * reason and the case proves nothing — which is how the first version of this
 * file passed with the guard removed.
 */
const holdingDisk = {
  stat: async () => ({ isFile: () => true, isDirectory: () => false, size: 10 }),
  readFile: async (path: string) => Buffer.from(`# ${path}\n`),
}

const settle = () => new Promise(resolve => { setTimeout(resolve, 150) })
const userMessage = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })

describe('@ provenance on a POSIX client', () => {
  it('forwards what the menu produced and refuses what nothing produced', async () => {
    const test = harness(undefined, holdingDisk, 'linux')
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    const agent = test.liveAgents.get(record.localSessionId)
    assert.ok(agent !== undefined)

    const menuOffered = '/srv/remote-only/notes.md'
    const mistaken = '/srv/typo-direcotry/absent.md'
    try {
      test.service.noteMintedRemotePath(menuOffered, 'host-test')

      agent.send(userMessage(`@${menuOffered} summarize`))
      await settle()
      // The menu path must be forwarded as TEXT. If provenance is ignored it is
      // read here instead — the disk holds it — and forwarded as BYTES.
      assert.equal(test.prompts.length, 1, 'the menu path is delivered')
      assert.match(
        JSON.stringify(test.prompts[0]?.text ?? ''),
        /@\/srv\/remote-only\/notes\.md/u,
        'a menu offer travels as text, not as an attachment read from this disk',
      )

      agent.send(userMessage(`@${mistaken} read it`))
      await settle()
      // The claim CI was actually failing: a path nothing produced must not reach
      // the host. `prompts` staying at 1 is that claim; how the refusal surfaces to
      // the user is `refuses a path that does not exist`'s business, not this case's.
      assert.equal(test.prompts.length, 1, 'the mistyped path is not delivered')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
