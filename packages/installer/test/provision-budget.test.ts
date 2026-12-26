/**
 * Provisioning honours the caller's timeout across its own phases.
 *
 * The bootstrap timeout used to be raised to a 600 s floor, so a plugin passing
 * `provisionTimeoutMs` below ten minutes could not shorten it and the phases each
 * had independent caps. This drives the real `provisionRemoteAgent` through a
 * POSIX fake `ssh` to measure the budget end to end.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { provisionRemoteAgent } from '../src/provision.ts'

describe('provisioning budget', () => {
  it('honours a sub-600 s budget for the bootstrap phase', {
    skip: process.platform === 'win32' ? 'needs a POSIX shell script' : false,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'provision-budget-'))
    try {
      const fakeSsh = join(dir, 'fake-ssh')
      const log = join(dir, 'ssh.log')
      const remoteDir = '/home/user/.dsh/waypoint-agent'
      const source = join(dir, 'agent-package.tgz')
      writeFileSync(source, 'tarball-bytes')
      writeFileSync(fakeSsh, [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$FAKE_SSH_LOG"',
        'case "$*" in',
        '  *"printf %s"*) printf "%s" "$FAKE_SSH_REMOTE_DIR"; exit 0 ;;',
        '  *"bash -s"*) cat > /dev/null; exec sleep 5 ;;',
        'esac',
        'cat > /dev/null',
        'exit 0',
        '',
      ].join('\n'), 'utf8')
      chmodSync(fakeSsh, 0o755)
      process.env['FAKE_SSH_LOG'] = log
      process.env['FAKE_SSH_REMOTE_DIR'] = remoteDir

      const started = Date.now()
      let failure: unknown
      try {
        await provisionRemoteAgent({
          target: 'user@example.test:2222',
          agentTarballPath: source,
          sshBinary: fakeSsh,
          strictHostKeyChecking: 'accept-new',
          profile: 'web',
          globalPrefix: '',
          dshHome: '~/.dsh',
          dshVersion: '0.3.0-rc.4',
          pnpmVersion: '11.21.0',
          start: 'systemd',
          timeoutMs: 400,
          verbose: false,
        })
      } catch (error) {
        failure = error
      }
      const elapsed = Date.now() - started
      assert.ok(failure instanceof Error, 'the sleeping bootstrap must time out')
      const match = /remote bootstrap timed out after (\d+)ms/u.exec(failure.message)
      assert.ok(match !== null, `expected the bootstrap timeout message, got: ${failure.message}`)
      assert.ok(Number(match[1]) < 60_000, `the timeout must be the remaining budget, not a 600 s floor: ${match[1]}ms`)
      assert.ok(elapsed >= 300, `it must wait for the budget before failing, elapsed ${String(elapsed)}ms`)
      assert.ok(elapsed < 3_000, `it must fail near the 400 ms budget, elapsed ${String(elapsed)}ms`)
      const calls = readFileSync(log, 'utf8').trim().split(/\r?\n/u)
      assert.equal(calls.length, 3, 'directory probe, upload and bootstrap each ran once')
      assert.match(calls[2] ?? '', /bash -s/u)
    } finally {
      delete process.env['FAKE_SSH_LOG']
      delete process.env['FAKE_SSH_REMOTE_DIR']
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
