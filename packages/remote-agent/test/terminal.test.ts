import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'

import { RemoteTerminalManager, resolveLoginShell, snapshotBaseline } from '../src/terminal.ts'
import type { RemoteTerminalFrame } from '@dsh-waypoint/protocol'

describe('terminal attachment baseline', () => {
  const info = {
    id: 't',
    title: 'T',
    shell: { path: '/bin/bash', args: [], name: 'bash' },
    cwd: '/tmp',
    cols: 80,
    rows: 24,
    state: 'running' as const,
    exitCode: null,
  }
  const state: RemoteTerminalFrame = { type: 'state', info: { ...info, state: 'exited', exitCode: 0 }, writable: false }

  it('starts one below the oldest replayed chunk', () => {
    assert.equal(snapshotBaseline([
      { type: 'output', sequence: 1, data: 'a' },
      { type: 'output', sequence: 2, data: 'b' },
    ], 2), 0)
    // A history trimmed at the byte cap begins mid-stream; the snapshot still
    // has to hand the client the exact predecessor of that chunk.
    assert.equal(snapshotBaseline([
      { type: 'output', sequence: 10, data: 'a' },
      { type: 'output', sequence: 11, data: 'b' },
    ], 11), 9)
  })

  it('keeps the current sequence when nothing is replayed', () => {
    assert.equal(snapshotBaseline([], 0), 0)
    assert.equal(snapshotBaseline([state], 0), 0)
  })
})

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
  it('replays history from the sequence the snapshot announces', { skip: pty }, async () => {
    const manager = new RemoteTerminalManager()
    const info = manager.create({ cwd: tmpdir(), cols: 80, rows: 24 })
    const first = new AbortController()
    const second = new AbortController()
    try {
      const frames = manager.attach(info.id, first.signal)
      const snapshot = await frames.next()
      assert.equal(snapshot.value?.type, 'snapshot')
      manager.input(info.id, { type: 'write', data: 'printf "replay-token\\n"\n' })
      let seen = ''
      let sequence = snapshot.value.type === 'snapshot' ? snapshot.value.sequence : 0
      for (let attempt = 0; attempt < 200 && !seen.includes('replay-token'); attempt += 1) {
        const next = await frames.next()
        assert.equal(next.done, false, 'the first attachment must stay open')
        if (next.value.type === 'output') {
          assert.equal(next.value.sequence, sequence + 1)
          sequence = next.value.sequence
          seen += next.value.data
        }
      }
      assert.match(seen, /replay-token/u)
      first.abort()

      // Reattaching is what switching away and back does. The client resets the
      // screen from this snapshot and then validates every replayed chunk against
      // its sequence, so the snapshot has to start one below the oldest frame.
      const reattached = manager.attach(info.id, second.signal)
      const resumed = await reattached.next()
      assert.equal(resumed.value?.type, 'snapshot')
      const baseline = resumed.value.type === 'snapshot' ? resumed.value.sequence : 0
      let replayed = ''
      let replayedSequence = baseline
      for (let attempt = 0; attempt < 200 && !replayed.includes('replay-token'); attempt += 1) {
        const next = await reattached.next()
        assert.equal(next.done, false, 'the replay must not end before the history does')
        if (next.value.type === 'output') {
          assert.equal(next.value.sequence, replayedSequence + 1, 'replayed output must continue the snapshot sequence')
          replayedSequence = next.value.sequence
          replayed += next.value.data
        }
      }
      assert.match(replayed, /replay-token/u)
    } finally {
      first.abort()
      second.abort()
      await manager.dispose()
    }
  })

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
