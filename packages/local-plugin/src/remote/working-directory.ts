/**
 * Remote-backed `ctx.workingDirectory` for a mirrored Session.
 *
 * `dsh-working-directory` commits the effective directory with
 * `workspace-root/change`, and the mirror replays every remote event, so a
 * mirrored Session's projection becomes the **remote absolute path** as soon as
 * the remote runs anything that touches it. The stock service then validates
 * that value against `ctx.fs`, which for a mirrored Session is this machine's
 * disk: `/data/home/user00/proj` does not exist on a Windows client, and where
 * it did resolve it would describe the wrong machine. `ensure()` is on the path
 * of every tool that resolves a cwd, of the `@` mention menu, and of the `/`
 * skill list, so the failure reached all of them at once.
 *
 * This adapter answers `ensure()` from the host that owns the directory, and
 * forwards `set()` to that host — the owner resolves and validates the path and
 * appends `workspace-root/change` itself, so the change stays a fact of the
 * execution world. A draft mirror (no remote Session yet) and an agent too old
 * to serve the route are refused instead.
 *
 * WHY IT WRITES NO PROJECTION
 * The stock `ensure()` appends `workspace-root/change` when the projection is
 * null, and commits a *recovery* when validation fails. Both would be a second
 * writer for an event the remote already owns, so the local log would disagree
 * with the remote's. This adapter never appends.
 *
 * WHY THE ERROR IS NOT THE STOCK CLASS
 * The `workingDirectory` service is optional in a headless composition, and a
 * static import of `@deepseek-ai/dsh-working-directory` would make this plugin
 * unresolvable wherever that package is absent — failing at module load instead
 * of at the one method that needs it. The code is the stock vocabulary's, so a
 * caller that routes on `error.code` behaves the same.
 *
 * @module dsh-waypoint/remote/working-directory
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { AgentCapability, RemoteAgentClient } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import { classifyDirectory, isRemoteAbsolute } from '../mirror/anchor-path.ts'
import { attributeRemotePath, mirroredPathWorld } from '../mirror/path-owner.ts'
import type { PathAttributionPort, SessionRoutingPort } from '../mirror/contracts.ts'
import { installReplacements } from './install.ts'
import { REQUIRED_WORKING_DIRECTORY_METHODS, WORKING_DIRECTORY_SIGNATURES } from './patch-contract.ts'

/** One service that can tell this adapter which host owns a Session's directory. */
type MirrorWorkspace = { hostId: string; remoteRoot: string; anchor: string }

/**
 * The failure a mirror's working directory raises.
 *
 * `WORKING_DIRECTORY_UNAVAILABLE` matches the stock service's code for "this
 * directory cannot be used", so a caller already handling that case keeps
 * working. `WORKING_DIRECTORY_REMOTE` answers a change this adapter cannot
 * forward (a draft mirror has no remote Session to change). The remaining two
 * are the stock service's own refusal codes forwarded unchanged, so a caller
 * that picks another path on `WORKING_DIRECTORY_NOT_FOUND` behaves the same on
 * a mirrored Session.
 */
export type RemoteWorkingDirectoryCode =
  | 'WORKING_DIRECTORY_UNAVAILABLE'
  | 'WORKING_DIRECTORY_REMOTE'
  | 'WORKING_DIRECTORY_INVALID'
  | 'WORKING_DIRECTORY_NOT_FOUND'

/** One working-directory failure raised by this adapter. */
export class RemoteWorkingDirectoryError extends Error {
  readonly code: RemoteWorkingDirectoryCode

  constructor(message: string, code: RemoteWorkingDirectoryCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RemoteWorkingDirectoryError'
    this.code = code
  }
}

/** The non-local execution host a Session's following tool calls target (rc.1). */
export interface WorkingDirectoryHost {
  readonly id: string
  readonly cwd: string
}

/** The slice of `workingDirectory` this installer replaces. */
interface WorkingDirectoryLike {
  get(session: Session): string
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
  set(agent: Agent, path: string, signal?: AbortSignal, host?: WorkingDirectoryHost | null): Promise<string>
  setHost(agent: Agent, host: WorkingDirectoryHost | null, signal?: AbortSignal): Promise<void>
}

/** One Session's remote working directory, and the projection it was derived for. */
interface CachedRemoteCwd {
  /** The projection this answer was computed from; a different one invalidates it. */
  readonly projection: string
  readonly remotePath: string
}

