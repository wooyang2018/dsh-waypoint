import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteToolGuards, registerRemoteTools } from '../../src/tools.ts'

/**
 * Every tool whose approval requirement this file is responsible for.
 *
 * The list is deliberately a literal, not derived from `HOST_WRITE_TOOLS`. The
 * guard set is private to `tools.ts`, so the only way to prove a given tool is
 * still behind an approval is to name it here and drive it through the real
 * listener; a test that iterated the production set would keep passing after an
 * entry was deleted from it, which is the exact regression this file exists to
 * catch. Deleting an entry from `HOST_WRITE_TOOLS` therefore fails the case for
 * that tool, by name.
 *
 * `remote_host_auto_provision` is the entry most likely to be dropped by someone
 * reading the list quickly: it writes nothing itself, so it looks like a listing,
 * but approving it is approving every later connect on that host.
 */
const PROTECTED = [
  'remote_host_add',
  'remote_host_connect',
  'remote_host_provision',
  'remote_host_restart',
  'remote_host_auto_provision',
] as const

/**
 * The tools that must NOT ask, each with why it is safe without an approval.
 *
 * This half is not a formality. A guard that asks about everything is as wrong as
 * one that asks about nothing — it trains the operator to click through the one
 * dialog that matters, and the read-only listings are what an ordinary task runs
 * first. The reasons are recorded because "it only reads" is a claim that stops
 * being true when a tool grows a side effect.
 */
const UNPROTECTED = [
  ['remote_hosts_list', 'reads the host registry'],
  ['remote_workspaces_list', 'reads remote workspaces'],
  ['remote_workspace_add', 'registers a path on the host that is already connected'],
  ['remote_sessions_list', 'reads remote sessions'],
  ['remote_session_snapshot', 'reads a remote session log'],
  ['remote_session_create', 'creates a session through an already-approved host'],
  ['remote_session_prompt', 'sends a prompt through an already-approved host'],
  ['remote_session_cancel', 'cancels a turn through an already-approved host'],
] as const

/** Collect the names `registerRemoteTools` registers, in declaration order. */
function registeredToolNames(): string[] {
  const names: string[] = []
  const ctx = {
    tools: { register: (tool: { name: string }) => { names.push(tool.name) } },
    effect: (callback: () => unknown) => callback(),
    on: () => () => undefined,
  }
  const service = {
    agentToolsEnabled: () => true,
    state: () => ({ protocolVersion: 1, hosts: [] }),
  }
  registerRemoteTools(ctx as never, service as never)
  return names
}

/** Capture the `tools/pre-execute` listener the guard installs. */
function captureListener(): (
  exec: { name: string },
  next: () => Promise<unknown>,
) => Promise<unknown> {
  let listener: Parameters<typeof installRemoteToolGuards> extends never ? never : unknown
  const ctx = {
    effect: (callback: () => unknown) => callback(),
    on: (_event: string, callback: unknown) => {
      listener = callback
      return () => undefined
    },
  }
  installRemoteToolGuards(ctx as never)
  assert.ok(listener !== undefined, 'the guard must register a pre-execute listener')
  return listener as (
    exec: { name: string },
    next: () => Promise<unknown>,
  ) => Promise<unknown>
}

describe('remote host tool guards', () => {
  it('asks before every host-writing tool', async () => {
    const listener = captureListener()
    for (const name of PROTECTED) {
      // `next()` is the stock answer, and it is what a guard that forgot this tool
      // would return. Returning it from the fallback makes a missing `ask` visible
      // as the wrong object rather than as a silently allowed call.
      const outcome = await listener({ name }, async () => ({ kind: 'allow' }))
      assert.equal(
        (outcome as { kind?: string }).kind,
        'ask',
        `${name} must require an approval before it runs`,
      )
      assert.match(
        String((outcome as { reason?: string }).reason),
        new RegExp(name, 'u'),
        `${name}: the approval must name the tool the operator is approving`,
      )
    }
  })

  it('names a consequence rather than only the tool in its display reason', async () => {
    // The dialog is the operator's only view of what they are agreeing to. A
    // displayReason repeating the tool name would be a dialog with no content.
    const listener = captureListener()
    const outcome = await listener({ name: 'remote_host_add' }, async () => ({ kind: 'allow' }))
    const display = (outcome as { displayReason?: { en?: string, zh?: string } }).displayReason
    assert.ok(display?.en !== undefined && display.en.length > 20, 'an English consequence is shown')
    assert.ok(display.zh !== undefined && display.zh.length > 10, 'a Chinese consequence is shown')
    assert.match(String(display.en), /SSH|credential/u)
  })

  it('delegates every tool that needs no approval', async () => {
    const listener = captureListener()
    for (const [name, why] of UNPROTECTED) {
      const outcome = await listener({ name }, async () => ({ kind: 'allow' }))
      assert.deepEqual(
        outcome,
        { kind: 'allow' },
        `${name} (${why}) must not ask: a dialog on a read trains the operator to click through`,
      )
    }
  })

  it('has a classification for every tool the plugin registers', () => {
    // The gap this closes is silent and one-directional: a newly registered tool
    // that writes to a host but was never added to `HOST_WRITE_TOOLS` asks nothing,
    // and no test that only enumerates the guard set can notice. Comparing the two
    // lists against the real registration is what makes the omission fail.
    const registered = registeredToolNames()
    const classified = new Set<string>([...PROTECTED, ...UNPROTECTED.map(([name]) => name)])
    const unclassified = registered.filter(name => !classified.has(name))
    assert.deepEqual(
      unclassified,
      [],
      `these tools are registered but neither protected nor exempted; decide which: ${unclassified.join(', ')}`,
    )
    const stale = [...classified].filter(name => !registered.includes(name))
    assert.deepEqual(stale, [], `these are classified but no longer registered: ${stale.join(', ')}`)
  })
})
