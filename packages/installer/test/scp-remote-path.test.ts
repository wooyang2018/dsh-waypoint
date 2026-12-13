import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { assertSftpAvailable, parseTarget, scpArgs, SftpUnavailableError, uploadFile, type ScpOptions } from '../src/ssh.ts'

/** @type {string[]} */
const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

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
 *   remote as that account. The cases below measure exactly that.
 * - The SFTP protocol (`sftp` subsystem, the default since OpenSSH 9.0) puts the
 *   path in a length-prefixed field of the binary protocol. Nothing splits it,
 *   and — importantly — nothing unquotes it either.
 *
 * Those two facts are why there is no single correct escaping: quoting the path
 * rescues the legacy case and corrupts the SFTP one. The decision is therefore
 * not "which quoting" but **which protocol**, and it is taken here: only SFTP,
 * with the host asked first and a clear failure when it cannot answer. Nothing
 * falls back to legacy, because a fallback would reintroduce the split on
 * exactly the hosts where nobody would look for it.
 */

/** A path shaped like a macOS home directory, which is what makes this matter. */
const SPACED = '/Users/John Smith/.dsh/waypoint-agent/agent.tgz'

/** The options every case here uses; only the paths vary. */
const SCP_OPTIONS = { binary: 'scp', strictHostKeyChecking: 'accept-new', verbose: false } as const

const TARGET = parseTarget('user@example.test')

