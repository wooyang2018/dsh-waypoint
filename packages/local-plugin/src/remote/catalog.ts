/**
 * Remote-backed command and skill catalogs for mirrored Sessions.
 *
 * A mirrored Session's `/` menu is answered by the *local* Host: the browser
 * calls `ctx.remote.commands.list`, which the Typert Gateway resolves against
 * the local `commands` service, and `ctx.remote.skills.list`, which resolves
 * against `sessionSkillCatalog`. Both answer from scoped registry layers, and a
 * mirror façade Agent carries no preset binding (`RemoteMirrorAgent` is created
 * with `createScope(ctx, this)` and never joins a generation), so the layers
 * hold only host-plane registrations. On the Web surface those are almost
 * nothing: `command-goal`, `command-compact`, `plan-mode`, and
 * `skill-filesystem` are all disabled on the host plane and mounted inside an
 * Agent preset instead.
 *
 * These adapters forward both reads and execution to the host that actually
 * runs the Session. Nothing is registered locally and no command is translated
 * one by one — the remote answers with its own composition, which is the only
 * place that information exists.
 *
 * WHY AN INSTANCE PATCH IS ENOUGH (and a client-side proxy is not): the Gateway
 * resolves a Remote method per call — `Reflect.get(callReceiver, implementation)`
 * in `prepareInvocation` — and the receiver is the service instance. Every
 * method installed here is an own property of that instance, so the replacement
 * shadows the prototype implementation for the browser's generated Remote and
 * for any in-process caller alike. `remote/files.ts` documents the same
 * mechanism. A browser-side proxy cannot observe that resolution.
 *
 * @module dsh-waypoint/remote/catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  AgentCapability,
  RemoteCommandAttachment,
  RemoteCommandCatalogResult,
  RemoteSkillCatalogResult,
} from '@dsh-waypoint/protocol'
import { isRemoteCommandAttachmentList } from '@dsh-waypoint/protocol'
import type { ResolvedConfig } from '../config.ts'
import { LocalError } from '../errors.ts'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../limits.ts'
import type { RemoteHostsService } from '../service.ts'
import { singleFlight } from '../mirror/inflight.ts'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { replaceMethods } from './install.ts'

/**
 * Commands that must not run for a materialized mirror: they act on the Session
 * log itself, which lives on the machine that owns the conversation.
 *
 * `/export` downloads *this* Session's log: its browser half listens on
 * `command/executed` and fetches by the local session id, while the local Host's
 * ZIP route reads a *persisted* log. A seeded mirror has none, so the download
 * fails with `session not found` — and where one exists it ships this machine's
 * projection rather than the remote's authoritative log. `/feedback` appends a
 * `feedback/record` event to the local projection only: the remote never sees it
 * and a rebuild (workspace re-add, prune, another machine) discards it.
 *
 * Both are refused with a message naming the remote DSH web UI, the one place
 * where the action can actually be performed. A draft mirror has no remote
 * Session yet and its log belongs to this machine, so it keeps the local
 * behaviour.
 */
const MIRROR_REFUSED_COMMANDS: ReadonlySet<string> = new Set(['export', 'feedback'])

/** Why one refused command cannot run here, phrased as the next action. */
const MIRROR_REFUSED_TEXT: Readonly<Record<'export' | 'feedback', string>> = {
  export: 'the Session log download reads the log from the machine that owns this Session, '
    + 'and a mirrored Session does not keep one here; open this Session in the remote DSH web UI to export it',
  feedback: 'session feedback is written into the Session log on the machine that owns this '
    + 'Session, which a mirrored Session does not have here; submit it in the remote DSH web UI',
}

/** How long one resolved catalog answer is reused, in milliseconds. */
const CATALOG_TTL_MS = 5_000

/**
 * The slice of the Host's `commands` service this adapter replaces.
 *
 * Declared structurally, like every other adapter in this directory: this is an
 * instance patch, so the plugin compiles without the owning package's nominal
 * types and the check in `patch-contract.ts` is what keeps the names honest.
 */
