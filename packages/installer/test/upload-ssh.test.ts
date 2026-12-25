import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { parseTarget, uploadCommand, uploadFile, type SshOptions } from '../src/ssh.ts'

const TARGET = parseTarget('user@example.test:2222')

/** A POSIX shell stand-in for `ssh`: records its argv and stdin, then runs the remote command locally. */
function fakeSsh(dir: string): { path: string; argvFile: string } {
  const path = join(dir, 'fake-ssh')
  const argvFile = join(dir, 'argv.txt')
  writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_SSH_ARGV"\ncat > "$FAKE_SSH_STDIN"\nexit "${FAKE_SSH_EXIT:-0}"\n', 'utf8')
  chmodSync(path, 0o755)
  return { path, argvFile }
}

describe('agent package upload', () => {
  it('quotes a remote path with spaces as one shell word on every call', () => {
    const spaced = '/Users/John Smith/.dsh/waypoint-agent/agent.tgz'
    const command = uploadCommand(spaced)
    assert.ok(command.includes("'/Users/John Smith/.dsh/waypoint-agent/agent.tgz.tmp'"))
    assert.ok(command.includes("'/Users/John Smith/.dsh/waypoint-agent/agent.tgz'"))
    assert.match(command, /mv -f/u)
  })

  it('travels over the configured ssh binary to the validated port, never a second transfer tool', { skip: process.platform === 'win32' ? 'needs a POSIX shell script' : false }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upload-ssh-'))
    try {
      const { path, argvFile } = fakeSsh(dir)
      const stdinFile = join(dir, 'stdin.bin')
      const source = join(dir, 'agent.tgz')
      writeFileSync(source, 'tarball-bytes')
      process.env['FAKE_SSH_ARGV'] = argvFile
      process.env['FAKE_SSH_STDIN'] = stdinFile
      const options: SshOptions = { binary: path, strictHostKeyChecking: 'accept-new', timeoutMs: 10_000, verbose: false }
      await uploadFile(source, '/home/user with space/.dsh/waypoint-agent/agent-package.tgz', TARGET, options)
      const argv = readFileSync(argvFile, 'utf8').trim().split(/\r?\n/u)
      assert.equal(argv.at(-2), 'user@example.test')
      assert.match(argv.at(-1) ?? '', /cat > /u)
      assert.ok(argv.includes('-p'), 'ssh uses lower-case -p for the port')
      assert.ok(argv.includes('2222'))
      assert.equal(readFileSync(stdinFile, 'utf8'), 'tarball-bytes')
    } finally {
      delete process.env['FAKE_SSH_ARGV']
      delete process.env['FAKE_SSH_STDIN']
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports the remote exit status and stderr tail when the transfer fails', { skip: process.platform === 'win32' ? 'needs a POSIX shell script' : false }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upload-ssh-fail-'))
    try {
      const { path, argvFile } = fakeSsh(dir)
      const source = join(dir, 'agent.tgz')
      writeFileSync(source, 'tarball-bytes')
      process.env['FAKE_SSH_ARGV'] = argvFile
      process.env['FAKE_SSH_STDIN'] = join(dir, 'stdin.bin')
      process.env['FAKE_SSH_EXIT'] = '1'
      const options: SshOptions = { binary: path, strictHostKeyChecking: 'accept-new', timeoutMs: 10_000, verbose: false }
      await assert.rejects(uploadFile(source, '/tmp/agent.tgz', TARGET, options), /upload failed with 1/u)
    } finally {
      delete process.env['FAKE_SSH_ARGV']
      delete process.env['FAKE_SSH_STDIN']
      delete process.env['FAKE_SSH_EXIT']
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
