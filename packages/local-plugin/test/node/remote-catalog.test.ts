/**
 * Coverage of the local half of the remote catalog bridge.
 *
 * The adapter is installed over fakes because that is the seam it works at: it
 * replaces methods on the Host's live `commands` and `sessionSkillCatalog`
 * services, and what matters is exactly the decision it makes there — forward to
 * the host that owns the Session, or delegate to the stock implementation. A
 * test that drove a real browser would exercise the client, not this choice.
 *
 * @module test/remote-catalog
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteCatalog } from '../../src/remote/catalog.ts'
import { LocalError } from '../../src/errors.ts'
import { resolveConfig, type Config } from '../../src/config.ts'

/** One host's capabilities and canned catalog answers. */
interface FakeHost {
  capabilities: string[]
  commands: Array<{ name: string; description: string; input?: { hint: string; attachments?: boolean } }>
  skills: Array<{ name: string; description: string; whenToUse?: string; modelInvocable: boolean; path?: string }>
  commandRequests: unknown[]
  skillRequests: unknown[]
  executions: Array<{ line: string; attachments: unknown; signal: AbortSignal | undefined; timeoutMs: number | undefined }>
  executed?: { kind: 'settled'; commandId: string; result: { kind: string; text?: string; sourceEventSeq?: number } } | { kind: 'unknown' }
}

const LOCAL_DIRECTORY = [{ name: 'local-only', description: 'This host\'s own command' }]

/**
 * Compose the Host surface the adapter reads.
 *
 * `mirrorFor` stands in for the mirror registry and `supportsAgent`/`agentFor`
 * for the host registry; everything else is a recording stub. `original*`
 * counters are what prove a delegation actually reached the stock method.
 */
