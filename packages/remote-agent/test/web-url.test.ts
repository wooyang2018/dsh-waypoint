/**
 * The browser token the Open remote Web UI button carries.
 *
 * The Token plugin publishes the launch-token URL through `webserver/entry-url`
 * as `{ label, url, open }` entries. Only an address on this listener's origin
 * with exactly one non-empty `token` parameter is a browser credential. The cases
 * below pin that carrier and each refusal, because "no URL" is a state this route
 * must be able to say out loud.
 *
 * @module test/web-url
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { RemoteAgentService } from '../src/service.ts'

const tempDirs: string[] = []

after(async () => {
  await Promise.all(tempDirs.map(async dir => await rm(dir, { recursive: true, force: true })))
})

const ORIGIN = 'http://127.0.0.1:37181'

/** One entry a DSH plugin would append on `webserver/entry-url`. */
interface Entry {
  readonly label: string
  readonly url: string
  readonly open: boolean
}

/**
 * The smallest context that can answer `webUrl`.
 *
 * `emit` dispatches the way Cordis does — with the emitting `webServer` as
 * `this` — but only the one event this route reads is modelled: a stub that
 * answered every emit would make the route look right even if it asked the wrong
 * question.
 *
 * @param options - the entries DSH publishes.
 */
function context(options: { entries?: readonly Entry[] }) {
  const warnings: string[] = []
  const webServer = { port: 37181, getOrigin: () => ORIGIN }
  const ctx = {
    webServer,
    workspaceRegistry: { list: () => [] },
    logger: {
      info() {},
      debug() {},
      error() {},
      warn(message: string) { warnings.push(message) },
    },
    emit(thisArg: unknown, name: string, baseUrl: string, entries: Entry[]) {
      assert.equal(thisArg, webServer, 'the event must be emitted with the webServer as its subject')
      assert.equal(name, 'webserver/entry-url')
      assert.equal(baseUrl, ORIGIN, 'the base is the listener origin, which is what the tunnel fronts')
      entries.push(...options.entries ?? [])
    },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') (dispose as () => void)() }
    },
    on() { return () => {} },
    off() {},
    get(key: string) {
      if (key === 'webServer') return webServer
      return undefined
    },
  }
  return { ctx, warnings }
}

async function agent(ctx: unknown): Promise<RemoteAgentService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-web-url-'))
  tempDirs.push(dir)
  return RemoteAgentService.create(ctx as never, { stateFile: join(dir, 'agent.json') })
}

const PORTAL: Entry = { label: 'dsh web', url: `${ORIGIN}/?token=abc123`, open: true }

describe('the Web UI path DSH publishes', () => {
  it('carries the launch token a host publishes', async () => {
    const { ctx } = context({ entries: [PORTAL] })
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/?token=abc123' })
  })

  it('skips entries that are not a browser credential', async () => {
    // Another plugin may contribute an entry for the same origin — a docs page, a
    // second UI. Handing one of those to the user as "the signed-in address" would
    // land them somewhere that is not the Web UI at all.
    const { ctx } = context({
      entries: [
        { label: 'docs', url: `${ORIGIN}/docs`, open: false },
        { label: 'dsh web', url: `${ORIGIN}/?token=abc123`, open: true },
      ],
    })
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/?token=abc123' })
  })
})

describe('when no credential can be found', () => {
  it('answers the bare root and says why', async () => {
    // A silent `/` would make the click appear to work: a page loads, and only
    // the remote's own sign-in form reveals that nothing carried.
    const { ctx, warnings } = context({})
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/' })
    assert.equal(warnings.length, 1, `expected one warning, got ${JSON.stringify(warnings)}`)
    assert.match(warnings[0]!, /no launch-token URL/u)
  })

  it('refuses an entry whose token is present but empty', async () => {
    // `?token=` passes a naive `includes('token=')` check and authenticates
    // nothing, so an empty value has to be rejected by value, not by presence.
    const { ctx } = context({ entries: [{ label: 'dsh web', url: `${ORIGIN}/?token=`, open: true }] })
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/' })
  })

  it('refuses an entry carrying the parameter twice', async () => {
    // DSH itself only accepts exactly one `token`; a doubled parameter is either a
    // bug upstream or an attempt to smuggle a second value past a reader.
    const { ctx } = context({
      entries: [{ label: 'dsh web', url: `${ORIGIN}/?token=one&token=two`, open: true }],
    })
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/' })
  })

  it('refuses a token minted for another origin', async () => {
    // The tunnel renders this path at its own loopback authority. A URL naming a
    // different host names an address the tunnel does not serve.
    const { ctx } = context({
      entries: [{ label: 'dsh web', url: 'https://app.example/?token=abc123', open: true }],
    })
    assert.deepEqual((await agent(ctx)).webUrl(), { path: '/' })
  })
})
