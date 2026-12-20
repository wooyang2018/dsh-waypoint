/**
 * The mirror façade's scope inherits the plugin's dependency map, not the
 * native AgentLoop's. DSH's built-in listeners read `agent.ctx.tools` directly
 * on every registered Agent, so an undeclared `tools` service turns a session
 * creation into `gateway/internal: cannot get property "tools" without inject`.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'

import { inject } from '../../src/index.ts'

describe('mirror façade dependency scope', () => {
  it('lets a façade Agent scope resolve ctx.tools like a native Agent scope', async () => {
    const root = new Context()
    const restrictions: unknown[] = []
    root.provide('tools', {
      restrict(filter: unknown) {
        restrictions.push(filter)
        return () => {}
      },
    } as never)
    for (const name of ['connection', 'credentials', 'workspaceRegistry', 'agents', 'sessions'] as const) {
      root.provide(name, {} as never)
    }

    const seen: { error?: string; scoped?: boolean } = {}
    const fiber = root.plugin({
      name: 'mirror-facade-probe',
      inject,
      apply(ctx) {
        const agent: { id: string; ctx?: Context } = { id: 'mirror-session' }
        const scope = createScope(ctx, agent)
        agent.ctx = scope.ctx
        try {
          // This is the read DSH's Timeline `refresh` performs for every
          // registered Agent on `agent/created` and `tools/change`.
          agent.ctx.tools.restrict({ deny: ['todo_write'] })
          seen.scoped = scopeOf(agent.ctx) === agent
        } catch (error) {
          seen.error = String(error)
        }
      },
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.equal(seen.error, undefined, 'the façade scope must resolve tools')
      assert.equal(seen.scoped, true, 'the façade context remains the agent scope')
      assert.deepEqual(restrictions, [{ deny: ['todo_write'] }])
    } finally {
      await Promise.resolve(fiber.dispose?.())
    }
  })
})
