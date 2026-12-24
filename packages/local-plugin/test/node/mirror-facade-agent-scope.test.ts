/**
 * The mirror façade's scope must inherit the same dependency API as a native
 * Agent's scope. DSH's built-in listeners read `agent.ctx.tools` directly on
 * every registered Agent, so minting the façade from the plugin's own context
 * (whose inject list is narrower) turned a session creation into
 * `gateway/internal: cannot get property "tools" without inject`.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Context, Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'

import { inject } from '../../src/index.ts'
import { LazyRemoteMirrorAgent, RemoteMirrorAgent } from '../../src/mirror/agents.ts'

describe('mirror façade agent scope', () => {
  it('mints façade scopes from the AgentLoop context so DSH agent listeners can read agent.ctx.tools', async () => {
    const root = new Context()
    const restrictions: unknown[] = []
    const scopes: unknown[] = []

    class FakeTools extends Service {
      constructor(ctx: Context) {
        super(ctx, 'tools')
      }
      restrict(filter: unknown) {
        restrictions.push(filter)
        scopes.push(scopeOf(this.ctx))
        return () => {}
      }
    }

    class FakeAgentLoop extends Service {
      static inject = ['tools']
      readonly runtime: { ctx: Context }
      constructor(ctx: Context) {
        super(ctx, 'agentLoop')
        this.runtime = { ctx }
      }
    }

    root.plugin(FakeTools)
    root.plugin(FakeAgentLoop)
    for (const name of ['connection', 'credentials', 'workspaceRegistry', 'agents', 'sessions'] as const) {
      root.provide(name, {} as never)
    }
    root.provide('typertGateway', { hasLiveClient: () => true })

    const seen: { error?: string; remote?: unknown; lazy?: unknown } = {}
    const fiber = root.plugin({
      name: 'mirror-facade-probe',
      inject,
      apply(ctx) {
        try {
          const mirror = {} as never
          const remote = new RemoteMirrorAgent(
            mirror,
            { session: { id: 'mirror-session' } } as never,
            ctx,
            {} as never,
          )
          const lazy = new LazyRemoteMirrorAgent(
            mirror,
            { session: { id: 'lazy-session' } } as never,
            ctx,
            {} as never,
          )
          // These are the reads DSH's Timeline `refresh` performs for every
          // registered Agent on `agent/created` and `tools/change`.
          remote.ctx.tools.restrict({ deny: ['todo_write'] })
          lazy.ctx.tools.restrict({ deny: ['todo_write'] })
          seen.remote = remote
          seen.lazy = lazy
        } catch (error) {
          seen.error = String(error)
        }
      },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.ok(inject.includes('agentLoop'), 'the plugin must wait for the AgentLoop service')
      assert.equal(seen.error, undefined, 'the façade scope must resolve tools')
      assert.equal(scopes.length, 2)
      assert.equal(scopes[0], seen.remote, 'the remote façade context remains its own agent scope')
      assert.equal(scopes[1], seen.lazy, 'the lazy façade context remains its own agent scope')
      assert.deepEqual(restrictions, [{ deny: ['todo_write'] }, { deny: ['todo_write'] }])
    } finally {
      await Promise.resolve(fiber.dispose?.())
    }
  })
})
