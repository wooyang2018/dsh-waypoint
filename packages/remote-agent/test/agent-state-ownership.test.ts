/**
 * An exiting process no longer writes the state file.
 *
 * The record belongs to the last process that bound a listener; whether that
 * process still serves is a host-side probe question. That removes the whole
 * class of collisions where one process's exit note overwrote another
 * process's live record. These tests pin the two remaining write-related
 * guarantees: `dispose` leaves the file byte-for-byte alone, and a record this
 * build cannot read does not block the next start.
 *
 * @module test/agent-state-ownership
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { RemoteAgentService } from '../src/service.ts'
import { openState, parseState, type AgentState } from '../src/state.ts'

const tempDirectories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-waypoint-owner-'))
  tempDirectories.push(directory)
  return directory
}

after(async () => {
  await Promise.all(tempDirectories.map(directory => rm(directory, { recursive: true, force: true })))
})

/** A state record one running agent wrote. */
function record(pid: number, extra: Partial<AgentState> = {}): AgentState {
  return {
    version: 2,
    token: 'b'.repeat(64),
    port: 41_234,
    pid,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    agentVersion: '1.6.0',
    dshVersion: '0.3.0-rc.2',
    url: 'http://127.0.0.1:41234',
    ...extra,
  }
}

/**
 * The smallest Cordis surface `RemoteAgentService.create` and `dispose` touch.
 *
 * The agent registers its approval and question bridges through `effect`, reads
 * the bound port off `webServer`, and resolves every other service through `get`
 * — which is why the stub answers `undefined` for anything it does not carry.
 */
function stubContext(): { ctx: unknown; warnings: string[] } {
  const warnings: string[] = []
  const ctx = {
    logger: {
      info() {},
      warn(message: string) { warnings.push(message) },
      debug() {},
      error() {},
    },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => undefined },
    off() {},
    get() { return undefined },
    webServer: {
      register: () => () => {},
      port: 12_345,
      getOrigin: () => 'http://127.0.0.1:12345',
    },
  }
  return { ctx, warnings }
}

describe('dispose leaves the state record alone', () => {
  it('writes a bound version-2 record on start and keeps a survivor record untouched on exit', async () => {
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    const stub = stubContext()
    const service = await RemoteAgentService.create(stub.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    // The bind-time record is complete and has no stop marker.
    const bound = parseState(await readFile(stateFile, 'utf8'))
    assert.equal(bound.port, 12_345)
    assert.equal(bound.pid, process.pid)
    assert.equal(bound.version, 2)
    assert.equal('stoppedAt' in bound, false)

    // Another owner's live record is left byte-for-byte alone on our exit.
    const survivor = record(4242, { port: 43_210, url: 'http://127.0.0.1:43210' })
    const survivorText = `${JSON.stringify(survivor, null, 2)}\n`
    await writeFile(stateFile, survivorText, 'utf8')
    await service.dispose()
    assert.equal(await readFile(stateFile, 'utf8'), survivorText)
    assert.equal(stub.warnings.length, 0)
  })

  it('leaves its own record readable after exit so the host probe decides liveness', async () => {
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    const stub = stubContext()
    const service = await RemoteAgentService.create(stub.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    const before = await readFile(stateFile, 'utf8')
    await service.dispose()
    assert.equal(await readFile(stateFile, 'utf8'), before)
    const after = parseState(await readFile(stateFile, 'utf8'))
    assert.equal(after.pid, process.pid)
    assert.equal(after.port, 12_345)
    assert.equal(stub.warnings.length, 0, 'a normal exit is not a warning')
  })
})

describe('an old or unreadable record does not block the next start', () => {
  it('replaces a corrupted record when the listener binds', async () => {
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    // Start, then corrupt the file; a fresh start must overwrite it with a valid record.
    const stub1 = stubContext()
    const first = await RemoteAgentService.create(stub1.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    await first.dispose()
    await writeFile(stateFile, '{ not json\n', 'utf8')
    const opened = await openState(stateFile, '')
    assert.equal(opened.existing, undefined)
    assert.equal(opened.fileExisted, true)

    const stub2 = stubContext()
    const second = await RemoteAgentService.create(stub2.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    const after = parseState(await readFile(stateFile, 'utf8'))
    assert.equal(after.pid, process.pid)
    assert.equal(after.port, 12_345)
    assert.equal(after.token, 'state-ownership-test-token')
    await second.dispose()
  })
})
