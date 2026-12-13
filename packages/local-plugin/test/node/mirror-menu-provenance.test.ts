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
 * A filesystem that holds exactly one file: the one the remote menu offered.
 *
 * That is the shape of the real disagreement. On POSIX both paths are spellable
 * locally, so "can this machine hold it" is a question only the disk can answer —
 * and a disk that holds everything makes the mistyped path a readable local file,
 * which is *supposed* to be uploaded. Provenance is what separates the two, so the
 * fixture has to make that the only difference: the offered path exists here (and
 * still must travel as text), the mistyped one does not (and must be refused).
 */
const OFFERED = '/srv/remote-only/notes.md'
const holdingDisk = {
  stat: async (path: string) => {
    if (path !== OFFERED) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { isFile: () => true, isDirectory: () => false, size: 10 }
  },
  readFile: async (path: string) => {
    if (path !== OFFERED) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return Buffer.from(`# ${path}\n`)
  },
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

    const menuOffered = OFFERED
    const mistaken = '/srv/typo-direcotry/absent.md'
    try {
      test.service.noteMintedRemotePath(menuOffered, 'host-test')

      agent.send(userMessage(`@${menuOffered} summarize`))
      await settle()
      // The menu path must be forwarded as TEXT. If provenance is ignored it is
      // read here instead — the disk holds it — and forwarded as BYTES, which the
      // host would then refuse to open by that name.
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

/**
 * The two ownership arms that read *containment* — a real workspace on the host,
 * and the Session's own anchor root — cannot speak for a menu offer from outside
 * both. The remote `@` menu exists partly to offer exactly those: a file the user
 * can see on the host and reach through no mounted workspace.
 *
 * Provenance is the only fact that answers them, and it is a different question
 * from containment: "a host produced this string" says nothing about which root
 * covers it, which is why `mintedHostForPath` drops the workspace check that
 * `mintedContextForPath` keeps. Both cases below therefore sit outside every root
 * and differ only in whether the menu recorded the path.
 *
 * The disk is what makes the difference observable. It holds the offered path, so
 * a rule that fell through to the local reading would not merely fail — it would
 * succeed, quietly attaching this machine's bytes under a remote name. Counting
 * the calls is the second half of the claim: a menu offer is never stat'd here at
 * all, not read and discarded.
 */
describe('a path outside every root, decided by provenance alone', () => {
  it('treats what the menu minted as the host\'s, without consulting this disk', async () => {
    const asked: string[] = []
    const test = harness(undefined, {
      stat: async (path: string) => {
        asked.push(path)
        if (path !== OFFERED) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return { isFile: () => true, isDirectory: () => false, size: 10 }
      },
      readFile: async (path: string) => {
        asked.push(path)
        return Buffer.from(`# ${path}\n`)
      },
    }, 'linux')
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    const agent = test.liveAgents.get(record.localSessionId)
    assert.ok(agent !== undefined)

    try {
      // The premise, asserted rather than assumed: this path is outside every
      // root the two containment arms could consult.
      assert.equal(
        test.service.remoteContextForRemotePath(OFFERED, 'host-test'),
        undefined,
        'no mirrored workspace covers the offer',
      )
      const own = test.service.remoteFileContext(record.anchor)
      assert.ok(own !== undefined, 'the Session has an anchor root')
      assert.ok(!OFFERED.startsWith(own.remoteRoot), 'and the offer is outside it too')

      test.service.noteMintedRemotePath(OFFERED, 'host-test')
      agent.send(userMessage(`@${OFFERED} summarize`))
      await settle()

      assert.equal(test.prompts.length, 1, 'the offer is delivered')
      assert.match(
        JSON.stringify(test.prompts[0]?.text ?? ''),
        /@\/srv\/remote-only\/notes\.md/u,
        'a minted path outside every root travels as text',
      )
      assert.deepEqual(asked, [], 'and this disk is never asked about it')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })

  it('keeps an unminted path outside every root local, and refuses it', async () => {
    const asked: string[] = []
    const test = harness(undefined, {
      stat: async (path: string) => {
        asked.push(path)
        throw Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' })
      },
      readFile: async (path: string) => {
        asked.push(path)
        throw Object.assign(new Error('unreachable'), { code: 'ENOENT' })
      },
    }, 'linux')
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    await test.service.start()
    const record = Object.values((await test.state()).sessions)
      .find(entry => entry.remoteSessionId === parent.sessionId)
    assert.ok(record !== undefined)
    const agent = test.liveAgents.get(record.localSessionId)
    assert.ok(agent !== undefined)

    const unminted = '/srv/remote-only/notes.md'
    try {
      // Same string as the case above, same absence from this disk, and the same
      // distance from every root. The single difference is that no menu produced
      // it, so it is indistinguishable from a typo and must keep the local
      // reading: nothing may be delivered as a dead path.
      agent.send(userMessage(`@${unminted} summarize`))
      await settle()

      assert.equal(test.prompts.length, 0, 'an unproduced path does not reach the host')
      assert.deepEqual(asked, [unminted], 'the disk was asked, and answered no')
      const notices = test.service.takeNotices() as readonly {
        readonly ui?: { readonly key?: string }
      }[]
      assert.equal(notices.length, 1)
      assert.equal(notices[0]?.ui?.key, 'error.mirrorLocalPathUnavailable')
    } finally {
      await test.service.dispose()
      await test.ctx.fiber.dispose()
    }
  })
})
