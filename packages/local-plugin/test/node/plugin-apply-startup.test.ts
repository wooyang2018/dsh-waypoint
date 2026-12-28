/**
 * `apply` must bring the services it constructs up before returning.
 *
 * `RemoteHostsService.start()` is what loads `hosts.json` (and auto-connects
 * opted-in hosts); `RemoteMirrorService.start()` loads workspace bindings and
 * arms periodic discovery; `RemoteTerminals.start()` loads owned terminal
 * records. A refactor of the adapter installers once deleted those calls with
 * the surrounding `installChecked` blocks, and nothing caught it: the wrapper
 * returned a fully constructed but silent plugin. This test drives the real
 * `apply` over a registry on disk and asserts the loaded host count reaches
 * the startup log line.
 *
 * @module test/plugin-apply-startup
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { Context } from '@deepseek-ai/cordis'

import { apply } from '../../src/index.ts'

const temporary: string[] = []

after(async () => {
  await Promise.all(temporary.map(dir => rm(dir, { recursive: true, force: true })))
})

/** One host record as `hosts.json` stores it (autoConnect stays off: no SSH). */
function hostRecord() {
  const now = '2026-01-01T00:00:00.000Z'
  return {
    id: 'apply-startup-00000a',
    label: 'apply-startup',
    sshTarget: 'apply-startup-host',
    sshPort: null,
    remoteAgentPort: null,
    token: null,
    autoConnect: false,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * A host registry with one saved record, and the minimal services `apply`
 * touches before and around the startup calls.
 */
async function registryOnDisk(): Promise<{ home: string; stateDir: string }> {
  const home = await mkdtemp(join(tmpdir(), 'dshwp-apply-startup-'))
  temporary.push(home)
  const stateDir = join(home, 'waypoint')
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    join(stateDir, 'hosts.json'),
    JSON.stringify({ version: 1, hosts: [hostRecord()] }, null, 2),
  )
  return { home, stateDir }
}

function stubContext(): { ctx: Context; info: string[] } {
  const ctx = new Context()
  const info: string[] = []
  ctx.logger.info = (...args: unknown[]) => {
    // Cordis loggers receive a printf-style template plus its arguments; keep
    // the formatted line so assertions read like the startup output.
    const [template, ...rest] = args
    info.push(String(template).replace(/%[sd]/gu, () => String(rest.shift() ?? '')))
  }
  ctx.logger.warn = () => {}
  ctx.logger.error = () => {}
  ctx.logger.debug = () => {}
  ctx.provide('connection', { fetch: { register: () => async () => {} } } as never)
  ctx.provide('typertGateway', {
    hasLiveClient: () => true,
    subscribe: () => ({ dispose: () => {} }),
    invoke: async () => undefined,
  } as never)
  ctx.provide('credentials', { resolve: async () => ({ value: 'test-credential' }) } as never)
  ctx.provide('workspaceRegistry', {} as never)
  ctx.provide('agents', { get: () => undefined, values: () => [] } as never)
  ctx.provide('sessions', { get: () => undefined } as never)
  ctx.provide('agentLoop', {} as never)
  return { ctx, info }
}

describe('plugin apply startup', () => {
  it('loads the saved host registry before reporting startup', async () => {
    const { home, stateDir } = await registryOnDisk()
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const { ctx, info } = stubContext()
    try {
      await apply(ctx, { stateDir, mirrorRemote: false })
      const summary = info.find(line => line.includes('host(s)'))
      assert.ok(summary !== undefined, 'apply reports its host count')
      assert.match(summary, /dsh-waypoint: 1 host\(s\)/u, 'the saved host was loaded by service.start()')
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await ctx.fiber.dispose()
    }
  })
})