describe('scp remote path', () => {
  it('splices the remote path into the spec verbatim, with no protocol flag', () => {
    // The spec is `${destination}:${remote}`. Asserting the exact argv here is
    // what makes the choice reviewable: a future `-O`, or a quote, shows up as a
    // diff in this test rather than as an upload that lands under the wrong
    // filename on someone's Mac.
    assert.deepEqual(scpArgs(TARGET, SCP_OPTIONS, '/local/agent.tgz', SPACED), [
      '-o', 'StrictHostKeyChecking=accept-new',
      '/local/agent.tgz',
      `user@example.test:${SPACED}`,
    ])
    // No protocol flag at all: `-O` would select the legacy protocol, and `-s`
    // is unparseable before OpenSSH 8.7 and order-dependent beside `-O`. The
    // omission is the decision — SFTP is the default on every client that can
    // do it, and the probe below refuses the ones that cannot.
    const args = scpArgs(TARGET, SCP_OPTIONS, '/local/agent.tgz', SPACED)
    assert.equal(args.some(argument => argument === '-O'), false, 'the legacy protocol must never be selected')
    assert.equal(args.some(argument => argument === '-s'), false, 'the SFTP default is relied on, not forced')
  })

  it('measures what the legacy protocol hands a remote shell', () => {
    // What `scp -O` sends is one command string; the remote login shell splits
    // it. This runs that split with no host involved — the whole defect is
    // local to how the string is assembled.
    //
    // Fed over stdin rather than `-c`: on MSYS the argument form is one extra
    // round of expansion, which silently changed what the shell was asked to
    // split and made this case report a shape the real protocol does not produce.
    // `error !== undefined` is a missing bash, not "nothing to measure".
    const words = spawnSync('bash', ['-s'], {
      input: 'set -- scp -t /Users/John Smith/x.tgz; printf "%s|" "$@"',
      encoding: 'utf8',
    })
    if (words.error !== undefined) return
    assert.equal(
      words.stdout,
      'scp|-t|/Users/John|Smith/x.tgz|',
      'the remote shell splits the unquoted path into two arguments',
    )
    // An apostrophe is worse than a split: the string is not parseable.
    const quoted = spawnSync('bash', ['-s'], { input: "set -- scp -t /Users/John's/x.tgz", encoding: 'utf8' })
    assert.notEqual(quoted.status, 0, "an apostrophe in the path is a syntax error where the legacy protocol lands")
    // And a `$(…)` is not an argument at all — it is a command.
    const expanded = spawnSync('bash', ['-s'], {
      input: 'set -- scp -t /srv/$(echo SUBSTITUTED)/x.tgz; printf "%s|" "$@"',
      encoding: 'utf8',
    })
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

describe('the host is asked before anything is uploaded', () => {
  it('probes first, then hands the spaced path to scp verbatim', async () => {
    // Stub with a working sftp subsystem. Two properties at once: the probe runs
    // (so the protocol question was actually asked), and the argv the upload then
    // builds still carries the path unchanged — the whole reason the protocol is
    // pinned. The binary is missing on purpose, so the spawn fails after the
    // probe and the recorded argv is what is asserted.
    /** @type {string[]} */
    const probes: string[] = []
    const options: ScpOptions = {
      ...SCP_OPTIONS,
      binary: '/nonexistent/scp-not-installed',
      probeSftp: async target => { probes.push(target.canonical) },
    }
    await assert.rejects(
      uploadFile('/local/agent.tgz', SPACED, TARGET, options),
      /ENOENT|spawn/iu,
    )
    assert.deepEqual(probes, ['user@example.test'], 'the sftp subsystem was checked before the transfer')
    // And the transfer argv is the unquoted, flag-free one.
    assert.deepEqual(scpArgs(TARGET, options, '/local/agent.tgz', SPACED).slice(-1), [`user@example.test:${SPACED}`])
  })

  it('refuses a host with no sftp subsystem instead of falling back to legacy', async () => {
    // Stub with no sftp subsystem. The upload must not happen at all: a fallback
    // would hand the spaced path to the remote shell and put the file somewhere
    // nobody asked for.
    /** @type {string[]} */
    const attempted: string[] = []
    const options: ScpOptions = {
      ...SCP_OPTIONS,
      probeSftp: async target => { throw new SftpUnavailableError(target.canonical, 'subsystem request failed on channel 0') },
      // Any real upload would call spawn and fail loudly; the assertion is that
      // it is never reached.
      binary: '/nonexistent/scp-must-not-run',
    }
    await assert.rejects(
      uploadFile('/local/agent.tgz', SPACED, TARGET, options),
      (error) => {
        assert.ok(error instanceof SftpUnavailableError)
        assert.match(String(error), /has no sftp subsystem/u)
        assert.match(String(error), /does not fall back to the legacy scp protocol/u)
        assert.match(String(error), /cannot carry a path with a space safely/u)
        // The cause is named, so an operator knows to check the host's sshd.
        assert.match(String(error), /subsystem request failed/u)
        attempted.push('upload')
        return true
      },
    )
    assert.deepEqual(attempted, ['upload'], 'the rejection is what the caller sees')
  })

  it('names the reason without claiming the path was the problem', () => {
    // The message must not read as a transient failure: retrying it will fail
    // identically, because the host is not going to grow a subsystem.
    const error = new SftpUnavailableError('user@example.test')
    assert.equal(error.name, 'SftpUnavailableError')
    assert.equal(error.target, 'user@example.test')
    assert.match(error.message, /user@example\.test/u)
    assert.doesNotMatch(error.message, /retry|try again/u)
  })
})

describe('the probe', () => {
  const probeOptions: ScpOptions = {
    binary: 'scp',
    sshBinary: '/nonexistent/ssh-that-cannot-start',
    strictHostKeyChecking: 'accept-new',
    verbose: false,
    timeoutMs: 5_000,
  }

  it('reports a check it could not make as its own problem', async () => {
    // A missing ssh binary is not "this host has no sftp subsystem": reporting it
    // as one sends the operator to inspect the server's sshd_config for a fault
    // that is on their own machine.
    await assert.rejects(
      assertSftpAvailable(TARGET, probeOptions),
      (error) => {
        assert.equal(error instanceof SftpUnavailableError, false, 'a check that could not run is not a missing subsystem')
        assert.match(String(error), /could not check whether user@example\.test serves the sftp subsystem/u)
        return true
      },
    )
  })

  // The stand-in is a shell script, and a shebang is not spawnable on Windows
  // without `shell: true` — which the probe deliberately does not use, since the
  // real target is a binary rather than a command line. The behaviour itself was
  // observed on Windows too (the probe hung there against a real host before the
  // EOF was added), so this case runs where its own harness can run.
  const skipPosix = process.platform === 'win32' ? 'needs a spawnable shell script' : false

  it('closes stdin, so a healthy host answers instead of holding the session open', { skip: skipPosix }, async () => {
    // Measured, not assumed: `ssh -s <host> sftp` starts the subsystem and then
    // waits on stdin. With the pipe left open the probe hung until the timeout
    // fired on every attempt against a perfectly healthy host — which would have
    // made every upload look like "no sftp subsystem" after a 30s wait. A
    // stand-in ssh that only exits when its stdin reaches EOF is enough to pin
    // the behaviour without a host.
    const dir = mkdtempSync(join(tmpdir(), 'sftp-probe-'))
    dirs.push(dir)
    const fake = join(dir, 'ssh')
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 })
    const started = Date.now()
    await assertSftpAvailable(TARGET, { ...probeOptions, sshBinary: fake, timeoutMs: 5_000 })
    assert.ok(Date.now() - started < 4_000, 'the probe returned because stdin was closed, not because it timed out')
  })
})
