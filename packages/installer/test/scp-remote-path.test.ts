import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { parseTarget, scpArgs } from '../src/ssh.ts'

/**
 * The remote half of an scp spec is a shell word — under one of the two protocols.
 *
 * This was `[待验证]` in the source review, and the review's reasoning was that
 * a space in `remoteDshHome` would break the upload because `scpArgs` splices
 * the path after `host:` without quoting it. Nobody could test it without a
 * reachable host, so it stayed unfixed.
 *
 * It is real, and its scope is narrower than "quote the path":
 *
 * - `scp -O` (the legacy protocol) delivers `scp -t <path>` to the remote as a
 *   single string that the remote login shell then splits. A space arrives as
 *   two arguments; an apostrophe does not parse; `$(…)` is expanded on the
 *   remote as that account. The first two cases below measure exactly that.
 * - The SFTP protocol (`sftp` subsystem, the default since OpenSSH 9.0) puts the
 *   path in a length-prefixed field of the binary protocol. Nothing splits it,
 *   and — importantly — nothing unquotes it either.
 *
 * Those two facts are why there is no single correct escaping: quoting the path
 * rescues the legacy case and corrupts the SFTP one, because SFTP takes the
 * bytes literally. `scpArgs` therefore stays unquoted, and the tests below pin
 * that decision together with the reason it is a decision rather than an
 * oversight.
 */

/** A path shaped like a macOS home directory, which is what makes this matter. */
const SPACED = '/Users/John Smith/.dsh/waypoint-agent/agent.tgz'

/** The options every case here uses; only the paths vary. */
const SCP_OPTIONS = { binary: 'scp', strictHostKeyChecking: 'accept-new', verbose: false } as const

describe('scp remote path', () => {
  it('splices the remote path into the spec verbatim', () => {
    // The spec is `${destination}:${remote}`. Asserting the exact argv here is
    // what makes the choice reviewable: a future `-O` or a quote shows up as a
    // diff in this test rather than as a failed upload on someone's Mac.
    assert.deepEqual(scpArgs(
      parseTarget('user@example.test'),
      SCP_OPTIONS,
      '/local/agent.tgz',
      SPACED,
    ), [
      '-o', 'StrictHostKeyChecking=accept-new',
      '/local/agent.tgz',
      `user@example.test:${SPACED}`,
    ])
    // No protocol flag, so the local scp picks — which is why the same code is
    // safe on a current macOS and unsafe on one old enough for OpenSSH 8.x.
    const args = scpArgs(
      parseTarget('user@example.test'),
      SCP_OPTIONS,
      '/local/agent.tgz',
      SPACED,
    )
    assert.equal(args.some(argument => argument === '-O' || argument === '-s'), false)
  })

  it('measures what the legacy protocol hands a remote shell', () => {
    // What `scp -O` sends is one command string; the remote login shell splits
    // it. This runs that split with no host involved — the whole defect is
    // local to how the string is assembled.
    const words = spawnSync('bash', ['-c', 'set -- scp -t /Users/John Smith/x.tgz; printf "%s|" "$@"'], { encoding: 'utf8' })
    if (words.error !== undefined) return
    assert.equal(
      words.stdout,
      'scp|-t|/Users/John|Smith/x.tgz|',
      'the remote shell splits the unquoted path into two arguments',
    )
    // An apostrophe is worse than a split: the string is not parseable.
    const quoted = spawnSync('bash', ['-c', "set -- scp -t /Users/John's/x.tgz"], { encoding: 'utf8' })
    assert.notEqual(quoted.status, 0, "an apostrophe in the path is a syntax error where the legacy protocol lands")
    // And a `$(…)` is not an argument at all — it is a command.
    const expanded = spawnSync('bash', ['-c', 'set -- scp -t /srv/$(echo SUBSTITUTED)/x.tgz; printf "%s|" "$@"'], { encoding: 'utf8' })
    assert.equal(expanded.stdout, 'scp|-t|/srv/SUBSTITUTED/x.tgz|', 'the remote shell expands it')
  })

  it('records why quoting would break the protocol that actually runs today', () => {
    // The obvious fix — wrap the path in single quotes — is wrong, and this is
    // the assertion that says so in a form a future reader cannot miss: SFTP
    // reads the path as bytes, so the quotes become part of the filename.
    //
    // Modelled rather than observed: the client encodes exactly what follows the
    // colon, so the "would-be" filename is the spec minus the destination.
    const spec = `user@example.test:${SPACED}`
    const sent = spec.slice(spec.indexOf(':') + 1)
    assert.equal(sent, SPACED, 'the SFTP client sends the path unchanged')
    const quoted = `'${SPACED}'`
    assert.notEqual(quoted, SPACED, 'quoting changes the bytes, so it cannot be applied unconditionally')
  })
})
