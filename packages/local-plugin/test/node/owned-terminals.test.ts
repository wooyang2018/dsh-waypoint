import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { OwnedTerminalStore } from '../../src/remote/owned-terminals.ts'
import { RemoteTerminals } from '../../src/remote/terminal.ts'

const freshDir = (): string => mkdtempSync(join(tmpdir(), 'dsh-waypoint-owned-terminal-'))

const info = {
  id: 't1', title: 'bash', shell: { path: '/bin/bash', name: 'bash', args: [] },
  cwd: '/remote', cols: 80, rows: 24, state: 'running', exitCode: null,
  origin: 'user', control: 'user',
}

function harness(stateDir: string, options: { allow?: boolean; close?: (sessionId: string, id: string) => Promise<void> } = {}) {
  const closed: string[] = []
  const client = {
    async createTerminal(_sessionId: string, request: { id: string }) { return { ...info, id: request.id } },
    async closeTerminal(sessionId: string, id: string) {
      closed.push(`${sessionId}:${id}`)
      if (options.close !== undefined) await options.close(sessionId, id)
    },
  }
  const hosts = {
    securityState: () => ({ effective: { allowRemoteTerminal: options.allow ?? true } }),
    supportsAgent: (_hostId: string, capability: string) => capability === 'terminal.native',
    agentFor: () => client,
  }
  const mirrors = {
    mirrorFor: (sessionId: string) => sessionId === 's1' ? { hostId: 'h1', remoteSessionId: 'remote-s1' } : undefined,
    remoteFileContext: () => undefined,
  }
  const ctx = { get: () => undefined, logger: { warn() {}, debug() {} } }
  return { terminals: new RemoteTerminals(ctx as never, hosts as never, mirrors as never, stateDir), closed }
}

describe('owned terminal persistence', () => {
  it('records, reloads and forgets entries atomically; corrupt files are ignored with a warning', async () => {
    const dir = freshDir()
    const store = new OwnedTerminalStore(dir)
    await store.load()
    assert.deepEqual(store.entries(), [])
    store.record({ hostId: 'h1', remoteSessionId: 'rs', terminalId: 't1' })
    await store.flush()
    const file = join(dir, 'owned-terminals.json')
    const written = JSON.parse(readFileSync(file, 'utf8')) as { version: number; entries: unknown[] }
    assert.equal(written.version, 1)
    assert.deepEqual(written.entries, [{ hostId: 'h1', remoteSessionId: 'rs', terminalId: 't1' }])

    const reloaded = new OwnedTerminalStore(dir)
    await reloaded.load()
    assert.deepEqual(reloaded.entries(), written.entries)
    reloaded.forget({ hostId: 'h1', remoteSessionId: 'rs', terminalId: 't1' })
    await reloaded.flush()
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries, [])

    writeFileSync(file, '{not json')
    const warnings: string[] = []
    const corrupt = new OwnedTerminalStore(dir, message => warnings.push(message))
    await corrupt.load()
    assert.deepEqual(corrupt.entries(), [])
    assert.ok(warnings.some(line => line.includes('ignoring unreadable')))
  })

  it('closes terminals created before a local Host restart when the security policy starts disabled', async () => {
    const dir = freshDir()
    const first = harness(dir)
    await first.terminals.create('s1', { id: 't1', cols: 80, rows: 24 })
    await first.terminals.dispose()
    assert.deepEqual(first.closed, [], 'plugin unload must not close native terminals')

    const restarted = harness(dir, { allow: false })
    await restarted.terminals.start()
    assert.deepEqual(restarted.closed, ['remote-s1:t1'], 'the persisted terminal must be closed after restart')
    const reloaded = new OwnedTerminalStore(dir)
    await reloaded.load()
    assert.deepEqual(reloaded.entries(), [], 'a successful close removes the persisted entry')
  })

  it('forgets already-gone terminals and keeps failures for a later retry', async () => {
    const dir = freshDir()
    const first = harness(dir)
    await first.terminals.create('s1', { id: 'gone', cols: 80, rows: 24 })
    await first.terminals.create('s1', { id: 'busy', cols: 80, rows: 24 })
    await first.terminals.dispose()
    let offline = true
    const retry = harness(dir, {
      allow: false,
      close: async (_sessionId, id) => {
        if (id === 'gone') throw Object.assign(new Error('no such terminal'), { code: 'terminal/unavailable' })
        if (id === 'busy' && offline) throw Object.assign(new Error('host offline'), { code: 'host/not-connected' })
      },
    })
    await retry.terminals.start()
    assert.ok(retry.closed.includes('remote-s1:gone'))
    assert.ok(retry.closed.includes('remote-s1:busy'))
    const stored = new OwnedTerminalStore(dir)
    await stored.load()
    assert.deepEqual(stored.entries().map(entry => entry.terminalId), ['busy'], 'only the unreachable terminal stays recorded')

    offline = false
    await retry.terminals.closeOwned()
    const after = new OwnedTerminalStore(dir)
    await after.load()
    assert.deepEqual(after.entries(), [], 'the retried close removes the remaining entry')
  })

  it('removes a persisted entry when the user closes the terminal normally', async () => {
    const dir = freshDir()
    const { terminals } = harness(dir)
    await terminals.create('s1', { id: 't1', cols: 80, rows: 24 })
    await terminals.close('s1', 't1')
    await terminals.dispose()
    const stored = new OwnedTerminalStore(dir)
    await stored.load()
    assert.deepEqual(stored.entries(), [])
  })
})
