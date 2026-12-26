/**
 * Discovery reports host facts as a structured result, never as one mixed
 * `agent/stopped` error.
 *
 * @module test/agent-probe-kinds
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LocalError } from '../../src/errors.ts'
import { agentCommandKind, discoveryProbeCommand, interpretDiscoveryOutput } from '../../src/ssh/probe.ts'

const state = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  version: 2,
  token: 'a'.repeat(64),
  port: 41_234,
  pid: 4_242,
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:05.000Z',
  agentVersion: '2.2.3',
  dshVersion: '0.3.0-rc.2',
  url: 'http://127.0.0.1:41234',
  ...extra,
})

const probeOutput = (alive: 0 | 1, command: string, portOpen: '0' | '1' | 'unknown', doc: string): string =>
  `ALIVE=${alive}\nCOMM=${command}\nPORT_OPEN=${portOpen}\n${doc}`

describe('interpretation of host probe output', () => {
  it('reports live when the pid answers, looks like node/dsh, and the port opens or is unknown', () => {
    for (const portOpen of ['1', 'unknown'] as const) {
      const result = interpretDiscoveryOutput(probeOutput(1, 'node', portOpen, state()), 12)
      assert.equal(result.kind, 'live')
      assert.equal(result.kind === 'live' ? result.state.port : 0, 41_234)
      assert.equal(result.latencyMs, 12)
    }
  })

  it('distinguishes pid-dead, command-mismatch and port-closed as not-running reasons', () => {
    const dead = interpretDiscoveryOutput(probeOutput(0, '', '1', state()), 1)
    assert.equal(dead.kind, 'not-running')
    assert.equal(dead.kind === 'not-running' ? dead.reason : '', 'pid-dead')

    const recycled = interpretDiscoveryOutput(probeOutput(1, 'nginx', '1', state()), 1)
    assert.equal(recycled.kind, 'not-running')
    assert.equal(recycled.kind === 'not-running' ? recycled.reason : '', 'command-mismatch')

    const closed = interpretDiscoveryOutput(probeOutput(1, 'node', '0', state()), 1)
    assert.equal(closed.kind, 'not-running')
    assert.equal(closed.kind === 'not-running' ? closed.reason : '', 'port-closed')
  })

  it('reports absent when no document exists', () => {
    assert.deepEqual(interpretDiscoveryOutput('', 3), { kind: 'absent', latencyMs: 3 })
    assert.deepEqual(interpretDiscoveryOutput('ALIVE=0\nCOMM=\nPORT_OPEN=unknown\n', 3), { kind: 'absent', latencyMs: 3 })
  })

  it('reports unreadable for malformed JSON and old-version/stopped shapes', () => {
    const badJson = interpretDiscoveryOutput(probeOutput(1, 'node', '1', '{ not json'), 2)
    assert.equal(badJson.kind, 'unreadable')

    const old = JSON.stringify({
      version: 1,
      token: 'a'.repeat(64),
      port: null,
      pid: 4_242,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z',
      agentVersion: '2.2.3',
      dshVersion: '0.3.0-rc.2',
      url: null,
      stoppedAt: '2026-01-01T00:00:09.000Z',
    })
    const oldResult = interpretDiscoveryOutput(probeOutput(0, '', 'unknown', old), 2)
    assert.equal(oldResult.kind, 'unreadable')
  })
})

describe('host probe command', () => {
  it('reports pid liveness, command name and port reachability beside the document', () => {
    const command = discoveryProbeCommand('~/.dsh/waypoint-agent/agent.json')
    assert.match(command, /kill -0 "\$PID"/u)
    assert.match(command, /ps -p "\$PID" -o comm=/u)
    assert.match(command, /\/dev\/tcp\/127\.0\.0\.1\/\$PORT/u)
    assert.match(command, /ALIVE=/u)
    assert.match(command, /PORT_OPEN=/u)
    assert.match(command, /COMM=/u)
  })

  it('treats an empty or non-agent command name as unknown/mismatch correctly', () => {
    assert.equal(agentCommandKind(''), undefined)
    assert.equal(agentCommandKind('node'), true)
    // Some Linux hosts report Node's main thread name as the process comm.
    assert.equal(agentCommandKind('node-MainThread'), true)
    assert.equal(agentCommandKind('dsh-MainThread'), true)
    assert.equal(agentCommandKind('/usr/bin/dsh'), true)
    assert.equal(agentCommandKind('nginx'), false)
  })
})

describe('local error codes around discovery', () => {
  it('marks not-running, restart-timeout and unreadable retryable by default', () => {
    assert.equal(new LocalError('agent/not-running', 'x').retryable, true)
    assert.equal(new LocalError('agent/restart-timeout', 'x').retryable, true)
    assert.equal(new LocalError('agent/state-unreadable', 'x').retryable, true)
    assert.equal(new LocalError('agent/unavailable', 'x').retryable, true)
  })

  it('keeps protocol-level failures unretryable', () => {
    assert.equal(new LocalError('request/invalid', 'x').retryable, false)
  })
})
