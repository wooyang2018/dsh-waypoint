import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { nodePathPrelude, renderBootstrapScript } from '../src/bootstrap.ts'

const skip = process.platform === 'win32' ? 'requires a POSIX shell' : false

function commandPath(name: string): string {
  const result = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  assert.equal(result.status, 0, `could not resolve ${name}: ${result.stderr}`)
  return result.stdout.trim()
}

describe('bootstrap node path prelude', () => {
  it('defines the login-shell resolver once and reuses it', () => {
    const prelude = nodePathPrelude()
    const script = renderBootstrapScript({
      dshHome: '/tmp/dsh-home',
      profile: 'web',
      port: 47_821,
      dshVersion: '1.0.0',
      pnpmVersion: '11.21.0',
      agentTarball: '/tmp/agent.tgz',
      start: 'none',
    })
    assert.equal(script.split('find_login_shell() {').length - 1, 1, 'one definition, not three')
    // Two call sites: the prelude itself, and the proxy-environment probe, which
    // used to carry its own fallback chain.
    assert.ok(script.split('find_login_shell\n').length - 1 >= 2, 'the proxy probe calls the shared resolver')
    assert.ok(prelude.includes('elif [ -r /etc/passwd ]'), 'the passwd fallback is part of the one resolver')
    // `LOGIN_SHELL="\${SHELL:-}"` may appear only inside the resolver.
    assert.equal(script.split('LOGIN_SHELL="\${SHELL:-}"').length - 1, 1, 'no second opinion about $SHELL')
  })

  it('continues past a missing nvm installation', { skip }, () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-prelude-'))
    try {
      const home = join(root, 'home')
      const bin = join(root, 'bin')
      mkdirSync(home)
      mkdirSync(bin)
      // Keep only the commands the prelude needs, and no node, so the
      // "node is not on PATH" branch is exercised deterministically.
      for (const name of ['ls', 'sort', 'tail']) {
        symlinkSync(commandPath(name), join(bin, name))
      }
      const script = `set -euo pipefail\n${nodePathPrelude()}\necho __prelude_completed__\n`
      const bash = commandPath('bash')
      const result = spawnSync(bash, ['-c', script], {
        encoding: 'utf8',
        env: { HOME: home, PATH: bin, SHELL: '' },
      })
      assert.equal(result.status, 0, result.error?.message ?? result.stderr)
      assert.match(result.stdout, /__prelude_completed__/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('still finds the newest nvm Node.js where sort has no -V', { skip }, () => {
    // The prelude is what runs on the host, so this exercises the rendered text
    // rather than the helper on its own. `sort -V` is GNU: BSD `sort` rejects
    // the flag, the pipeline empties, `|| true` swallows it, and the operator is
    // told "Node.js was not found through this account's shell" while an
    // nvm-installed Node.js sits in their home directory. README.md lists macOS
    // as a supported remote, so that path has to work with a BSD `sort`.
    const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-prelude-sort-'))
    try {
      const home = join(root, 'home')
      const bin = join(root, 'bin')
      const nvm = join(home, '.nvm')
      mkdirSync(bin, { recursive: true })
      for (const version of ['v9.11.2', 'v18.20.0', 'v22.19.0']) {
        mkdirSync(join(nvm, 'versions', 'node', version, 'bin'), { recursive: true })
      }
      for (const name of ['ls', 'tail', 'awk', 'cut', 'dirname', 'id', 'getent']) {
        const resolved = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
        if (resolved.status === 0 && resolved.stdout.trim() !== '') {
          symlinkSync(resolved.stdout.trim(), join(bin, name))
        }
      }
      // A `sort` that refuses -V, the way BSD/macOS `sort` does.
      const hostile = join(bin, 'sort')
      writeFileSync(hostile, [
        '#!/bin/sh',
        'for argument in "$@"; do',
        '  case "$argument" in -*V*) echo "sort: illegal option -- V" >&2; exit 1 ;; esac',
        'done',
        `exec ${JSON.stringify(commandPath('sort'))} "$@"`,
        '',
      ].join('\n'), 'utf8')
      chmodSync(hostile, 0o755)
      // `command -v node` must fail so the prelude reaches the nvm probe, and
      // the answer must then be this nvm directory rather than nothing.
      const script = [
        'set -euo pipefail',
        nodePathPrelude(),
        'NVM_NODE_BIN="$(nvm_node_bin)"',
        'echo "nvm_node_bin=$NVM_NODE_BIN"',
      ].join('\n')
      const result = spawnSync(commandPath('bash'), ['-c', script], {
        encoding: 'utf8',
        env: { HOME: home, PATH: bin, SHELL: '', XDG_CONFIG_HOME: '' },
      })
      assert.equal(result.status, 0, result.error?.message ?? result.stderr)
      assert.match(
        result.stdout,
        new RegExp(`nvm_node_bin=.*v22\\.19\\.0/bin`, 'u'),
        `expected the newest nvm bin dir, got: ${result.stdout.trim()}`,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
