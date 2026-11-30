/**
 * Agent tools switches: group table, registration conditions, persistence, and
 * the authenticated host endpoint.
 *
 * The group table is the single source for all three, so the tests compare the
 * registrations against it instead of restating names: a tool added to
 * `tools.ts` without a group would otherwise keep its schema in every request
 * even after the matching switch was turned off.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  AGENT_TOOL_GROUPS,
  AGENT_TOOL_GROUP_ORDER,
  AGENT_TOOL_NAMES,
  AGENT_TOOL_SETTINGS_DEFAULT,
  type AgentToolGroup,
} from '../../src/agent-tools.ts'
import { resolveConfig } from '../../src/config.ts'
import { registerHostApi } from '../../src/host-api/handler.ts'
import { PreferencesStore } from '../../src/preferences.ts'
import { RemoteHostsService } from '../../src/service.ts'
import { registerRemoteTools } from '../../src/tools.ts'

const temporary: string[] = []

after(async () => {
  await Promise.all(temporary.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Minimal Cordis stand-in; neither start() nor setAgentTools needs more. */
function fakeContext(warnings: string[] = []) {
  return {
    logger: {
      info() {},
      warn: (...args: unknown[]) => { warnings.push(args.join(' ')) },
      error() {},
      debug() {},
    },
  } as never
}

/** Build a service over an isolated state directory. */
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'dshwp-agent-tools-'))
  temporary.push(home)
  const stateDir = join(home, 'waypoint')
  const config = resolveConfig(
    { stateDir, sshConfigPath: join(home, 'ssh-config'), autoProvision: false },
    { DSH_HOME: home },
  )
  return { home, stateDir, config }
}

describe('Agent tools groups', () => {
  it('splits the thirteen tools into the three switched groups', () => {
    assert.deepEqual(AGENT_TOOL_GROUP_ORDER, ['hosts', 'workspaces', 'sessions'])
    assert.equal(AGENT_TOOL_GROUPS.hosts.length, 6)
    assert.equal(AGENT_TOOL_GROUPS.workspaces.length, 2)
    assert.equal(AGENT_TOOL_GROUPS.sessions.length, 5)
    assert.equal(AGENT_TOOL_NAMES.length, 13)
    assert.equal(new Set(AGENT_TOOL_NAMES).size, 13)
    assert.deepEqual({ ...AGENT_TOOL_SETTINGS_DEFAULT }, { hosts: true, workspaces: true, sessions: true })
  })

  it('registers every tool with a condition that follows its group switch', async () => {
    const captured: { name: string; when?: () => boolean | Promise<boolean> }[] = []
    const ctx = {
      tools: {
        register(definition: { name: string }, options?: { when?: () => boolean | Promise<boolean> }) {
          captured.push({ name: definition.name, when: options?.when })
          return () => {}
        },
      },
    }
    const settings: Record<AgentToolGroup, boolean> = { hosts: true, workspaces: true, sessions: true }
    registerRemoteTools(ctx as never, {
      agentToolsEnabled: (group: AgentToolGroup) => settings[group],
    } as never)

    assert.equal(captured.length, 13)
    assert.deepEqual(captured.map(tool => tool.name).sort(), [...AGENT_TOOL_NAMES].sort())
    for (const tool of captured) {
      assert.equal(typeof tool.when, 'function', `${tool.name} has no activation condition`)
      assert.equal(await tool.when!(), true, `${tool.name} must start enabled`)
    }

    const byName = (name: string) => captured.find(tool => tool.name === name)!
    for (const group of AGENT_TOOL_GROUP_ORDER) {
      settings[group] = false
      for (const name of AGENT_TOOL_GROUPS[group]) {
        assert.equal(await byName(name).when!(), false, `${name} must follow ${group}`)
      }
      // A neighbour in another group keeps its own answer.
      const other = AGENT_TOOL_GROUP_ORDER.find(candidate => candidate !== group)!
      const neighbour = AGENT_TOOL_GROUPS[other][0]!
      assert.equal(await byName(neighbour).when!(), true, `${neighbour} must not follow ${group}`)
      settings[group] = true
    }
  })
})

