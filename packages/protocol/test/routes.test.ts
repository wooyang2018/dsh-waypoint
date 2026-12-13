/**
 * Every fixed path in `AGENT_ROUTES` must be routable.
 *
 * The matcher used to be twenty-six `case` labels that restated the constant list
 * beside it with no link to it. Adding a constant and forgetting the label left a
 * path that `AGENT_ROUTES` published, that clients therefore built and sent, and
 * that the agent answered with a 404 — and nothing failed at build time, because
 * the two lists were independent text.
 *
 * `STATIC_ROUTES` is now keyed by the union of the constants' own values, so an
 * omission is a missing property `tsc` names. This file covers the half the type
 * system cannot: that each key still *matches*, which a mistyped `kind` would break
 * without breaking the key set. The exhaustive list below is read from the same
 * `AGENT_ROUTES` object the agent dispatches on, so it cannot drift into a
 * hand-copied second list.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AGENT_ROUTES, matchAgentRoute } from '../src/index.ts'

describe('static route table', () => {
  it('routes every fixed path to a kind', () => {
    const missing: string[] = []
    for (const [name, path] of Object.entries(AGENT_ROUTES)) {
      if (matchAgentRoute(path) === undefined) missing.push(`${name} (${path})`)
    }
    assert.deepEqual(missing, [], 'every AGENT_ROUTES constant must be matched by STATIC_ROUTES')
  })

  it('routes each fixed path to a kind, and no two to the same wrong one', () => {
    // A key set can be complete while the values are copy-paste slips: two paths
    // pointing at one kind leaves the other kind unreachable, and the request that
    // hits it is served by the wrong handler rather than refused.
    const kinds = Object.values(AGENT_ROUTES).map(path => matchAgentRoute(path)?.kind)
    const duplicated = kinds.filter((kind, index) => kinds.indexOf(kind) !== index)
    assert.deepEqual(duplicated, [], 'two fixed paths must not resolve to the same kind')
  })

  it('answers undefined for a path no constant publishes', () => {
    assert.equal(matchAgentRoute('/dsh-waypoint-agent/api/v1/not-a-route'), undefined)
  })

  it('still routes the parameterised families by prefix', () => {
    // These are matched below the table and are the reason a table alone is not
    // enough; a regression here would 404 every session sub-resource.
    assert.deepEqual(matchAgentRoute(`${AGENT_ROUTES.terminals}/abc123/attach`), {
      kind: 'terminal-attach',
      terminalId: 'abc123',
    })
    assert.deepEqual(matchAgentRoute(`${AGENT_ROUTES.sessions}/s1/events`), {
      kind: 'session-events',
      sessionId: 's1',
    })
  })
})