function harness(options: {
  readonly config?: Partial<Config>
  readonly capability?: boolean
  readonly mirror?: 'live' | 'draft' | 'none'
  readonly remoteSession?: string
  /** Make the remote catalog read throw, to exercise the delegation fallback. */
  readonly failCatalog?: boolean
  /**
   * Hold the remote catalog read open until this resolves.
   *
   * A coalescing case has to be able to observe two callers *waiting* on one flight,
   * and a fixture that answers on the next microtask cannot: the first caller has
   * already settled before the second arrives, so the case would prove nothing about
   * sharing.
   */
  readonly gate?: Promise<void>
  /** Make executeCommandOnHost report the still-running result. */
  readonly executeRunning?: boolean
} = {}) {
  const host: FakeHost = {
    capabilities: [],
    commands: [
      { name: 'compact', description: 'Compact this session context' },
      { name: 'goal', description: 'Set the goal', input: { hint: '<text>' } },
      { name: 'note', description: 'Attach files', input: { hint: '<text>', attachments: true } },
    ],
    skills: [{ name: 'dsh-doc', description: 'DSH reference', modelInvocable: true }],
    commandRequests: [],
    skillRequests: [],
    executions: [],
  }
  if (options.capability !== false) {
    host.capabilities.push('session.catalog', 'session.catalog-events', 'session.command', 'session.file-attachment')
  }

  const localListCalls: unknown[] = []
  const localExecuteCalls: string[] = []
  const localSkillCalls: string[] = []
  const emitted: string[] = []
  /** Every `warn` the adapter emitted, recorded as its argument list. */
  const warnCalls: unknown[][] = []

  const commands = {
    ctx: {},
    list(agent: unknown) {
      localListCalls.push(agent)
      return LOCAL_DIRECTORY
    },
    execute(_agent: unknown, line: string, _attachments: readonly unknown[], _signal: AbortSignal) {
      localExecuteCalls.push(line)
      return Promise.resolve({ commandId: 'local', result: { kind: 'success' as const } })
    },
  }
  const sessionSkillCatalog = {
    ctx: {},
    // The stock method takes the caller's cancellation as its second argument, which
    // is the whole subject of the coalescing case: the adapter has to give each
    // joiner its own and not the flight's.
    list(request: { sessionId: string }, _signal?: AbortSignal) {
      localSkillCalls.push(request.sessionId)
      return Promise.resolve({ skills: [] })
    },
  }

  /** Files staged locally, so a receipt can be resolved and read. */
  const staged = new Map<string, { data: string; name?: string }>()

  const ctx = {
    logger: {
      debug() {},
      warn(...args: unknown[]) { warnCalls.push(args) },
      info() {},
    },
    get(key: string) {
      if (key === 'commands') return commands
      if (key === 'sessionSkillCatalog') return sessionSkillCatalog
      if (key === 'attachments') {
        return {
          async *readFileStream(ref: { digest: string }) {
            const stored = staged.get(ref.digest)
            if (stored === undefined) throw new Error('missing object')
            yield Buffer.from(stored.data)
          },
        }
      }
      return undefined
    },
    emit(name: string) { emitted.push(name) },
  }

  const materialized: string[] = []
  let catalogListener: (() => void) | undefined
  const mirrors = {
    catalogAddressFor(sessionId: string) {
      if ((options.mirror ?? 'live') === 'live' && sessionId === 'local-mirror') {
        return { hostId: 'host-1', remoteSessionId: options.remoteSession ?? 'remote-1' }
      }
      if (options.mirror === 'draft' && sessionId === 'local-mirror') {
        return { hostId: 'host-1', agentPreset: 'standard', cwd: '/srv/project' }
      }
      return undefined
    },
    mirrorFor(sessionId: string) {
      if (sessionId !== 'local-mirror') return undefined
      if ((options.mirror ?? 'live') === 'live') {
        return { hostId: 'host-1', remoteSessionId: options.remoteSession ?? 'remote-1' }
      }
      // A draft's remote Session does not exist yet: the record names its host
      // but no remote id, and its log is still this machine's.
      if (options.mirror === 'draft') return { hostId: 'host-1', remoteSessionId: '' }
      return undefined
    },
    async remoteSessionForCommand(sessionId: string) {
      materialized.push(sessionId)
      return options.remoteSession ?? 'remote-1'
    },
    mapRemoteEventSeq() {
      return undefined
    },
    async executeCommandOnHost(
      localSessionId: string,
      line: string,
      signal?: AbortSignal,
      attachments?: readonly unknown[],
    ) {
      if (options.executeRunning === true) return { kind: 'running' as const }
      const remoteSessionId = await mirrors.remoteSessionForCommand(localSessionId)
      return await hosts.agentFor().executeCommand(
        {
          sessionId: remoteSessionId,
          line,
          ...attachments === undefined || attachments.length === 0 ? {} : { attachments },
        },
        signal,
        config.mirrorCommandTimeoutMs,
      )
    },
  }

  const hosts = {
    supportsAgent(_id: string, capability: string) { return host.capabilities.includes(capability) },
    agentFor() {
      return {
        async commandCatalog(request: unknown) {
          host.commandRequests.push(request)
          if (options.failCatalog === true) throw new Error('host unreachable')
          return { commands: host.commands }
        },
        async skillCatalog(request: unknown) {
          host.skillRequests.push(request)
          if (options.gate !== undefined) await options.gate
          if (options.failCatalog === true) throw new Error('host unreachable')
          return { skills: host.skills }
        },
        async executeCommand(
          request: { sessionId?: string; line: string; attachments?: unknown },
          _signal: AbortSignal | undefined,
          timeoutMs: number | undefined,
        ) {
          host.executions.push({
            line: request.line,
            attachments: request.attachments,
            signal: _signal,
            timeoutMs,
          })
          return host.executed ?? {
            kind: 'settled' as const,
            commandId: 'remote-1',
            result: { kind: 'success' as const, text: 'remote settled' },
          }
        },
        async *followCatalogEvents(signal: AbortSignal) {
          let changed = false
          let wake: (() => void) | undefined
          catalogListener = () => { changed = true; wake?.() }
          yield { type: 'ready' as const }
          for (;;) {
            if (signal.aborted) return
            if (changed) {
              changed = false
              yield { type: 'changed' as const }
              continue
            }
            await new Promise<void>(resolve => {
              wake = resolve
              if (signal.aborted) resolve()
              else signal.addEventListener('abort', () => resolve(), { once: true })
            })
            wake = undefined
          }
        },
      }
    },
  }

  const config = resolveConfig({
    mirrorRemoteCatalog: true,
    ...options.config,
  })
  const restoreCommands = installRemoteCatalog(ctx as never, mirrors as never, hosts as never, config, 'commands')
  const restoreSkills = installRemoteCatalog(ctx as never, mirrors as never, hosts as never, config, 'sessionSkillCatalog')
  const restore = (): void => { restoreCommands(); restoreSkills() }
  return {
    ctx, host, config, commands, sessionSkillCatalog, restore,
    restoreCommands, restoreSkills,
    localListCalls, localExecuteCalls, localSkillCalls, staged, materialized, emitted, warnCalls,
    emitCatalogChange: () => { catalogListener?.() },
    agent: { id: 'local-mirror' }, localAgent: { id: 'local-plain' },
  }
}