/**
 * How long a successful `file.stat` answers the next `ensure`.
 *
 * DSH calls `ensure` before every tool execution, so without this cache a run of
 * ten tools costs ten round trips on the same tunnel for a fact that cannot change without the
 * Session changing directory. The number is deliberately short: `ensure`'s job is to
 * confirm the directory is usable *now*, and the cost of a stale `ok` is one tool
 * failing with the host's own error, which is the same failure it would have got a
 * second earlier. It matches the order of magnitude the client-visibility TTL uses
 * (`VISIBLE_SESSION_TTL_MS`), for the same reason — both answer "recent enough to
 * rely on" about a value that arrives on the tunnel.
 */
const WORKING_DIRECTORY_STAT_TTL_MS = 1_000

/**
 * Resolve an agent client or fail with a visible "Reinstall" instruction.
 *
 * Throws `RemoteWorkingDirectoryError` with `WORKING_DIRECTORY_UNAVAILABLE`
 * rather than a `LocalError`: this adapter returns the Host's own working
 * directory result, whose failure shape the panel already understands. The
 * `workspaceFiles` and `ctx.fs` twins in `files.ts` / `fs.ts` throw their own.
 */
function agentFor(hosts: RemoteHostsService, hostId: string, capability: AgentCapability): RemoteAgentClient {
  if (!hosts.supportsAgent(hostId, capability)) {
    throw new RemoteWorkingDirectoryError(
      `remote agent for ${hostId} does not advertise ${capability}; reinstall it`,
      'WORKING_DIRECTORY_UNAVAILABLE',
    )
  }
  return hosts.agentFor(hostId)
}

/**
 * Install the remote working-directory routing over the host's service.
 *
 * @param ctx - host context whose `workingDirectory` service is patched.
 * @param mirrors - maps a Session's anchor, or a remote path, to its host.
 * @param hosts - remote agent clients.
 * @returns a restorer that puts back exactly the properties it replaced.
 */
