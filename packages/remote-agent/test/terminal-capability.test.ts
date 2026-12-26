/**
 * Whether a host serves a terminal is decided by the presence of the remote
 * DSH's native terminal services (typertGateway, connection.browserPeer,
 * terminalController), advertised as `terminal.native`. The retired
 * self-managed `terminal` capability is never advertised by this agent.
 *
 * @module test/terminal-capability
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

function context(withNative: boolean) {
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  const native = {
    typertGateway: { invoke: async () => undefined, stream: async () => (async function* () {})() },
    connection: { browserPeer: { signal: new AbortController().signal, principal: { kind: 'owner' } } },
    terminalController: {},
  }
  return {
    webServer,
    workspaceRegistry: { list: () => [] },
    get: (key: string) => {
      if (key === 'webServer') return webServer
      if (key === 'workspaceRegistry') return { list: () => [] }
      if (withNative && Object.hasOwn(native, key)) return (native as Record<string, unknown>)[key]
      return undefined
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
  }
}

async function agent(withNative: boolean): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-terminal-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(context(withNative) as never, { stateFile: join(dir, 'agent.json') })
}

describe('the terminal capability follows the native terminal services', () => {
  it('advertises terminal.native (and not the retired terminal) when all three native services exist', async () => {
    const service = await agent(true)
    try {
      const capabilities = service.hostInfo('h').capabilities
      assert.ok(capabilities.includes('terminal.native'), 'native terminal services must be advertised')
      assert.equal(capabilities.includes('terminal'), false, 'the self-managed terminal surface is retired')
    } finally {
      await service.dispose()
    }
  })

  it('withholds both terminal capabilities when the native services are absent', async () => {
    const service = await agent(false)
    try {
      const capabilities = service.hostInfo('h').capabilities
      assert.equal(capabilities.includes('terminal.native'), false)
      assert.equal(capabilities.includes('terminal'), false)
    } finally {
      await service.dispose()
    }
  })

  it('keeps every other capability regardless, because only the terminal needs the native services', async () => {
    const service = await agent(false)
    try {
      const capabilities = service.hostInfo('h').capabilities
      for (const required of ['health', 'session.snapshot', 'file.read', 'file.list'] as const) {
        assert.ok(capabilities.includes(required), `${required} must survive missing terminal services`)
      }
    } finally {
      await service.dispose()
    }
  })
})