describe('Agent tools preferences', () => {
  it('defaults to on and persists a single group switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshwp-prefs-'))
    temporary.push(dir)
    const file = join(dir, 'preferences.json')
    const store = new PreferencesStore(file)

    const initial = await store.load()
    assert.deepEqual({ ...initial.agentTools }, { hosts: true, workspaces: true, sessions: true })
    assert.equal(initial.warnings.length, 0)

    await store.save({ hosts: true, workspaces: false, sessions: true })
    const reloaded = await new PreferencesStore(file).load()
    assert.deepEqual({ ...reloaded.agentTools }, { hosts: true, workspaces: false, sessions: true })
    assert.equal(reloaded.warnings.length, 0)
  })

  it('falls back to all-on when the document is damaged', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshwp-prefs-bad-'))
    temporary.push(dir)
    const file = join(dir, 'preferences.json')
    await writeFile(file, '{ not json')
    const loaded = await new PreferencesStore(file).load()
    assert.deepEqual({ ...loaded.agentTools }, { hosts: true, workspaces: true, sessions: true })
    assert.equal(loaded.warnings.length, 1)
  })
})

describe('Agent tools through the service', () => {
  it('applies a switch live and survives a restart', async () => {
    const { home, stateDir, config } = await fixture()
    const service = new RemoteHostsService(fakeContext(), config, { localDshVersion: '0.2.2-rc.5' })
    await service.start()

    assert.equal(service.agentToolsEnabled('workspaces'), true)
    assert.deepEqual({ ...service.state().agentTools }, { hosts: true, workspaces: true, sessions: true })

    const saved = await service.setAgentTools({ workspaces: false })
    assert.equal(saved.workspaces, false)
    assert.equal(service.agentToolsEnabled('workspaces'), false)
    assert.equal(service.state().agentTools.workspaces, false)

    const reloaded = new RemoteHostsService(
      fakeContext(),
      resolveConfig(
        { stateDir, sshConfigPath: join(home, 'ssh-config'), autoProvision: false },
        { DSH_HOME: home },
      ),
      { localDshVersion: '0.2.2-rc.5' },
    )
    await reloaded.start()
    assert.deepEqual({ ...reloaded.state().agentTools }, { hosts: true, workspaces: false, sessions: true })
  })

  it('rejects a non-boolean switch', async () => {
    const { config } = await fixture()
    const service = new RemoteHostsService(fakeContext(), config, { localDshVersion: '0.2.2-rc.5' })
    await service.start()
    await assert.rejects(
      service.setAgentTools({ hosts: 'no' as unknown as boolean }),
      (error: { code?: string }) => error.code === 'request/invalid',
    )
    assert.equal(service.agentToolsEnabled('hosts'), true)
  })
})

describe('Agent tools host endpoint', () => {
  interface Route {
    readonly fetch: (request: Request) => Promise<Response>
  }

  function mount(calls: unknown[]): Route {
    const route: { current?: Route } = {}
    const ctx = {
      connection: {
        fetch: {
          register(spec: { fetch: Route['fetch'] }) {
            route.current = spec
            return async () => {}
          },
        },
      },
    } as never
    const service = {
      async setAgentTools(patch: unknown) {
        calls.push(patch)
        return { hosts: true, workspaces: true, sessions: true, ...(patch as object) }
      },
    } as never
    registerHostApi(ctx, service)
    assert.ok(route.current, 'the host API route must be registered')
    return route.current!
  }

  async function post(route: Route, payload: unknown): Promise<
    | { ok: true; value: unknown }
    | { ok: false; error: { code: string } }
  > {
    const response = await route.fetch(new Request('http://127.0.0.1/api/dsh-waypoint', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'agent-tools', payload }),
    }))
    return await response.json() as never
  }

  it('applies a partial patch and refuses an empty one', async () => {
    const calls: unknown[] = []
    const route = mount(calls)
    const result = await post(route, { hosts: false })
    assert.deepEqual(calls, [{ hosts: false }])
    assert.equal(result.ok, true)

    const refused = await post(route, {})
    assert.equal(refused.ok, false)
    if (!refused.ok) assert.equal(refused.error.code, 'request/invalid')
    assert.equal(calls.length, 1)
  })
})