export function installRemoteWorkingDirectory(
  ctx: Context,
  mirrors: PathAttributionPort & SessionRoutingPort,
  hosts: RemoteHostsService,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const service = ctx.get('workingDirectory') as unknown as WorkingDirectoryLike | undefined
  if (service === undefined) return () => {}

  const original = {
    get: service.get.bind(service),
    ensure: service.ensure.bind(service),
    set: service.set.bind(service),
    setHost: typeof service.setHost === 'function' ? service.setHost.bind(service) : undefined,
  }

  /** Remote cwd per Session, each entry valid only for the projection it was derived for. */
  /**
   * Remote working directories, and the stat that last confirmed one.
   *
   * Both keyed by Session id, so an entry outlives the Session it names unless the
   * restorer clears it. `ensure` is called before every tool execution, and each
   * uncached call costs a `file.stat` on the tunnel — N concurrent tools would mean N
   * stats on one connection, the same saturation `poll-gate.ts` exists to prevent
   * for polls, and this path is not gated. A short TTL answers the repeated asks
   * without ever letting a moved directory be considered usable for long.
   */
  const remoteCwds = new Map<string, CachedRemoteCwd>()
  const confirmedStats = new Map<string, { readonly at: number }>()

  /**
   * The mirrored workspace a Session belongs to, or undefined for a local one.
   *
   * The anchor is `session.header.cwd`, which for a mirror is the local anchor by
   * construction. A Session whose header already names a remote path is the
   * second shape: the path identifies a host only when exactly one mirrored
   * workspace claims it, so an ambiguous one is refused rather than guessed —
   * the same rule `remote/fs.ts` applies, and for the same reason.
   *
   * @param session - the Session to classify.
   * @returns its host and remote roots, when it is a mirror.
   * @throws `RemoteWorkingDirectoryError` when the path is claimed by several hosts.
   */
  const workspaceOf = (session: Session): MirrorWorkspace | undefined => {
    const anchor = session.header.cwd
    if (anchor === undefined || anchor === null || anchor === '') return undefined
    // The namespace question is one function (`mirror/anchor-path.ts`): an anchor
    // is matched before the POSIX read, because on POSIX the anchor is itself
    // absolute. Only a path no anchor owns is treated as remote here.
    const classified = classifyDirectory(anchor, platform, mirrors)
    if (classified.kind === 'anchor') return classified.workspace
    if (classified.kind === 'unknown') return undefined
    // The same rule Git and the file adapter use (`mirror/path-owner.ts`): layers 1–2
    // decide, and the Session answers when only its own record covers the path.
    // Resolving the path first and then asking its host is what left an `ungrouped`
    // Session unable to name its own workspace.
    const outcome = attributeRemotePath(classified.path, mirroredPathWorld(mirrors), {
      order: ['claims', 'session'],
      sessionId: session.id,
    })
    if (outcome.kind === 'owned') return outcome.workspace
    if (outcome.kind === 'tie') {
      throw new RemoteWorkingDirectoryError(
        `working-directory: remote path "${anchor}" belongs to more than one mirrored host; refusing to guess`,
        'WORKING_DIRECTORY_UNAVAILABLE',
      )
    }
    return undefined
  }

  /**
   * The remote directory a mirrored Session is working in.
   *
   * A projection that names a path inside this host's mirrored workspaces is the
   * answer outright. Everything else — the local anchor a mirror starts with, the
   * deployment default before any event, a remote `/cd` outside every workspace —
   * is answered by the remote Session itself, which is the only authority on a
   * directory it owns. That costs one `session.snapshot` per Session, kept until
   * the projection changes, so the warm path stays one `file.stat`.
   *
   * @param session - the mirrored Session.
   * @param workspace - its host and roots.
   * @param projection - its current committed directory.
   * @returns the remote absolute directory.
   */
  const remotePathOf = async (
    session: Session,
    workspace: MirrorWorkspace,
    projection: string,
  ): Promise<string> => {
    const classified = classifyDirectory(projection, platform, mirrors)
    const claimed = classified.kind === 'remote'
      ? mirrors.remoteContextForRemotePath(classified.path, workspace.hostId)
      : undefined
    if (claimed !== undefined) return projection
    const cached = remoteCwds.get(session.id)
    if (cached !== undefined && cached.projection === projection) return cached.remotePath
    const mirror = mirrors.mirrorFor(session.id)
    const remoteSessionId = mirror?.remoteSessionId
    // A blank mirror has no remote Session yet, so the workspace root is the
    // directory the remote would create it in — which is what it will report
    // once it exists.
    if (mirror === undefined || remoteSessionId === undefined || remoteSessionId === '') {
      return workspace.remoteRoot
    }
    const snapshot = await agentFor(hosts, workspace.hostId, 'session.snapshot').snapshotSession(remoteSessionId)
    const remotePath = snapshot.cwd !== null && isRemoteAbsolute(snapshot.cwd)
      ? snapshot.cwd
      : workspace.remoteRoot
    remoteCwds.set(session.id, { projection, remotePath })
    return remotePath
  }

  /**
   * Answer `ensure()` from the host that owns the directory.
   *
   * No local filesystem call happens for a mirror: the claim is not merely that
   * this succeeds, but that it answers about the right machine. A failure is
   * raised rather than delegated, because `original.ensure()` would validate the
   * remote path against this disk and commit a recovery that rewrites the
   * projection to a local directory.
   *
   * The stock service runs its validation inside the `working-directory/access`
   * waterfall. That event exists to coordinate with a local resource operation
   * (a checkout being removed); a remote directory has no local resource, and a
   * listener keyed to a local path would be reading a path from another machine.
   */
  const ensure = async (agent: Agent, signal?: AbortSignal): Promise<string> => {
    const session = agent.session
    const workspace = workspaceOf(session)
    if (workspace === undefined) return await original.ensure(agent, signal)
    const projection = original.get(session)
    let remotePath: string
    try {
      remotePath = await remotePathOf(session, workspace, projection)
    } catch (error) {
      // A snapshot that cannot be read is the same user-visible fact as a stat
      // that cannot be read: this directory cannot be used from here. Handing
      // the hosts service's own `LocalError` (`host/not-connected`,
      // `session/not-found`) to a caller that branches on `WORKING_DIRECTORY_*`
      // sends it down an unknown branch. A failure this adapter already
      // translated is passed through untouched, or the message and `cause` would
      // be stacked twice.
      if (error instanceof RemoteWorkingDirectoryError) throw error
      throw new RemoteWorkingDirectoryError(
        `working-directory: could not read the remote working directory on ${workspace.hostId}: ${messageOf(error)}`,
        'WORKING_DIRECTORY_UNAVAILABLE',
        { cause: error },
      )
    }
    // A stat on this directory that is still fresh answers for this call. `ensure`
    // runs before every tool execution, so a burst of tools asked the same question
    // N times over one tunnel; the TTL is short enough (see
    // `WORKING_DIRECTORY_STAT_TTL_MS`) that a directory moved on the host is noticed
    // by the next turn rather than never. The cache is keyed by Session *and* the
    // remote path, because a `/cd` changes the path without changing the Session.
    const statKey = `${session.id}\u0000${remotePath}`
    const confirmed = confirmedStats.get(statKey)
    if (confirmed !== undefined && Date.now() - confirmed.at <= WORKING_DIRECTORY_STAT_TTL_MS) {
      return remotePath
    }
    let info
    try {
      info = await agentFor(hosts, workspace.hostId, 'file.stat').fileStat(remotePath, signal)
    } catch (error) {
      throw new RemoteWorkingDirectoryError(
        `working-directory: the remote directory "${remotePath}" is unavailable on ${workspace.hostId}: ${messageOf(error)}`,
        'WORKING_DIRECTORY_UNAVAILABLE',
        { cause: error },
      )
    }
    // The stat reports one of the three types; anything but `directory` means
    // this path cannot be the runner directory.
    if (info.type !== 'directory') {
      throw new RemoteWorkingDirectoryError(
        `working-directory: "${remotePath}" on ${workspace.hostId} is not a directory`,
        'WORKING_DIRECTORY_UNAVAILABLE',
      )
    }
    confirmedStats.set(statKey, { at: Date.now() })
    return remotePath
  }

  /**
   * Change a mirrored Session's directory on the host that owns it.
   *
   * The directory belongs to the remote execution world: the owner resolves the
   * path against its own current directory, validates it, and appends
   * `workspace-root/change`, which the mirror replays. A local commit would
   * fork the two logs, so this adapter forwards and writes nothing. A draft
   * mirror has no remote Session to change yet, and an agent too old to serve
   * the route is refused rather than fallen back to a local write.
   *
   * The committed directory is returned immediately; the local projection
   * follows when the replayed event arrives. The per-Session snapshot cache is
   * dropped so a later `ensure` asks the owner again instead of answering the
   * old cwd.
   *
   * A path below a local anchor is translated to the host's spelling first. That
   * shape is reachable — a caller that read `header.cwd` holds the anchor, and
   * the same shape is what a forwarded subagent start passes — and forwarding it
   * untranslated asked the host to change into a directory that exists only on
   * this machine. A local-only spelling (a drive letter, a UNC share) and a
   * relative one are not translated; the host validates what it is given.
   */
  const set = async (
    agent: Agent,
    path: string,
    signal?: AbortSignal,
    host?: WorkingDirectoryHost | null,
  ): Promise<string> => {
    const workspace = workspaceOf(agent.session)
    if (workspace === undefined) return await original.set(agent, path, signal, host)
    const mirror = mirrors.mirrorFor(agent.session.id)
    if (mirror === undefined) {
      // No mirror record means this is *not* a mirrored Session, even though its
      // header names a path below an anchor: a local subagent a mirrored parent
      // once started has exactly that shape, and so does a local Session opened in
      // an anchor directory. This process owns that log, so the stock service is
      // the right writer — and its validation still reaches the owning host,
      // because `ctx.fs` routes a remote path there. Refusing instead is what
      // turned a subagent's own directory setup into "this draft has no remote
      // Session", which named a state the Session was never in.
      return await original.set(agent, path, signal, host)
    }
    if (mirror.remoteSessionId === '') {
      throw new RemoteWorkingDirectoryError(
        `working-directory: this mirrored Session has no remote Session yet; send its first message before changing its directory`,
        'WORKING_DIRECTORY_REMOTE',
      )
    }
    // Capability first: an agent that predates the route must fail the change
    // loudly rather than let a local commit stand in for it.
    agentFor(hosts, mirror.hostId, 'session.working-directory')
    // The caller's spelling is classified once. A path below a local anchor is
    // this machine's name for a place in the host's world, so it is translated
    // before it crosses; everything else travels verbatim — a remote path is
    // already the host's, and a relative or local-only spelling is the host's to
    // accept or refuse, which is what a `/cd sub` has always relied on.
    const classified = classifyDirectory(path, platform, mirrors)
    if (classified.kind === 'anchor' && classified.workspace.hostId !== mirror.hostId) {
      throw new RemoteWorkingDirectoryError(
        `working-directory: "${path}" is a directory on ${classified.workspace.hostId}, not on ${mirror.hostId}`,
        'WORKING_DIRECTORY_UNAVAILABLE',
      )
    }
    const target = classified.kind === 'anchor' ? classified.remotePath : path
    // An explicit execution-host selection targeting a *different* host is not
    // ours to satisfy here: the owner host commits its own directory. A
    // selection for the owning mirror's host (or an omitted/null selection)
    // keeps the existing forward-to-owner behavior.
    if (host !== undefined && host !== null && host.id !== mirror.hostId) {
      throw new RemoteWorkingDirectoryError(
        `working-directory: execution host "${host.id}" is not the owning host of this mirrored Session`,
        'WORKING_DIRECTORY_REMOTE',
      )
    }
    try {
      const committed = await hosts.setWorkingDirectory(mirror.hostId, mirror.remoteSessionId, target, signal)
      remoteCwds.delete(agent.session.id)
      // Every fact this module held about the Session's directory is now suspect:
      // the snapshot may name the old place until the replay arrives, and the stat
      // confirmed a directory the Session has just left.
      for (const key of confirmedStats.keys()) {
        if (key.startsWith(`${agent.session.id}\u0000`)) confirmedStats.delete(key)
      }
      return committed.cwd
    } catch (error) {
      throw translateSetFailure(error, target)
    }
  }

  /**
   * Switch the execution host a mirrored Session's following tool calls target.
   *
   * rc.1 records an execution-host selection with its own method. A mirrored
   * Session is owned by its remote host; selecting a different one is refused
   * rather than silently leaving the local log to record a machine that does
   * not own the Session. A null selection (back to local) is likewise not a
   * fact this mirror can commit. Local Sessions pass straight through to the
   * stock service.
   */
  const setHost = async (
    agent: Agent,
    host: WorkingDirectoryHost | null,
    signal?: AbortSignal,
  ): Promise<void> => {
    const workspace = workspaceOf(agent.session)
    if (workspace === undefined) {
      if (original.setHost === undefined) return
      await original.setHost(agent, host, signal)
      return
    }
    const mirror = mirrors.mirrorFor(agent.session.id)
    if (mirror === undefined) {
      if (original.setHost === undefined) return
      await original.setHost(agent, host, signal)
      return
    }
    if (host !== null && host.id !== mirror.hostId) {
      throw new RemoteWorkingDirectoryError(
        `working-directory: execution host "${host.id}" is not the owning host of this mirrored Session`,
        'WORKING_DIRECTORY_REMOTE',
      )
    }
    throw new RemoteWorkingDirectoryError(
      'working-directory: a mirrored Session keeps the execution host of its owning Session',
      'WORKING_DIRECTORY_REMOTE',
    )
  }

  const restore = installReplacements(service as unknown as object, {
    // `get` delegates: the projection is the mirror's record of the remote's own
    // commit, so rewriting it here would be the second writer §"WHY IT WRITES NO
    // PROJECTION" rules out. It is still replaced because this adapter owns the
    // method, and a DSH release that renames it must be reported rather than
    // silently leaving `ensure` on the local disk.
    get: (session: Session) => original.get(session),
    ensure,
    set,
    ...typeof original.setHost === 'function' ? { setHost } : {},
  }, WORKING_DIRECTORY_SIGNATURES, REQUIRED_WORKING_DIRECTORY_METHODS, { allowAsyncOverSync: ['ensure', 'set'] })
  // Both tables are keyed by Session id, and a Session id is never reused — but the
  // entry outlives the Session anyway, because nothing removes it when a Session is
  // deleted. Uninstalling the plugin is the only moment this module knows it will
  // not be asked again, so it is where they are dropped. `remote/files.ts` wraps its
  // restorer the same way for the same reason.
  return () => {
    restore()
    remoteCwds.clear()
    confirmedStats.clear()
  }
}

