/**
 * The one place two processes on one `DSH_HOME` can be stopped: the second one.
 *
 * This is the code-side answer to the third finding that lived in an acceptance
 * page. A desktop app with `autoProvision` on sees a host die and starts *its own*
 * `dsh web`; both then write `agent.json`, and the survivor's state file gets
 * replaced by the dead process's exit note. Discovery reports a port nobody holds,
 * and the host looks like it is failing at random.
 *
 * The local plugin cannot prevent this — it never learns about the second process
 * until the file is already wrong — so the rule has to be enforced at startup, by
 * the process that would be second.
 *
 * @module test/agent-squatter
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { describeLiveSquatter, type AgentState } from '../src/state.ts'

/** A state file naming `pid`, which a running agent wrote. */
function state(pid: number, extra: Partial<AgentState> = {}): AgentState {
  return {
    version: 1,
    token: 'a'.repeat(64),
    port: 41_234,
    pid,
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    agentVersion: '1.5.1',
    dshVersion: '0.2.2-rc.5',
    url: 'http://127.0.0.1:41234',
    ...extra,
  }
}

/** A process table where only `alive` holds a pid. */
const table = (alive: Record<number, string>) => (pid: number) => ({
  alive: pid in alive,
  command: alive[pid] ?? '',
})

describe('refusing to be the second dsh web on one DSH_HOME', () => {
  it('refuses when a live dsh holds the recorded pid', () => {
    const reason = describeLiveSquatter(state(4242), table({ 4242: 'dsh' }))
    assert.match(reason ?? '', /already running/iu)
    assert.match(reason ?? '', /4242/u)
  })

  it('allows a state file whose owner has died', () => {
    // The ordinary aftermath of a crash: the record outlives the process. Refusing
    // here would wedge a host over a stale file nobody is maintaining.
    assert.equal(describeLiveSquatter(state(4242), table({})), undefined)
  })

  it('allows a pid the kernel recycled onto something else', () => {
    // Pids are reused. Killing or refusing because a number now belongs to `nginx`
    // is how a guard becomes a hazard on a shared host.
    assert.equal(describeLiveSquatter(state(4242), table({ 4242: 'nginx' })), undefined)
  })

  it('allows the process asking, which is the one that will write next', () => {
    // The restart path re-reads its own state file with its own pid in it.
    assert.equal(describeLiveSquatter(state(process.pid), table({ [process.pid]: 'node' })), undefined)
  })

  it('allows a record that says its owner stopped', () => {
    // `withStopped` marks a clean exit. That pid may still be alive as something
    // else, and the note is the evidence that this listener is gone.
    const stopped = state(4242, { port: null, url: null, stoppedAt: '2026-01-01T00:00:09.000Z' })
    assert.equal(describeLiveSquatter(stopped, table({ 4242: 'node' })), undefined)
  })

  it('allows an unnameable pid rather than guessing', () => {
    // `ps`/`/proc` is not guaranteed in a minimal container. Starting is the
    // reversible guess: two processes can be cleaned up, while a host that will not
    // boot needs a person and a shell.
    assert.equal(describeLiveSquatter(state(4242), () => ({ alive: true, command: '' })), undefined)
  })

  it('treats a node process as a witness, since dsh runs under node', () => {
    assert.match(describeLiveSquatter(state(4242), table({ 4242: 'node' })) ?? '', /already running/iu)
  })
})