describe('remote command catalog', () => {
  it('forwards the menu read for a mirrored Session', async () => {
    const h = harness()
    try {
      const listed = await h.commands.list(h.agent) as { name: string }[]
      assert.deepEqual(listed.map(command => command.name), ['compact', 'goal', 'note'])
      assert.deepEqual(h.host.commandRequests, [{ sessionId: 'remote-1' }])
      assert.equal(h.localListCalls.length, 0, 'the stock method must not answer for a mirror')
    } finally {
      h.restore()
    }
  })

  it('coalesces concurrent menu reads into one tunnel round trip', async () => {
    // `ui-commands` re-reads on every keystroke, so a burst has to share one
    // answer; otherwise the first three characters of a draft cost three
    // round trips.
    const h = harness()
    try {
      const [first, second] = await Promise.all([h.commands.list(h.agent), h.commands.list(h.agent)])
      assert.equal(h.host.commandRequests.length, 1, 'one read serves the burst')
      assert.deepEqual(first, second)
    } finally {
      h.restore()
    }
  })

  it('answers a second menu read inside the cache window with the same array', async () => {
    // The cache holds `commandCatalog`'s whole result, so the TTL fast path has
    // to unwrap it like the cold path does. It used to hand the envelope back,
    // which made the menu an array on the first open and `{ commands }` five
    // seconds later — the caller reads `.name` off it either way.
    const h = harness()
    try {
      const first = await h.commands.list(h.agent) as { name: string }[]
      const second = await h.commands.list(h.agent) as { name: string }[]
      assert.ok(Array.isArray(first), 'the cold read answers an array')
      assert.ok(Array.isArray(second), 'the cache hit must answer the same shape')
      assert.deepEqual(second.map(command => command.name), first.map(command => command.name))
      assert.equal(h.host.commandRequests.length, 1, 'the second read is served from the cache')
    } finally {
      h.restore()
    }
  })

  it('delegates for an ordinary local Session', async () => {
    const h = harness()
    try {
      const listed = await h.commands.list(h.localAgent)
      assert.deepEqual(listed, LOCAL_DIRECTORY)
      assert.equal(h.host.commandRequests.length, 0)
    } finally {
      h.restore()
    }
  })

  it('addresses a draft by preset and directory, without materializing a Session', async () => {
    const h = harness({ mirror: 'draft' })
    try {
      await h.commands.list(h.agent)
      assert.deepEqual(h.host.commandRequests, [{ agentPreset: 'standard', cwd: '/srv/project' }])
      assert.deepEqual(h.materialized, [], 'opening a menu must not create a remote Session')
    } finally {
      h.restore()
    }
  })

  it('refuses when the agent is older than the capability', async () => {
    const h = harness({ capability: false })
    try {
      await assert.rejects(
        async () => await h.commands.list(h.agent),
        (error: unknown) => error instanceof LocalError
          && error.ui?.key === 'error.agentOutdated',
      )
      assert.equal(h.host.commandRequests.length, 0)
      assert.deepEqual(h.localListCalls, [], 'a catalog this machine owns is not a substitute')
      assert.deepEqual(h.warnCalls, [], 'a missing capability is a refusal, not a logged fallback')
    } finally {
      h.restore()
    }
  })

  it('delegates when the plugin toggle is off', async () => {
    const h = harness({ config: { mirrorRemoteCatalog: false } })
    try {
      assert.deepEqual(await h.commands.list(h.agent), LOCAL_DIRECTORY)
      assert.equal(h.host.commandRequests.length, 0)
    } finally {
      h.restore()
    }
  })

  it('refuses instead of falling back to the local answer when the remote read fails', async () => {
    const h = harness({ failCatalog: true })
    try {
      await assert.rejects(() => Promise.resolve(h.commands.list(h.agent)), /host unreachable/u)
      assert.deepEqual(h.localListCalls, [], 'the local registry is not a substitute')
    } finally {
      h.restore()
    }
  })
})

