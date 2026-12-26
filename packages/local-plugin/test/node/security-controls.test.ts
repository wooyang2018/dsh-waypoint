import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { RemoteTerminals } from '../../src/remote/terminal.ts'
import type { RemoteProvisioner } from '../../src/remote/provisioner.ts'
import { resolveSecurityState } from '../../src/security-settings.ts'
import { hostServiceFixture } from '../support/host-service-fixture.ts'

describe('port-forwarding security switch', () => {
  it('stops active forwards, refuses new work, and does not rebuild on re-enable', async () => {
    const fixture = await hostServiceFixture({ planLocalPort: async () => 45_173 })
    try {
      assert.deepEqual(fixture.service.state().security.effective, {
        allowPortForwarding: true,
        allowRemoteTerminal: true,
        allowLocalModelCredentials: true,
      })
      await fixture.service.connect(fixture.hostId)
      const published = await fixture.service.publishPort(fixture.hostId, 5_173)
      assert.equal(published.phase, 'listening')
      assert.equal(fixture.forwards.length, 1)

      const state = await fixture.service.setSecuritySettings({ allowPortForwarding: false })
      assert.equal(state.effective.allowPortForwarding, false)
      assert.equal(fixture.service.state().security.effective.allowPortForwarding, false)
      assert.equal(fixture.forwards[0]?.stopCount(), 1, 'the active forward child must be stopped immediately')
      assert.deepEqual(fixture.service.view(fixture.hostId).forwards, [])
      await assert.rejects(
        fixture.service.publishPort(fixture.hostId, 5_174),
        (error: { code?: string }) => error.code === 'port/disabled',
      )
      await assert.rejects(
        fixture.service.webUrl(fixture.hostId),
        (error: { code?: string }) => error.code === 'port/disabled',
      )

      await fixture.service.setSecuritySettings({ allowPortForwarding: true })
      assert.equal(fixture.forwards.length, 1, 're-enabling must not create a new forward by itself')
    } finally {
      await fixture.close()
    }
  })
})

describe('remote-terminal security switch', () => {
  it('withdraws the terminal capability from the connected host when disabled', async () => {
    const fixture = await hostServiceFixture({
      capabilities: ['health', 'file.watch', 'web.url', 'terminal.native'],
    })
    try {
      await fixture.service.connect(fixture.hostId)
      assert.equal(fixture.service.supportsAgent(fixture.hostId, 'terminal.native'), true)
      await fixture.service.setSecuritySettings({ allowRemoteTerminal: false })
      assert.equal(fixture.service.supportsAgent(fixture.hostId, 'terminal.native'), false)
      await fixture.service.setSecuritySettings({ allowRemoteTerminal: true })
      assert.equal(fixture.service.supportsAgent(fixture.hostId, 'terminal.native'), true)
    } finally {
      await fixture.close()
    }
  })

  it('reports no shells/terminals and refuses create, input, and attach', async () => {
    const hosts = {
      securityState: () => resolveSecurityState({
        allowPortForwarding: true,
        allowRemoteTerminal: false,
        allowLocalModelCredentials: true,
      }, { portForwarding: true }),
      supportsAgent: () => true,
      agentFor: () => { throw new Error('security refusal must happen before contacting the agent') },
    }
    const terminals = new RemoteTerminals({} as never, hosts as never, {} as never, mkdtempSync(join(tmpdir(), 'dsh-waypoint-terminal-state-')))
    assert.deepEqual(await terminals.shells('session-1'), [])
    assert.deepEqual(await terminals.list('session-1'), [])
    await assert.rejects(
      terminals.create('session-1', { id: 't1', cols: 80, rows: 24 }),
      (error: { code?: string }) => error.code === 'terminal/disabled',
    )
    await assert.rejects(
      terminals.input('session-1', 'terminal-1', 'att-1', [{ type: 'write', sequence: 1, data: 'ls\n', typed: true }]),
      (error: { code?: string }) => error.code === 'terminal/disabled',
    )
    const frames = terminals.attach('session-1', 'terminal-1', 'att-1', new AbortController().signal)
    await assert.rejects(
      frames.next(),
      (error: { code?: string }) => error.code === 'terminal/disabled',
    )
  })
})

describe('local model credential security switch', () => {
  it('stops the proxy, disconnects proxy hosts, and refuses the proxy source', async () => {
    const restarts: Array<Record<string, unknown>> = []
    const provisioner = {
      ensureInstalled: async () => {},
      restartRemote: async (_target: unknown, options: Record<string, unknown> = {}) => {
        restarts.push(options)
      },
    } as unknown as RemoteProvisioner
    const fixture = await hostServiceFixture({
      resolveModelKey: async () => 'sk-local-test',
      provisioner,
      modelSource: 'proxy',
    })
    try {
      await fixture.service.connect(fixture.hostId)
      assert.equal(fixture.service.view(fixture.hostId).modelProxy, true)

      const state = await fixture.service.setSecuritySettings({ allowLocalModelCredentials: false })
      assert.equal(state.effective.allowLocalModelCredentials, false)
      assert.equal(restarts.length, 0, 'there is no copied-key environment left to rewrite')
      assert.equal(fixture.service.view(fixture.hostId).modelProxy, false)
      assert.notEqual(fixture.service.view(fixture.hostId).phase, 'connected')

      await assert.rejects(
        fixture.service.setModelSource(fixture.hostId, 'proxy'),
        (error: { code?: string }) => error.code === 'model/credentials-disabled',
      )
    } finally {
      await fixture.close()
    }
  })

  it('leaves a direct host connected when local model credentials are disabled', async () => {
    const fixture = await hostServiceFixture({ modelSource: 'direct' })
    try {
      await fixture.service.connect(fixture.hostId)
      assert.equal(fixture.service.view(fixture.hostId).modelProxy, false)
      const state = await fixture.service.setSecuritySettings({ allowLocalModelCredentials: false })
      assert.equal(state.effective.allowLocalModelCredentials, false)
      assert.equal(fixture.service.view(fixture.hostId).phase, 'connected')
    } finally {
      await fixture.close()
    }
  })
})
