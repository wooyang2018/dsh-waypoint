/**
 * Neither process on one `DSH_HOME` may erase the other's state record.
 *
 * `describeLiveSquatter` refuses to *start* a second `dsh web`; this is the other
 * half of the same collision, and it is the half nobody could see. A process that
 * was already running when the second one exited writes `withStopped(...)` from
 * its own `dispose()` — `port: null`, a `stoppedAt` note, and the dead process's
 * pid. Discovery then reports "stopped" for a host whose listener is up and whose
 * port every connected client is still dialling, which reads as an agent that
 * died on its own and comes back at random.
 *
 * The guard is therefore about *ownership at write time*: a record naming another
 * live owner belongs to that owner. A record that says its owner stopped, or one
 * that names this process, is this process's to replace — otherwise an ordinary
 * restart could never write its own ending.
 *
 * @module test/agent-state-ownership
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { RemoteAgentService } from '../src/service.ts'
import { readState, stateOwnedByOther, type AgentState } from '../src/state.ts'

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
    version: 1,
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

describe('a state record belongs to the process it names', () => {
  it('is not ours when it names a different pid with no recorded stop', () => {
    // The predicate reads only `stoppedAt`; liveness is `describeLiveSquatter`'s
    // job (it takes a probe). A killed owner also leaves no `stoppedAt`, and this
    // guard still keeps that record for the startup probe to classify.
    assert.equal(stateOwnedByOther(record(4242), process.pid), true)
  })

  it('is ours once the record says its owner stopped', () => {
    // The ordinary restart: the previous process wrote its ending, so the file is
    // history and the next `withStopped` may replace it.
    const stopped = record(4242, { port: null, url: null, stoppedAt: '2026-01-01T00:00:09.000Z' })
    assert.equal(stateOwnedByOther(stopped, process.pid), false)
  })

  it('is ours when it already names this process', () => {
    assert.equal(stateOwnedByOther(record(process.pid), process.pid), false)
  })

  it('is ours when there is no record to keep', () => {
    assert.equal(stateOwnedByOther(undefined, process.pid), false)
  })
})

describe('an exiting process leaves another owner record alone', () => {
  it('keeps the state file written by a different owner', async () => {
    // The measured collision, in order: our listener binds and writes its state,
    // the second process starts and exits, and *its* dispose overwrites the file
    // with its own stopped record — after which the first process exits and, before
    // this guard, did the same back to the survivor.
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    const stub = stubContext()
    const service = await RemoteAgentService.create(stub.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    assert.equal(service.state.port, 12_345)

    const survivor = record(4242, { port: 43_210, url: 'http://127.0.0.1:43210' })
    await writeFile(stateFile, `${JSON.stringify(survivor, null, 2)}\n`, 'utf8')

    await service.dispose()

    const after = await readState(stateFile)
    assert.equal(after?.pid, 4242, 'the survivor still owns the record')
    assert.equal(after?.port, 43_210, 'and its port is still the one clients dial')
    assert.equal(after?.stoppedAt, undefined, 'the file must not claim the listener stopped')
  })

  it('writes its own ending when the record is its own', async () => {
    // The guard must not make the ordinary exit silent: a process that still owns
    // the file has to say it stopped, or discovery reports a port nobody holds.
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    const stub = stubContext()
    const service = await RemoteAgentService.create(stub.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })

    await service.dispose()

    const after = await readState(stateFile)
    assert.equal(after?.pid, process.pid)
    assert.equal(after?.port, null, 'a stopped record names no port')
    assert.equal(typeof after?.stoppedAt, 'string')
    assert.equal(stub.warnings.length, 0, 'a normal exit is not a warning')
  })

  it('replaces a record it cannot read, rather than leaving garbage behind', async () => {
    // `readState` rejects on a malformed file, and that is deliberately read as "no
    // record names a live owner": `writeState` is atomic (temp + rename), so a
    // malformed file is corruption rather than a writer caught mid-write, and
    // leaving it there makes every later read of the host fail. Writing our own
    // ending is the recovery.
    const directory = await tempDirectory()
    const stateFile = join(directory, 'agent.json')
    const stub = stubContext()
    const service = await RemoteAgentService.create(stub.ctx as never, {
      stateFile,
      token: 'state-ownership-test-token',
    })
    await writeFile(stateFile, '{ not json\n', 'utf8')

    await service.dispose()

    const after = await readState(stateFile)
    assert.equal(after?.pid, process.pid, 'the corrupted record is replaced by a valid one')
    assert.equal(after?.port, null)
  })
})