describe('remote command execution', () => {
  it('forwards the line and reports the settled outcome', async () => {
    const h = harness()
    try {
      const settled = await h.commands.execute(h.agent, '/goal do X', [], new AbortController().signal) as
        | { commandId: string; result: { kind: string; text?: string } }
        | undefined
      assert.equal(settled?.commandId, 'remote-1')
      assert.equal(settled?.result.kind, 'success')
      assert.equal(h.localExecuteCalls.length, 0)
      assert.equal(h.host.executions[0]?.line, '/goal do X')
      assert.equal(h.host.executions[0]?.timeoutMs, h.config.mirrorCommandTimeoutMs)
    } finally {
      h.restore()
    }
  })

  it('turns a still-running command into a success-shaped result rather than undefined', async () => {
    const h = harness({ executeRunning: true })
    try {
      const result = await h.commands.execute(h.agent, '/compact', [], new AbortController().signal) as
        | { commandId: string; result: { kind: string } }
        | undefined
      assert.equal(result?.commandId, 'running-compact')
      assert.equal(result?.result.kind, 'success')
      assert.equal(h.localExecuteCalls.length, 0)
    } finally {
      h.restore()
    }
  })

  it('refuses /export on a materialized mirror but forwards /feedback', async () => {
    // `/export` acts on the Session log, and this machine's copy is a
    // projection: it would 404 on the missing persisted log. `/feedback` writes
    // through the host's command route, where the Session log actually lives.
    const h = harness()
    try {
      const exported = await h.commands.execute(h.agent, '/export', [], new AbortController().signal) as
        | { commandId: string; result: { kind: string; text?: string } }
        | undefined
      assert.equal(exported?.result.kind, 'error')
      assert.match(exported?.result.text ?? '', /remote DSH web UI/)
      await h.commands.execute(h.agent, '/feedback nice', [], new AbortController().signal)
      assert.deepEqual(h.localExecuteCalls, [], '/export must not run locally for a mirror')
      assert.equal(h.host.executions.length, 1, 'feedback is forwarded to the host that owns the log')
      assert.equal(h.host.executions[0]?.line, '/feedback nice')
    } finally {
      h.restore()
    }
  })

  it('refuses the Session-log commands before the toggle and capability gates', async () => {
    // The wrong log is a local fact, not a negotiation: an old agent or a
    // disabled catalog must not turn either command back into a local run.
    for (const options of [{ capability: false }, { config: { mirrorRemoteCatalog: false } }] as const) {
      const h = harness(options)
      try {
        const settled = await h.commands.execute(h.agent, '/export', [], new AbortController().signal) as
          | { commandId: string; result: { kind: string; text?: string } }
          | undefined
        assert.equal(settled?.result.kind, 'error')
        assert.match(settled?.result.text ?? '', /remote DSH web UI/)
        assert.deepEqual(h.localExecuteCalls, [])
      } finally {
        h.restore()
      }
    }
  })

  it('keeps a draft\'s own /export local, because its log is this machine\'s', async () => {
    // A draft has no remote Session yet: its log is the one the user is growing,
    // so exporting it here is correct. The refusal is for a *materialized* mirror.
    const h = harness({ mirror: 'draft' })
    try {
      await h.commands.execute(h.agent, '/export', [], new AbortController().signal)
      assert.deepEqual(h.localExecuteCalls, ['/export'])
      assert.deepEqual(h.materialized, [], 'a local command must not materialize the remote Session')
    } finally {
      h.restore()
    }
  })

  it('passes an admission miss through as undefined', async () => {
    const h = harness()
    h.host.executed = { kind: 'unknown' }
    try {
      assert.equal(await h.commands.execute(h.agent, '/nope', [], new AbortController().signal), undefined)
    } finally {
      h.restore()
    }
  })

  it('materializes a draft before executing', async () => {
    const h = harness({ mirror: 'draft' })
    try {
      await h.commands.execute(h.agent, '/goal do X', [], new AbortController().signal)
      assert.deepEqual(h.materialized, ['local-mirror'])
      assert.equal(h.host.executions.length, 1)
    } finally {
      h.restore()
    }
  })

  it('does not materialize a draft when the attachment is refused', async () => {
    // The attachment is refused locally, so the draft must stay a draft: a
    // remote Session created on the way to that refusal cannot be deleted again.
    const h = harness({ mirror: 'draft' })
    const original = h.ctx.get
    ;(h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => {
      if (key === 'fileUploads') return { resolve: () => undefined }
      return original(key)
    }
    try {
      await assert.rejects(
        () => Promise.resolve(h.commands.execute(h.agent, '/note hi', [
          { type: 'file', receiptId: 'gone' },
        ], new AbortController().signal)),
        /re-attach/u,
      )
      assert.deepEqual(h.materialized, [], 'a refused submission must not create a remote Session')
      assert.equal(h.host.executions.length, 0)
    } finally {
      h.restore()
    }
  })

  it('refuses execution when the agent cannot serve commands', async () => {
    const h = harness({ capability: false })
    try {
      await assert.rejects(
        h.commands.execute(h.agent, '/goal do X', [], new AbortController().signal),
        (error: unknown) => error instanceof LocalError
          && error.ui?.key === 'error.agentOutdated',
      )
      assert.deepEqual(h.localExecuteCalls, [], 'the command did not run anywhere')
      assert.equal(h.host.executions.length, 0)
      assert.deepEqual(h.warnCalls, [], 'a missing capability is a refusal, not a logged fallback')
    } finally {
      h.restore()
    }
  })

  it('forwards an image verbatim without staging it locally', async () => {
    const h = harness()
    try {
      await h.commands.execute(h.agent, '/note hi', [
        { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'shot.png' },
      ], new AbortController().signal)
      assert.deepEqual(h.host.executions[0]?.attachments, [
        { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'shot.png' },
      ])
    } finally {
      h.restore()
    }
  })

  it('takes the display name from the staged reference, because the submission has none', async () => {
    const h = harness()
    h.staged.set('receipt-1', { data: 'file bytes', name: 'doc.txt' })
    const original = h.ctx.get
    ;(h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => {
      if (key === 'fileUploads') {
        return {
          resolve: (_agent: unknown, receiptId: string) => h.staged.has(receiptId)
            // The browser's part is `{ type: 'file', receiptId }` and carries no
            // name; the reference the receipt names is the only place it exists.
            ? { type: 'file', attachment: { digest: receiptId, name: h.staged.get(receiptId)?.name } }
            : undefined,
        }
      }
      return original(key)
    }
    try {
      await h.commands.execute(h.agent, '/note hi', [
        { type: 'file', receiptId: 'receipt-1' },
      ], new AbortController().signal)
      assert.deepEqual(h.host.executions[0]?.attachments, [
        { type: 'file', data: Buffer.from('file bytes').toString('base64'), name: 'doc.txt' },
      ])
    } finally {
      h.restore()
    }
  })

  it('refuses an attachment the command does not accept, before reading any bytes', async () => {
    const h = harness()
    // Warm the catalog so the local side knows `compact` takes no attachments.
    await h.commands.list(h.agent)
    try {
      const refused = await h.commands.execute(h.agent, '/compact', [
        { type: 'file', receiptId: 'never-read' },
      ], new AbortController().signal) as { result: { kind: string; text?: string } } | undefined
      assert.equal(refused?.result.kind, 'error')
      assert.match(refused?.result.text ?? '', /does not accept attachments/u)
      assert.equal(h.host.executions.length, 0, 'nothing crosses the tunnel')
      assert.deepEqual(h.materialized, [], 'the draft is not materialized for a refused submission')
    } finally {
      h.restore()
    }
  })

  it('forwards an attachment the command does accept', async () => {
    const h = harness()
    h.staged.set('receipt-2', { data: 'bytes' })
    await h.commands.list(h.agent)
    const original = h.ctx.get
    ;(h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => {
      if (key === 'fileUploads') {
        return { resolve: (_agent: unknown, id: string) => h.staged.has(id) ? { type: 'file', attachment: { digest: id } } : undefined }
      }
      return original(key)
    }
    try {
      await h.commands.execute(h.agent, '/note hi', [
        { type: 'file', receiptId: 'receipt-2' },
      ], new AbortController().signal)
      assert.equal(h.host.executions.length, 1, 'the declaring command receives it')
    } finally {
      h.restore()
    }
  })

  it('refuses a file when no staged receipt matches, keeping the draft', async () => {
    const h = harness()
    const original = h.ctx.get
    ;(h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => {
      if (key === 'fileUploads') return { resolve: () => undefined }
      return original(key)
    }
    try {
      await assert.rejects(
        () => Promise.resolve(h.commands.execute(h.agent, '/note hi', [
          { type: 'file', receiptId: 'nope' },
        ], new AbortController().signal)),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the refusal is a LocalError')
          // A stale receipt is not an old agent: re-attaching is what fixes it,
          // and the key has to say so rather than send the user to Reinstall.
          assert.equal(error.ui?.key, 'error.mirrorAttachmentNotStaged')
          assert.match(error.message, /re-attach/u)
          return true
        },
      )
      assert.equal(h.host.executions.length, 0)
    } finally {
      h.restore()
    }
  })

  it('refuses a file when the remote agent cannot accept one', async () => {
    const h = harness()
    h.host.capabilities = ['session.catalog', 'session.catalog-events', 'session.command']
    const original = h.ctx.get
    ;(h.ctx as unknown as { get(key: string): unknown }).get = (key: string) => {
      if (key === 'fileUploads') {
        return { resolve: () => ({ type: 'file', attachment: { digest: 'r' } }) }
      }
      return original(key)
    }
    try {
      await assert.rejects(
        () => Promise.resolve(h.commands.execute(h.agent, '/note hi', [
          { type: 'file', receiptId: 'r' },
        ], new AbortController().signal)),
        (error: any) => error.code === 'mirror/unsupported' && error.ui?.key === 'error.agentOutdated',
      )
      assert.equal(h.host.executions.length, 0)
    } finally {
      h.restore()
    }
  })
})

describe('remote skill catalog', () => {
  it('forwards the read for a mirrored Session and returns the remote entries', async () => {
    const h = harness()
    try {
      const listed = await h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }) as { skills: Array<{ name: string }> }
      assert.deepEqual(listed.skills.map(skill => skill.name), ['dsh-doc'])
      assert.deepEqual(h.host.skillRequests, [{ sessionId: 'remote-1' }])
      assert.equal(h.localSkillCalls.length, 0)
    } finally {
      h.restore()
    }
  })

  it('coalesces concurrent skill reads into one tunnel round trip', async () => {
    const h = harness()
    try {
      const [first, second] = await Promise.all([
        h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }),
        h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }),
      ])
      assert.equal(h.host.skillRequests.length, 1, 'one read serves the burst')
      assert.deepEqual(first, second)
    } finally {
      h.restore()
    }
  })

  it('cancels one joiner without cancelling the shared fetch for the others', async () => {
    // The first caller's `signal` owns only its wait. The shared read still runs to
    // completion and serves the live joiner, without ever substituting a local menu.
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const h = harness({ gate })
    try {
      const controller = new AbortController()
      const first = h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }, controller.signal)
      const second = h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }, new AbortController().signal)

      // Let the single request be issued and both callers attach to it.
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(h.host.skillRequests.length, 1, 'both callers share one flight')

      // Only the first caller is cancelled. The gate is released afterwards so the
      // case can observe both outcomes without depending on which one settles first:
      // a shared fetch owned by the first caller would hand *it* the remote answer,
      // while the fix hands it the fallback and leaves the answer for the joiner.
      controller.abort()
      release?.()
      await assert.rejects(() => first, /aborted|Abort/u)
      const settled = await second as { skills: Array<{ name: string }> }
      assert.deepEqual(h.localSkillCalls, [], 'the cancelled caller does not take a local answer')
      assert.deepEqual(
        settled.skills.map(skill => skill.name),
        ['dsh-doc'],
        'the other joiner still gets the remote answer',
      )
      assert.equal(h.host.skillRequests.length, 1, 'and the shared flight was not restarted for it')
    } finally {
      h.restore()
    }
  })

  it('delegates for an ordinary local Session', async () => {
    const h = harness()
    try {
      await h.sessionSkillCatalog.list({ sessionId: 'local-plain' })
      assert.deepEqual(h.localSkillCalls, ['local-plain'])
      assert.equal(h.host.skillRequests.length, 0)
    } finally {
      h.restore()
    }
  })

  it('refuses when the agent cannot serve the skill catalog', async () => {
    // `addressOf` is shared with the command service, so this path had no case of
    // its own: dropping the capability check there left the skills menu quietly
    // answering from the local registry, which looks like an ordinary menu and
    // contradicts the remote one the Session actually has.
    const h = harness({ capability: false })
    try {
      await assert.rejects(
        async () => await h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }),
        (error: unknown) => error instanceof LocalError
          && error.ui?.key === 'error.agentOutdated',
      )
      assert.equal(h.host.skillRequests.length, 0)
      assert.deepEqual(h.localSkillCalls, [], 'a registry this machine owns is not a substitute')
      assert.deepEqual(h.warnCalls, [], 'a missing capability is a refusal, not a logged fallback')
    } finally {
      h.restore()
    }
  })
})