interface CommandsLike {
  list(agent: unknown): readonly unknown[]
  execute(
    agent: unknown,
    line: string,
    attachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<{ readonly commandId: unknown; readonly result: unknown } | undefined>
}

/** The slice of the Host's skill catalog service this adapter replaces. */
interface SkillCatalogLike {
  list(request: { readonly sessionId: string }, signal: AbortSignal): Promise<{ readonly skills: readonly unknown[] }>
}

/** One cached catalog answer, with the instant it stops being reused. */
interface CacheEntry<T> {
  readonly value: T
  readonly expires: number
}

/**
 * Read one catalog entry through its TTL cache and in-flight table.
 *
 * The commands and skills readers were two copies of the same four steps: answer
 * from a settled entry younger than the TTL, otherwise let one flight fetch for every
 * joiner, re-check inside the flight (a joiner can arrive after some other flight
 * settled), and store the result with a fresh TTL.
 *
 * `onFetched` runs after the store, because the command path announces a change from
 * it and a listener that reads the cache must not see the previous entry.
 *
 * Cancellation is the *caller's*, never the flight's. The first caller's `signal` used
 * to own the shared fetch, so the menu closing rejected every joiner with it — and a
 * joiner whose own signal was still live would see the caller's cancellation as its
 * own failure, take the local fallback, and show a locally-derived menu for a mirror
 * whose answer was arriving a moment later. The flight therefore runs to completion
 * (its result is cached for whoever asks next), and each caller races its own signal
 * against that shared promise. That is also what makes the command path correct: it
 * passes no signal at all, and a flight nothing can cancel has to be allowed to
 * finish rather than be abandoned by an unrelated caller.
 *
 * @param options - the entry's cache and flights, its key, how to fetch it, and the
 *   caller's own cancellation.
 * @returns the cached value, freshly fetched or shared with a joiner.
 */
async function readThroughCatalogCache<T>(options: {
  readonly cache: Map<string, CacheEntry<T>>
  readonly flights: Map<string, Promise<T>>
  readonly key: string
  readonly fetch: () => Promise<T>
  readonly onFetched?: (value: T) => void
  /** Aborts this caller's wait only; the shared fetch keeps going. */
  readonly signal?: AbortSignal
}): Promise<T> {
  const cached = options.cache.get(options.key)
  if (cached !== undefined && cached.expires > Date.now()) return cached.value
  const shared = singleFlight(options.flights, options.key, async () => {
    const fresh = options.cache.get(options.key)
    if (fresh !== undefined && fresh.expires > Date.now()) return fresh.value
    const fetched = await options.fetch()
    options.cache.set(options.key, { value: fetched, expires: Date.now() + CATALOG_TTL_MS })
    options.onFetched?.(fetched)
    return fetched
  })
  return options.signal === undefined ? await shared : await raceAbort(shared, options.signal)
}

/**
 * Settle with `work`, or reject with the signal's reason as soon as it aborts.
 *
 * The loser keeps running — `work` has other joiners, and its result is cached — so
 * this deliberately does not cancel it. What it must not do is leak the race's own
 * rejection handler: `work` is already awaited by the caller that started it, and an
 * unobserved rejection here would reach the process.
 *
 * @param work - the shared flight.
 * @param signal - this caller's cancellation.
 * @returns `work`'s value, or a rejection carrying the signal's reason.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      // The flight is somebody else's work now; observing its failure is not this
      // caller's problem, and not observing it would be a process-level rejection.
      void work.catch(() => {})
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** One resolved mirror address, reduced to what the remote call needs. */
interface CatalogAddress {
  readonly hostId: string
  readonly remoteSessionId?: string
  readonly agentPreset?: string
  readonly cwd?: string
}

/**
 * Install the remote catalog adapter over one of the host's services.
 *
 * Exactly one service is named, because the plugin installs from a separate
 * `ctx.inject` per service: either may mount before or after this plugin does,
 * and a call that patched whatever happened to be present would patch the same
 * method twice whenever both arrived, nesting the adapters and forwarding one
 * read twice.
 *
 * @param ctx - Host context owning the services.
 * @param mirrors - mirror registry, which decides whether a Session is remote.
 * @param hosts - host registry, which supplies connected agent clients.
 * @param config - resolved plugin configuration (toggle and command timeout).
 * @param service - which service to adapt.
 * @returns a restorer that puts the method back; safe to call twice.
 */
export function installRemoteCatalog(
  ctx: Context,
  mirrors: SessionRoutingPort,
  hosts: RemoteHostsService,
  config: ResolvedConfig,
  service: 'commands' | 'sessionSkillCatalog',
): () => void {
  const commands = service === 'commands' ? ctx.get('commands') as unknown as CommandsLike | undefined : undefined
  const skills = service === 'sessionSkillCatalog'
    ? ctx.get('sessionSkillCatalog') as unknown as SkillCatalogLike | undefined
    : undefined
  const restorers: Array<() => void> = []
  const catalogCache = new Map<string, CacheEntry<RemoteCommandCatalogResult>>()
  const skillCache = new Map<string, CacheEntry<RemoteSkillCatalogResult>>()
  /** Last descriptor set seen per cache key, for change detection only. */
  const lastSignature = new Map<string, string>()
  /**
   * Reads already in the tunnel, keyed like the cache.
   *
   * The TTL cache only answers a *settled* read, so a cold menu (first open, or
   * after the entry expires) would still spend one round trip per keystroke:
   * `ui-commands` re-reads on each input, and every read starts before the
   * previous one has landed. Coalescing them means a burst shares one answer,
   * which is the point `docs/design/remote-catalog-bridge.md` §8 makes.
   * A joiner's `signal` cancels only its own wait (`readThroughCatalogCache`), never
   * the shared fetch: the answer is cached, so abandoning it on the first caller's
   * cancellation would throw away a round trip the next keystroke needs.
   */
  const commandFlights = new Map<string, Promise<RemoteCommandCatalogResult>>()
  const skillFlights = new Map<string, Promise<RemoteSkillCatalogResult>>()

  /**
   * Resolve the address to forward for, or undefined to delegate.
   *
   * The config toggle and the mirror record are what make the answer "delegate":
   * `mirrorRemoteCatalog: false` asks for local behaviour, and a Session with no
   * mirror has a local log the stock method is right about. The capability is
   * checked separately, because a host that lacks it has no honest local answer —
   * see {@link requireCapability}.
   */
  const addressOf = (sessionId: string, capability: AgentCapability): CatalogAddress | undefined => {
    if (!config.mirrorRemoteCatalog) return undefined
    const address = mirrors.catalogAddressFor(sessionId)
    if (address === undefined) return undefined
    requireCapability(address.hostId, capability)
    return address
  }

  /**
   * Refuse a host that does not advertise one capability.
   *
   * A mirror whose host cannot answer must fail by name rather than fall back to
   * this machine's catalog: the local answer describes a registry this machine
   * owns, and showing it under a remote Session is the divergence the namespace
   * classification exists to remove. A host with no health document lands here
   * too, because `supportsAgent` answers false for it — an uncertain host is not
   * a reason to guess.
   */
  const requireCapability = (hostId: string, capability: AgentCapability): void => {
    if (hosts.supportsAgent(hostId, capability)) return
    throw new LocalError(
      'agent/unavailable',
      `the remote agent on ${hostId} does not advertise ${capability}; reinstall it`,
      { retryable: false, ui: { key: 'error.agentOutdated' } },
    )
  }

  const agentFor = (hostId: string, capability: AgentCapability): ReturnType<RemoteHostsService['agentFor']> => {
    requireCapability(hostId, capability)
    return hosts.agentFor(hostId)
  }

  if (commands !== undefined) {
    const originalList = commands.list.bind(commands)
    const originalExecute = commands.execute.bind(commands)

    restorers.push(replaceMethods(commands as unknown as object, {
      /**
       * Answer the `/` menu from the remote composition when this is a mirror.
       *
       * A failed remote read falls back to the local answer rather than
       * surfacing an error: a menu is a discovery surface, and an unreachable
       * host should leave the user with the entries they already had instead of
       * a popup. The failure is logged once per call site, which is enough to
       * diagnose it without turning every keystroke into a warning.
       */
      list: async (agent: unknown) => {
        const sessionId = sessionIdOf(agent)
        const address = sessionId === undefined
          ? undefined
          : addressOf(sessionId, 'session.catalog')
        if (address === undefined || sessionId === undefined) return originalList(agent)
        const key = cacheKey(address)
        try {
          // The cache holds `commandCatalog`'s whole result while `list` promises the
          // command array, so both the hit and the fetch are unwrapped here.
          const result = await readThroughCatalogCache({
            cache: catalogCache,
            flights: commandFlights,
            key,
            fetch: () => agentFor(address.hostId, 'session.catalog').commandCatalog(requestFor(address)),
            // The client caches a Session's catalog and invalidates it on
            // `commands/change`, `agent-preset/selected`, and `connection/reset` —
            // none of which a remote plugin install produces. Announcing a change
            // ourselves is what makes a menu opened after that install show the new
            // entries without a page reload. Only a genuine difference is announced:
            // emitting on every refresh would re-render the menu while the user is
            // reading it.
            onFetched: fetched => {
              const signature = descriptorSignature(fetched.commands)
              if (lastSignature.get(key) !== undefined && lastSignature.get(key) !== signature) {
                emitCommandsChange(ctx)
              }
              lastSignature.set(key, signature)
            },
          })
          return result.commands
        } catch (error) {
          // Reaching here means the host advertised `session.catalog` and the
          // call still failed, because `addressOf` already filtered unsupported
          // hosts out. That makes this a real fault, not a negotiated absence, so
          // it is reported at a level an operator will actually see: at `debug`
          // the only symptom was an empty `/` menu with nothing in the log.
          ctx.logger.warn('dsh-waypoint: remote command catalog unavailable: %s', String(error))
          return originalList(agent)
        }
      },

      /**
       * Execute a command on the remote Session.
       *
       * Three shapes settle locally without a round trip, and each matters:
       * a command that acts on the Session log is refused for a materialized
       * mirror (the log lives elsewhere), a command the remote never registered
       * must degrade to the plain-text prompt it would have been — the browser
       * decides that from an `undefined` answer, so it is returned rather than
       * thrown — and a draft's own commands stay local because the draft's log
       * is this machine's.
       */
      execute: async (
        agent: unknown,
        line: string,
        attachments: readonly unknown[],
        signal: AbortSignal,
      ) => {
        const sessionId = sessionIdOf(agent)
        if (sessionId === undefined) return originalExecute(agent, line, attachments, signal)
        const name = submittedCommandName(line)
        if (name !== undefined && MIRROR_REFUSED_COMMANDS.has(name)) {
          // The refusal is gated on a *materialized* mirror, not on the catalog
          // toggle or the agent capability: the wrong log is a local fact about
          // this Session, not something a negotiation can make right. A draft
          // has no remote Session yet, so its own log is the one these commands
          // describe and it keeps the local behaviour.
          const mirror = mirrors.mirrorFor(sessionId)
          if (mirror !== undefined && mirror.remoteSessionId !== '') {
            return refuseMirroredCommand(name as 'export' | 'feedback')
          }
          return originalExecute(agent, line, attachments, signal)
        }
        const address = addressOf(sessionId, 'session.command')
        if (address === undefined) return originalExecute(agent, line, attachments, signal)
        if (attachments.length > 0 && name !== undefined) {
          // Refuse a submission the command cannot use before reading any bytes:
          // the remote would answer the same way, but only after the attachment
          // had already crossed the tunnel.
          //
          // This is admission-failure semantics, matching how `dsh-commands`
          // reports an unsatisfiable submission: the composer shows the refusal
          // and keeps the draft, and no lifecycle is logged locally. The pairing
          // id is therefore a placeholder — the browser's acknowledgment is
          // driven by `result`, and the real id for this command never exists
          // because nothing ran. Only a cached catalog can answer this, so an
          // uncatalogued command forwards and lets the remote decide.
          const known = catalogCache.get(cacheKey(address))?.value.commands
            .find(command => command.name === name)
          if (known !== undefined && known.input?.attachments !== true) {
            return {
              commandId: `refused-${name}`,
              result: { kind: 'error' as const, text: `/${name} does not accept attachments` },
            }
          }
        }
        // Read the attachments before materializing anything. Every failure this
        // step can raise — a stale receipt, an agent that cannot take files, an
        // oversized file — is decided on this machine, and a draft that fails
        // admission must not leave a remote Session behind: the protocol has no
        // route to delete one. The parts never depend on the remote id.
        const parts = await commandAttachments(ctx, address.hostId, hosts, agent, attachments)
        const remoteSessionId = await mirrors.remoteSessionForCommand(sessionId)
        const answered = await agentFor(address.hostId, 'session.command').executeCommand(
          {
            sessionId: remoteSessionId,
            line,
            ...parts.length === 0 ? {} : { attachments: parts },
          },
          signal,
          config.mirrorCommandTimeoutMs,
        )
        // `unknown` is the remote's admission miss: no such command, or a line
        // that does not parse. The browser turns an `undefined` execution into
        // its own composer notice, and treating it as a failure here would
        // instead throw away a draft the user can still fix.
        if (answered.kind === 'unknown') return undefined
        // `running`: the line reached the host and is still working. This Host's
        // command outcome is `success | error` with no in-progress state, so
        // there is no shape to translate it into — and `undefined` would be read
        // as "it did not run", the one reading that loses work. The mirror already
        // reported the fact through the notice channel, so this call declines to
        // add a second, wrong answer.
        if (answered.kind === 'running') return undefined
        return {
          commandId: answered.commandId,
          result: {
            kind: answered.result.kind,
            ...answered.result.text === undefined ? {} : { text: answered.result.text },
            ...answered.result.kind === 'success' && answered.result.sourceEventSeq !== undefined
              ? { sourceEventSeq: answered.result.sourceEventSeq }
              : {},
          },
        }
      },
    } as unknown as Record<string, unknown>))
  }

  if (skills !== undefined) {
    const originalSkillList = skills.list.bind(skills)

    restorers.push(replaceMethods(skills as unknown as object, {
      /**
       * Answer the `/` skill source from the remote composition.
       *
       * The remote resolves project roots against the Session's own working
       * directory, which is the reason this cannot be answered locally: the
       * local mirror's cwd is an empty anchor, so a local read would search the
       * wrong tree even if the registry layers were populated.
       */
      list: async (request: { readonly sessionId: string }, signal: AbortSignal) => {
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : undefined
        const address = sessionId === undefined
          ? undefined
          : addressOf(sessionId, 'session.catalog')
        if (address === undefined) return originalSkillList(request, signal)
        try {
          return await readThroughCatalogCache({
            cache: skillCache,
            flights: skillFlights,
            key: cacheKey(address),
            fetch: () => agentFor(address.hostId, 'session.catalog').skillCatalog(requestFor(address), signal),
            signal,
          })
        } catch (error) {
          // Same reasoning as the command catalog above: a host that lacks
          // `session.catalog` never reaches this block, so a failure here is a
          // real one and a silent fallback would hide it behind an empty menu.
          ctx.logger.warn('dsh-waypoint: remote skill catalog unavailable: %s', String(error))
          return originalSkillList(request, signal)
        }
      },
    } as unknown as Record<string, unknown>))
  }

  return () => {
    for (const restore of restorers) restore()
  }
}

/**
 * Build the refusal result for one Session-log command on a mirrored Session.
 *
 * The shape matches `dsh-commands`' own error outcome: the composer keeps the
 * draft and shows the text, and nothing is logged locally. No lifecycle event is
 * invented, because nothing ran.
 *
 * @param name - the refused command, without the leading slash.
 * @returns the execution result to answer with.
 */
function refuseMirroredCommand(
  name: 'export' | 'feedback',
): { readonly commandId: string; readonly result: { readonly kind: 'error'; readonly text: string } } {
  return {
    commandId: `refused-${name}`,
    result: { kind: 'error' as const, text: `/${name}: ${MIRROR_REFUSED_TEXT[name]}` },
  }
}

/**
 * Reshape the browser's submission into the wire's attachment parts.
 *
 * The two kinds take different routes for one reason: a receipt is authority one
 * Host mints against the exact Session object it staged the upload for, so it
 * cannot cross machines. An image already arrives as base64, so it passes
 * through untouched; a file is read out of the local store and sent verbatim,
 * which is exactly how the prompt path carries one.
 *
 * A file is refused before any bytes are read when the host cannot accept one,
 * and a receipt that no longer resolves is refused rather than dropped: a
 * silently missing attachment would leave the remote running a command the user
 * had aimed at a file.
 *
 * @param ctx - Host context carrying the attachment store.
 * @param hostId - target host.
 * @param hosts - host registry, for the capability check.
 * @param agent - the receiving local Agent the browser staged files against.
 * @param attachments - the browser's submitted parts, in order.
 * @returns wire parts, empty when nothing was submitted.
 * @throws LocalError when a file cannot be forwarded.
 */
async function commandAttachments(
  ctx: Context,
  hostId: string,
  hosts: RemoteHostsService,
  agent: unknown,
  attachments: readonly unknown[],
): Promise<RemoteCommandAttachment[]> {
  if (attachments.length === 0) return []
  const parts: RemoteCommandAttachment[] = []
  for (const attachment of attachments) {
    if (typeof attachment !== 'object' || attachment === null) continue
    const record = attachment as { type?: unknown; data?: unknown; mediaType?: unknown; name?: unknown; receiptId?: unknown }
    if (record.type === 'image') {
      if (typeof record.data !== 'string' || typeof record.mediaType !== 'string') {
        throw new LocalError('request/invalid', 'an image attachment is missing its bytes', { retryable: false })
      }
      parts.push({
        type: 'image',
        data: record.data,
        mediaType: record.mediaType,
        ...typeof record.name === 'string' ? { name: record.name } : {},
      })
      continue
    }
    if (record.type !== 'file' || typeof record.receiptId !== 'string') continue
    if (!hosts.supportsAgent(hostId, 'session.file-attachment')) {
      throw new LocalError(
        'agent/unavailable',
        'the remote agent cannot accept a file attachment; reinstall it',
        { retryable: false, ui: { key: 'error.agentOutdated' } },
      )
    }
    const staged = resolveStagedFile(ctx, agent, record.receiptId)
    parts.push({
      type: 'file',
      data: await readStagedFile(ctx, staged),
      ...staged.name === undefined ? {} : { name: staged.name },
      // The browser's part carries only a receipt; the display name lives on the
      // reference that receipt names, so it has to come from there. Dropping it
      // would have the remote store the file as `file`, which is what the first
      // acceptance run caught.

    })
  }
  // These parts are derived here, so a malformed one is this plugin's bug rather
  // than the user's: rejecting it locally names the cause instead of having the
  // remote refuse a body the browser never built that way.
  if (!isRemoteCommandAttachmentList(parts)) {
    throw new LocalError('request/invalid', 'a command attachment could not be encoded', { retryable: false })
  }
  return parts
}

/**
 * Resolve one staged file receipt to the durable reference it names.
 *
 * A receipt is looked up against the receiving Agent, which is the local mirror
 * façade: the browser's upload staged it under exactly that Agent's Session, and
 * `fileUploads.resolve` answers only for that Session object.
 *
 * This is separate from {@link readStagedFile} because the reference carries the
 * display name, and the browser's part does not: a `{ type: 'file', receiptId }`
 * submission names no filename at all, so the only place it can come from is
 * here. Losing it stores the file remotely as `file`.
 *
 * @param ctx - Host context.
 * @param agent - the receiving local Agent the Gateway resolved.
 * @param receiptId - receipt the browser submitted.
 * @returns the staged file reference.
 * @throws LocalError when the receipt no longer resolves.
 */
function resolveStagedFile(
  ctx: Context,
  agent: unknown,
  receiptId: string,
): { readonly attachment: unknown; readonly name?: string } {
  const uploads = ctx.get('fileUploads') as unknown as {
    resolve?(agent: unknown, receiptId: unknown): { readonly type?: unknown; readonly attachment?: unknown } | undefined
  } | undefined
  const staged = uploads?.resolve?.(agent, receiptId)
  if (staged === undefined || staged.type !== 'file' || staged.attachment === undefined) {
    throw new LocalError(
      'request/invalid',
      'a file attachment is no longer staged for this session; re-attach it',
      { retryable: false, ui: { key: 'error.mirrorAttachmentNotStaged' } },
    )
  }
  const name = (staged.attachment as { name?: unknown }).name
  return { attachment: staged.attachment, ...typeof name === 'string' ? { name } : {} }
}

/**
 * Read one staged file's exact bytes.
 *
 * The bytes are streamed from the local attachment store the reference names,
 * verbatim: a file's id is the sha256 of exactly these bytes, so the remote
 * re-saves them under the same id and no mapping table is needed.
 *
 * Both services are read structurally because this plugin must run on profiles
 * that compose them separately.
 *
 * @param ctx - Host context.
 * @param staged - the reference {@link resolveStagedFile} returned.
 * @returns the file bytes, base64-encoded for the wire.
 * @throws LocalError when the store is absent, or the file exceeds the inline bound.
 */
async function readStagedFile(ctx: Context, staged: { readonly attachment: unknown }): Promise<string> {
  const store = ctx.get('attachments') as unknown as {
    readFileStream?(ref: unknown, signal?: AbortSignal): AsyncIterable<Uint8Array>
  } | undefined
  if (store?.readFileStream === undefined) {
    throw new LocalError('agent/unavailable', 'the local attachment store cannot read that file', { retryable: false })
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of store.readFileStream(staged.attachment)) {
    total += chunk.byteLength
    if (total > MAX_FORWARDED_FILE_BYTES) {
      throw new LocalError(
        'request/invalid',
        `attachment exceeds the ${String(MAX_FORWARDED_FILE_MB)} MB forward limit`,
        { retryable: false, ui: { key: 'error.mirrorAttachmentTooLarge', params: { limit: MAX_FORWARDED_FILE_MB } } },
      )
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('base64')
}

/**
 * Build the wire request for one resolved address. */
function requestFor(address: CatalogAddress): {
  readonly sessionId?: string
  readonly agentPreset?: string
  readonly cwd?: string
} {
  if (address.remoteSessionId !== undefined) return { sessionId: address.remoteSessionId }
  return {
    ...address.agentPreset === undefined ? {} : { agentPreset: address.agentPreset },
    ...address.cwd === undefined ? {} : { cwd: address.cwd },
  }
}

/** Identity under which one catalog answer is cached. */
function cacheKey(address: CatalogAddress): string {
  return address.remoteSessionId !== undefined
    ? `${address.hostId}\u0000s\u0000${address.remoteSessionId}`
    : `${address.hostId}\u0000d\u0000${address.agentPreset ?? ''}\u0000${address.cwd ?? ''}`
}

/**
 * Read the Session id the Gateway passed as its `agent` argument.
 *
 * The wire names this parameter `agentId` and the lookup resolves it to an
 * `Agent`, but only the id matters here: what decides whether to forward is the
 * mirror record, not the local façade's identity.
 */
function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/** Recover the command name from one complete slash-command line. */
function submittedCommandName(line: string): string | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('/')) return undefined
  const separator = trimmed.search(/\s/u)
  const name = (separator === -1 ? trimmed : trimmed.slice(0, separator)).slice(1)
  return name === '' ? undefined : name
}

/**
 * Stable identity of one catalog answer, for change detection.
 *
 * Only the fields a menu renders are included: a `hint` edit changes the
 * composer's placeholder and is worth an invalidation, while a reordered array
 * would otherwise look like a change on every read.
 */
function descriptorSignature(commands: readonly { readonly name: string; readonly description: string }[]): string {
  return commands.map(command => `${command.name}\u0001${command.description}`).join('\u0000')
}

/**
 * Announce that the command catalog changed.
 *
 * Contained rather than awaited: this is a cache hint for other surfaces, and a
 * listener that throws must not turn a successful catalog read into a failure.
 */
function emitCommandsChange(ctx: Context): void {
  try {
    ;(ctx.emit as unknown as (name: string) => void).call(ctx, 'commands/change')
  } catch (error) {
    ctx.logger.debug('dsh-waypoint: commands/change announcement failed: %s', String(error))
  }
}