/** One error's message, for a wrapper that must keep the original as its cause. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Translate a forwarded change's failure into this adapter's vocabulary.
 *
 * The hosts service wraps a remote protocol error in a `LocalError` whose
 * `details.remoteCode` carries the owning host's stable code. Invalid and
 * missing directories are reported as the stock service reports them, so a
 * caller that picks another path on `WORKING_DIRECTORY_NOT_FOUND` behaves the
 * same here. Everything else — a disconnected host, a resolved-away Session, a
 * disposed service — is "the directory cannot be used from here".
 */
function translateSetFailure(error: unknown, path: string): RemoteWorkingDirectoryError {
  const code = (error as { details?: { remoteCode?: unknown } }).details?.remoteCode
  const message = error instanceof Error && error.message !== ''
    ? error.message
    : `working-directory: failed to change to ${JSON.stringify(path)}`
  if (code === 'working-directory/invalid') {
    return new RemoteWorkingDirectoryError(message, 'WORKING_DIRECTORY_INVALID', { cause: error })
  }
  if (code === 'working-directory/not-found') {
    return new RemoteWorkingDirectoryError(message, 'WORKING_DIRECTORY_NOT_FOUND', { cause: error })
  }
  return new RemoteWorkingDirectoryError(message, 'WORKING_DIRECTORY_UNAVAILABLE', { cause: error })
}
