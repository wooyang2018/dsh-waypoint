import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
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
})
