import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'

import { RemoteTerminalManager, resolveLoginShell } from '../src/terminal.ts'

describe('remote login shell', () => {
  it('prefers the passwd shell, then $SHELL, then bash', () => {
    const executable = (path: string): boolean => path !== '/missing' && path !== '/missing-shell'
    assert.equal(resolveLoginShell({ SHELL: '/bin/bash' } as NodeJS.ProcessEnv, '/bin/zsh', executable), '/bin/zsh')
    assert.equal(resolveLoginShell({ SHELL: '/bin/zsh' } as NodeJS.ProcessEnv, '/missing', executable), '/bin/zsh')
    assert.equal(resolveLoginShell({ SHELL: '/missing-shell' } as NodeJS.ProcessEnv, '/missing', executable), '/bin/bash')
    assert.equal(resolveLoginShell({ SHELL: 'zsh' } as NodeJS.ProcessEnv, '', executable), '/bin/bash')
    assert.equal(resolveLoginShell({} as NodeJS.ProcessEnv, '', executable), '/bin/bash')
  })
})

const pty = process.platform !== 'win32' && spawnSync('python3', ['-V'], { stdio: 'ignore' }).status === 0
  ? false
  : 'needs a POSIX host with python3'

describe('terminal attachment stream', () => {
  it('streams output that arrives while the stream is already waiting', { skip: pty }, async () => {
    const manager = new RemoteTerminalManager()
    const info = manager.create({ cwd: tmpdir(), cols: 80, rows: 24 })
    const controller = new AbortController()
    try {
      const frames = manager.attach(info.id, controller.signal)
      // The snapshot is the first frame by construction, so reading it makes the
      // rest deterministic: the output below arrives after the stream has parked,
      // which is the window the old `wake` slot could miss.
      const snapshot = await frames.next()
      assert.equal(snapshot.value?.type, 'snapshot')

      manager.input(info.id, { type: 'write', data: 'printf "ready-token\\n"\n' })
      let seen = ''
      for (let attempt = 0; attempt < 200 && !seen.includes('ready-token'); attempt += 1) {
        const next = await frames.next()
        assert.equal(next.done, false, 'the stream must not end while the helper is running')
        if (next.value.type === 'output') seen += next.value.data
      }
      assert.match(seen, /ready-token/u)
      assert.equal(info.state, 'running')
    } finally {
      controller.abort()
      await manager.dispose()
    }
  })
})
