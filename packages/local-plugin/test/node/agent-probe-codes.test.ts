/**
 * Discovery reports four distinct facts, and the codes have to keep them apart.
 *
 * This is the test for the bug that put three paragraphs of prose in an acceptance
 * page instead of in the code: every one of these used to throw
 * `agent/unavailable`, which the connect path reads as "this host was never
 * provisioned". A graceful `systemctl restart` writes `port: null` and a
 * `stoppedAt` on its way out, so it landed in that branch and a plain restart ran
 * a full `npm install` against a host whose only problem was that nothing was
 * listening.
 *
 * @module test/agent-probe-codes
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isAgentLive, isAgentReachable } from '@dsh-waypoint/protocol'
import { LocalError } from '../../src/errors.ts'

/** A state file that describes a listener a caller could talk to. */
const live = {
  version: 1,
  token: 'a'.repeat(64),
  port: 41_234,
  pid: 4_242,
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:05.000Z',
  agentVersion: '1.5.1',
  dshVersion: '0.2.2-rc.5',
  url: 'http://127.0.0.1:41234',
} as const

describe('discovery state distinguishes stopped from never-installed', () => {
  it('calls a live listener live', () => {
    assert.equal(isAgentLive(live), true)
  })

  it('calls a graceful shutdown stopped, and that is not "unavailable"', () => {
    // `withStopped` writes exactly this pair on the way out. Treating it as
    // "the agent is not installed here" is what triggered the reinstall.
    const stopped = { ...live, port: null, url: null, stoppedAt: '2026-01-01T00:00:09.000Z' }
    assert.equal(isAgentLive(stopped), false)
  })

  it('calls a state file with no port and no stop note dead too', () => {
    // The window before the listener binds: `openState` carries the previous port
    // forward but a fresh file has `null`. It describes no listener either way.
    assert.equal(isAgentLive({ ...live, port: null, url: null }), false)
  })
})

describe('a signalled process leaves a document that still looks alive', () => {
  it('isAgentLive alone cannot tell a dead pid from a live one', () => {
    // The measured defect: SIGKILL a `dsh web` and `agent.json` keeps
    // `port: 40023, pid: 749387, stoppedAt: undefined` forever, because the
    // process never got a turn to rewrite it. The shape check says "live", and
    // every caller that trusted it dialed a dead port.
    assert.equal(isAgentLive(live), true, 'the document still describes a listener')
    assert.equal(isAgentReachable(live, false), false, 'but the host says its owner is gone')
  })

  it('needs both the document and the host to agree', () => {
    assert.equal(isAgentReachable(live, true), true)
    // A live pid with no port is a process that has not bound yet.
    assert.equal(isAgentReachable({ ...live, port: null }, true), false)
    // A stop note wins over a recycled pid.
    assert.equal(isAgentReachable({ ...live, stoppedAt: '2026-01-01T00:00:09.000Z' }, true), false)
  })
})

describe('local error codes force a decision at every catch site', () => {
  it('marks the two new facts retryable by default', () => {
    // Both are states a wall clock can change on its own: a listener appears, or a
    // torn read is followed by a complete one. A non-retryable default here would
    // park a host whose only problem was timing.
    assert.equal(new LocalError('agent/stopped', 'x').retryable, true)
    assert.equal(new LocalError('agent/state-unreadable', 'x').retryable, true)
    assert.equal(new LocalError('agent/unavailable', 'x').retryable, true)
  })

  it('keeps the protocol-level failures unretryable', () => {
    // A rejected credential and a version mismatch answer the same way forever, so
    // reconnecting only buries the cause under later timeouts. The rule lives on
    // the code, not on the error's class, so an ordinary error is retryable.
    assert.equal(new LocalError('request/invalid', 'x').retryable, false)
  })
})
