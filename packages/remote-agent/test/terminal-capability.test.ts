/**
 * Whether a host serves a terminal is decided by a prebuilt binary, and the
 * capability has to say so *before* the client draws a button.
 *
 * `@lydell/node-pty` ships prebuilds for darwin/linux/win32 on x64/arm64 only, so
 * a musl or armv7 host has none. The route still exists there and `spawnPty`
 * refuses with a named `terminal/error` — which is the right answer to a *click*.
 * It is the wrong answer to the client's question "should I offer one", because a
 * capability is read before anything is drawn: advertising `terminal` on such a
 * host turns a disabled control into a mysterious one.
 *
 * The probe is a module-level seam because the fact it reports is about *this
 * machine's* binary, and a test cannot install one that is missing.
 *
 * @module test/terminal-capability
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { ptyProbe } from '../src/pty.ts'
import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []
const realProbe = ptyProbe.current

after(async () => {
  ptyProbe.current = realProbe
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

/**
 * The smallest context `RemoteAgentService.create` accepts.
 *
 * `effect` is not optional plumbing: the constructor registers its bridges
 * through it, and a stub that omits it throws before `hostInfo` can be asked
 * anything. `on`/`off` are the same story — the approval and question bindings
 * subscribe at construction even when nothing is composed to answer.
 */
function context() {
  // `webUrl()` is computed from the composed server at construction, so the
  // service cannot be built without one; the port is never dialled here.
  const webServer = { port: 0, getOrigin: () => 'http://127.0.0.1:0' }
  return {
    webServer,
    // `snapshotSession` walks the registry on every read; the constructor binds
    // its listener before that, so an empty list is the honest stub for a host
    // whose only subject here is its capability list.
    workspaceRegistry: { list: () => [] },
    get: (key: string) =>
      key === 'webServer' ? webServer
        : key === 'workspaceRegistry' ? { list: () => [] }
          : undefined,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
  }
}

async function agent(): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-pty-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(context() as never, { stateFile: join(dir, 'agent.json') })
}

describe('the terminal capability follows the PTY probe', () => {
  it('is advertised when this machine can allocate a PTY', async () => {
    ptyProbe.current = () => ({ available: true })
    try {
      const service = await agent()
      assert.ok(
        service.hostInfo('h').capabilities.includes('terminal'),
        'a host that can serve a terminal must say so',
      )
    } finally {
      ptyProbe.current = realProbe
    }
  })

  it('is withheld when the binding cannot load, so no control is drawn', async () => {
    // The failure this pins: advertising the capability anyway is what made a
    // missing prebuild surface as a terminal that opened and then died, instead
    // of as a host that explains it has none.
    ptyProbe.current = () => ({ available: false, reason: 'no prebuild for this platform' })
    try {
      const service = await agent()
      assert.equal(
        service.hostInfo('h').capabilities.includes('terminal'),
        false,
        'a host with no PTY must not promise one',
      )
    } finally {
      ptyProbe.current = realProbe
    }
  })

  it('keeps every other capability regardless, because only the terminal needs a PTY', async () => {
    // The blast radius of the decision: withholding `terminal` must not look like
    // "this host is broken". Sessions, files and the tunnel are independent of it,
    // and a host that lost those would be a different failure entirely.
    ptyProbe.current = () => ({ available: false })
    try {
      const service = await agent()
      const capabilities = service.hostInfo('h').capabilities
      for (const required of ['health', 'session.snapshot', 'file.read', 'file.list'] as const) {
        assert.ok(capabilities.includes(required), `${required} must survive a missing PTY`)
      }
    } finally {
      ptyProbe.current = realProbe
    }
  })
})