describe('menu freshness', () => {
  it('does not announce a change for the first read, which is the baseline', async () => {
    const h = harness()
    try {
      await h.commands.list(h.agent)
      assert.deepEqual(h.emitted, [], 'a baseline read is not a change')
    } finally {
      h.restore()
    }
  })

  it('announces a change once the remote catalog differs and the cache lapses', async (t) => {
    // The answer is cached for five seconds and a change can only be observed
    // after that lapses, which is the same bound a user sees. Sleeping through it
    // made this the slowest case in the suite and pinned the wait to a number the
    // test cannot import: the constant is not exported, and nothing outside the
    // adapter may depend on it. The clock the cache compares against is mocked
    // instead, so the lapse happens at a named instant and the case costs nothing.
    t.mock.timers.enable({ apis: ['Date'], now: 0 })
    const h = harness()
    try {
      await h.commands.list(h.agent)
      h.host.commands = [...h.host.commands, { name: 'plan', description: 'Enter plan mode' }]
      t.mock.timers.tick(5_001)
      const listed = await h.commands.list(h.agent) as { name: string }[]
      assert.ok(listed.some(command => command.name === 'plan'), 'the new command must be offered')
      assert.deepEqual(h.emitted, ['commands/change'], 'the client cache is invalidated exactly once')
    } finally {
      h.restore()
    }
  })

  it('treats definitionId, hint and attachment policy as menu-visible changes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 })
    const h = harness()
    try {
      await h.commands.list(h.agent)
      h.host.commands = [
        {
          name: 'note',
          description: 'Attach files',
          definitionId: '@test/custom-note',
          input: { hint: 'new hint', attachments: true },
        } as never,
      ]
      t.mock.timers.tick(5_001)
      await h.commands.list(h.agent)
      assert.deepEqual(h.emitted, ['commands/change'])
    } finally {
      h.restore()
    }
  })

  it('invalidates an unexpired cache when the remote host reports a catalog change', async () => {
      const h = harness()
      try {
        await h.commands.list(h.agent)
        h.host.commands = [...h.host.commands, { name: 'plan', description: 'Enter plan mode' }]
        h.emitCatalogChange()
        await new Promise(resolve => setImmediate(resolve))
        const listed = await h.commands.list(h.agent) as { name: string }[]
        assert.ok(listed.some(command => command.name === 'plan'))
        assert.ok(h.emitted.includes('commands/change'))
      } finally {
        h.restore()
      }
    })

  it('announces plugin-manager/changed with a legal PluginChange reason, never the retired remote string', async () => {
    // rc5 PluginChange.reason is 'plugin' | 'bundle' | 'install' | 'remove'.
    // The skills catalog is invalidated through that event; a payload with an
    // invented reason would be rejected by any strict subscriber.
    const payloads: Array<{ name: string; payload: unknown }> = []
    const emitted: string[] = []
    const skills = { list: async () => ({ skills: [] }) }
    const ctx = {
      logger: { debug() {}, warn() {}, info() {} },
      get(key: string) {
        if (key === 'sessionSkillCatalog') return skills
        return undefined
      },
      emit(name: string, payload?: unknown) {
        emitted.push(name)
        payloads.push({ name, payload })
      },
    }
    const restore = installRemoteCatalog(
      ctx as never,
      { catalogAddressFor: () => undefined } as never,
      {} as never,
      resolveConfig({ mirrorRemoteCatalog: true }),
      'sessionSkillCatalog',
      (invalidate) => {
        // Directly exercise the invalidation hook, which is what a host catalog
        // change or a preset replay calls.
        invalidate(undefined, 'host-1')
        return () => {}
      },
    )
    try {
      const pluginChanges = payloads.filter(entry => entry.name === 'plugin-manager/changed')
      assert.equal(pluginChanges.length, 1, 'one invalidation announces the plugin change once')
      const reason = (pluginChanges[0]?.payload as { reason?: unknown } | undefined)?.reason
      assert.ok(
        reason === 'plugin' || reason === 'bundle' || reason === 'install' || reason === 'remove',
        `reason must be a legal PluginChange reason, got ${String(reason)}`,
      )
      assert.notEqual(reason, 'remote', 'the old non-contract string must not be emitted')
    } finally {
      restore()
    }
  })

  it('refuses a command whose multiple attachments exceed the shared prompt body cap before sending or materializing', async () => {
    const MIB = 1024 * 1024
    const h = harness()
    // Each image arrives already base64-encoded from the browser. 7 MiB of raw
    // bytes encode to ~9.33 MiB of `data`; two images sum to ~18.7 MiB, past the
    // 12 MiB body cap even though neither image has a per-image limit.
    const encodedImage = Buffer.alloc(7 * MIB, 1).toString('base64')
    try {
      await assert.rejects(
        () => Promise.resolve(h.commands.execute(h.agent, '/note hi', [
          { type: 'image', data: encodedImage, mediaType: 'image/png', name: 'left.png' },
          { type: 'image', data: encodedImage, mediaType: 'image/png', name: 'right.png' },
        ], new AbortController().signal)),
        (error: unknown) => {
          assert.ok(error instanceof LocalError, 'the refusal is a LocalError')
          assert.equal(error.code, 'request/invalid')
          assert.equal(error.retryable, false)
          assert.equal(error.ui?.key, 'error.mirrorPromptTooLarge')
          assert.deepEqual(error.ui?.params, { limit: 12, names: 'left.png, right.png' })
          return true
        },
      )
      assert.equal(h.host.executions.length, 0, 'nothing reaches the host')
      assert.deepEqual(h.materialized, [], 'a refused command must not materialize a draft')
    } finally {
      h.restore()
    }
  })
})

describe('restoration', () => {
  it('puts both stock methods back', async () => {
    const h = harness()
    h.restore()
    assert.deepEqual(await h.commands.list(h.agent), LOCAL_DIRECTORY)
    assert.deepEqual(h.localListCalls, [h.agent])
    assert.equal(h.host.commandRequests.length, 0)
  })

  it('patches only the service it was asked for', async () => {
    const h = harness()
    h.restoreSkills()
    try {
      // The skill adapter is gone; the command adapter installed alongside it
      // must be untouched, because each service is patched on its own.
      assert.deepEqual(await h.sessionSkillCatalog.list({ sessionId: 'local-mirror' }), { skills: [] })
      assert.deepEqual(h.localSkillCalls, ['local-mirror'])
      const listed = await h.commands.list(h.agent) as { name: string }[]
      assert.deepEqual(listed.map(command => command.name), ['compact', 'goal', 'note'])
    } finally {
      h.restore()
    }
  })
})
