/**
 * Remote-backed `ctx.subprocess` for the Forge panel.
 *
 * The Forge panel (`@deepseek-ai/dsh-experimental-client-ui-forge`) runs every
 * Git query through `ctx.subprocess`, with a Session-derived directory as the
 * child's `cwd`. For a mirrored workspace that directory is the empty local
 * anchor, so `git rev-parse --show-toplevel` finds no repository and the whole
 * panel degrades to "not a checkout".
 *
 * Replacing this one service is enough to fix that, and it is the *smallest*
 * interception point available: the panel resolves Git through `gitIn()`, which
 * funnels every command into `resolveExecutable` + `spawn`, and nothing else.
 * No UI code is involved and the panel's own logic keeps running unchanged.
 *
 * WHY A GIT-ONLY NARROWNESS
 * `spawn` here does not become a general remote exec. A spec whose `cwd` names a
 * mirrored workspace is refused unless `argv[0]` is Git, and the remote agent
 * further narrows Git to a read-only subcommand allowlist. Both refusals are
 * deliberate: this adapter exists to let one panel read a repository, and a
 * wider surface would be a much larger change than the panel needs.
 *
 * WHY THE INSTANCE ASSIGNMENT WORKS
 * This service is read through `ctx.get`, which returns the provided object
 * itself for a plain object with no Cordis tracker, so an own property shadows
 * the implementation for every consumer. `ctx.provide`/`ctx.set` are guarded
 * against a non-owning fiber and are deliberately not used. The restorer deletes
 * exactly the properties this installer replaced, so a later installer's work is
 * never clobbered.
 *
 * @module dsh-waypoint/remote/subprocess
 */

import { basename, posix as remotePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessOutputRead,
  SubprocessSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { RemoteGitResult } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { RemoteMirrorService } from '../mirror/service.ts'
import { LocalError } from '../errors.ts'
import { replaceMethods } from './install.ts'

/** Environment entries forwarded to the remote Git process. */
const FORWARDED_ENV = /^(GIT_|LC_ALL$)/

/** Executable names this adapter is willing to run remotely. */
const GIT_BASENAMES: ReadonlySet<string> = new Set(['git', 'git.exe'])

/** Largest stream the agent will return; also the handle's default cap. */
const MAX_STREAM_BYTES = 8 * 1024 * 1024

/** The slice of `ctx.subprocess` this installer replaces. */
interface SubprocessLike {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

/** The remote workspace facts one routed spec needs. */
interface RemoteSpecContext {
  readonly hostId: string
  readonly remoteRoot: string
  readonly anchor: string
  /**
   * True when `spec.cwd` is already in the remote namespace.
   *
   * The Forge panel inspects the checkout through `inspectCheckout`, which
   * canonicalizes the string Git printed — a remote absolute path — and then
   * binds its runner to that directory. So the directory a spawn arrives with
   * is often the remote root, not the local anchor, even though the two name
   * the same workspace.
   */
  readonly remoteDirectory?: boolean
}

/**
 * Resolve a working directory to the mirrored workspace that owns it.
 *
 * Both namespaces are accepted because the panel uses both: `cwd` below the
 * anchor for a Session, and the remote root itself once `inspectCheckout` has
 * run. Looking up only the anchor would send the second form to the local
 * provider, which finds no repository at a POSIX path and reports "not a
 * checkout".
 *
 * The remote form is narrowed to a single host before it is resolved. A remote
 * path alone does not name a host — two hosts can serve the same directory, and
 * an `ungrouped` workspace rooted at a home directory encloses every project
 * below it. A path **two real workspaces both claim** is refused rather than
 * routed somewhere plausible: guessing used to send git to a host with no such
 * directory, which git reports as `spawn ENOENT`, and the panel hid the
 * changed-files card. A path only an `ungrouped` root encloses is not that case:
 * no real workspace names it, so the Session's own host answers for it, and with
 * no Session either it is served locally and reported through `onUnattributed`
 * rather than refused.
 *
 * Both ambiguous shapes are settled by evidence first: `mintedContextForPath`
 * recalls the one host that *produced* this exact string (see
 * `RemoteMirrorService.noteMintedRemotePath`), which is a fact about this process
 * rather than the string analysis that can never separate two hosts.
 *
 * @param mirrors - the mirror registry.
 * @param cwd - the spawn spec's working directory.
 * @param sessionId - the Session this command is for, when the caller recorded one.
 * @param onUnattributed - reports a mirrored path that no host could be attributed to.
 * @returns the owning workspace, or undefined for a local or unattributable path.
 * @throws `LocalError` when a remote path is claimed by more than one real
 *   workspace and no Session settles the tie.
 */
function contextOf(
  mirrors: RemoteMirrorService,
  cwd: string,
  sessionId?: string,
  /**
   * Called when a *mirrored* path cannot be attributed to a host.
   *
   * The caller serves it locally, because a client and a remote can share an
   * absolute layout and refusing would fail a path that may legitimately be local.
   * Reporting it is what keeps that fallback from being silent.
   */
  onUnattributed?: (cwd: string) => void,
): RemoteSpecContext | undefined {
  const local = mirrors.remoteFileContext(cwd)
  if (local !== undefined) return local
  // Layers 1–2 first: an exact workspace root beats any enclosing one, and an
  // `ungrouped` catch-all never answers "which checkout is this". What layers 1–2
  // leave is either a genuine tie between two real workspaces or a path no real
  // workspace names at all; only the Session can settle the first.
  const session = sessionId ?? mirrors.lastResolvedSession()
  const hostId = mirrors.hostForRemotePathOnBehalfOf(cwd, session)
  // Provenance settles what the string cannot: this exact path was produced for
  // one host by the adapter that canonicalized Git's own output. That covers the
  // tie, and it covers a path only a catch-all record encloses — where the layers
  // name a host but no real workspace, so the lookup below would find nothing.
  const minted = mirrors.mintedContextForPath(cwd)
  if (minted !== undefined && (hostId === undefined || minted.hostId === hostId)) {
    return { ...minted, remoteDirectory: true }
  }
  if (hostId === undefined) {
    // Only a genuine tie is refused: two real workspaces on different hosts,
    // which no Session settled. A path no real workspace names — an `ungrouped`
    // root encloses it, or nothing does — is not a tie, and reporting it as one
    // named several hosts that were not actually in conflict.
    if (mirrors.remotePathClaimants(cwd).length > 1) {
      throw new LocalError(
        'request/invalid',
        `dsh-waypoint: could not run git in "${cwd}": more than one mirrored host serves that directory`,
        { retryable: false, details: { cwd } },
      )
    }
    // A mirror encloses it but no host can be attributed. Local execution is the
    // only answer that cannot be wrong for *both* readings of the path — the same
    // absolute string may be a local directory — so it is served locally and
    // reported rather than guessed or refused.
    if (mirrors.ownsMirroredRemotePath(cwd)) onUnattributed?.(cwd)
    return undefined
  }
  // A catch-all answer names a host but no real workspace; a Session that lives in
  // that record still owns the directory, so ask for *its* workspace before giving
  // up. Serving the path locally instead would run Git against the empty anchor
  // and report "not a git repository" for a checkout that exists on the host.
  const remote = mirrors.remoteContextForRemotePath(cwd, hostId)
    ?? (session === undefined ? undefined : mirrors.remoteContextForSessionPath(session, cwd))
  if (remote === undefined) return undefined
  return { ...remote, remoteDirectory: true }
}

/**
 * Install the mirrored-Session routing over the host's subprocess service.
 *
 * @param ctx - host context whose `subprocess` service is patched.
 * @param mirrors - resolves a working directory to its remote workspace.
 * @param hosts - remote agent clients.
 * @returns a restorer that puts back exactly the properties it replaced.
 */
export function installRemoteSubprocess(
  ctx: Context,
  mirrors: RemoteMirrorService,
  hosts: RemoteHostsService,
): () => void {
  const service = ctx.get('subprocess') as unknown as SubprocessLike | undefined
  if (service === undefined) return () => {}

  const originalResolve = service.resolveExecutable.bind(service)
  const originalSpawn = service.spawn.bind(service)

  const resolveExecutable = async (command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal) => {
    // The signature carries no working directory, so this call cannot be
    // attributed to a mirrored workspace. Delegate: the returned path only
    // builds an argv, and `spawn` below decides whether that argv travels. The
    // remote side runs its own executable, so a local path here is harmless.
    return await originalResolve(command, env, signal)
  }

  /** Paths already reported as mirrored-but-unattributable, so one refresh warns once. */
  const reportedUnattributed = new Set<string>()

  const spawn = (spec: SubprocessSpawnSpec): SubprocessHandle => {
    // A cwd two real workspaces tie on throws from `contextOf` rather than
    // returning undefined: running the command locally would execute it against the
    // empty anchor and report "not a git repository", which reads as "this is not a
    // mirrored workspace" instead of "I could not tell which host".
    const context = contextOf(mirrors, spec.cwd, undefined, cwd => {
      if (reportedUnattributed.has(cwd)) return
      reportedUnattributed.add(cwd)
      ctx.logger?.warn(
        `dsh-waypoint: "${cwd}" is inside a mirrored workspace but no Session attributed it to a host; `
        + 'running it on this machine instead',
      )
    })
    if (context === undefined) {
      // Either the path is not mirrored at all, or a mirror encloses it and no host
      // could be attributed (reported above). The local provider is the remaining
      // answer: refusing would fail a path that may legitimately be a local
      // directory with the same absolute spelling.
      return originalSpawn(spec)
    }
    if (!hosts.supportsAgent(context.hostId, 'git.exec')) {
      throw new LocalError(
        'agent/unavailable',
        `remote agent for ${context.hostId} does not advertise git.exec; reinstall it`,
        { retryable: false, ui: { key: 'error.agentOutdated' } },
      )
    }
    const program = spec.argv[0]
    if (program === undefined || !GIT_BASENAMES.has(basename(program).toLowerCase())) {
      const message = `dsh-waypoint: refusing to run "${program ?? ''}" on ${context.hostId}; `
        + 'only git is routed to a mirrored workspace'
      ctx.logger?.warn(message)
      throw new LocalError('request/invalid', message, {
        retryable: false,
        details: { cwd: spec.cwd, program: program ?? null },
      })
    }
    return remoteHandle(hosts, context, spec)
  }

  return replaceMethods(service as unknown as object, { resolveExecutable, spawn })
}

/**
 * Dispatch one Git command to the agent and expose it as a settled handle.
 *
 * There is no live local process, so `done` settles when the round trip ends and
 * `waitForExit` resolves immediately. The collected readers serve the response
 * from whichever moment they are asked, so a consumer may read before or after
 * `done` settles — which is exactly the panel's pattern (`await child.done`,
 * then `child.collected.stdout.readFrom(0)`).
 *
 * @param hosts - remote agent clients.
 * @param context - the mirrored workspace the spec's `cwd` belongs to.
 * @param spec - the original spawn request.
 * @returns a handle whose outcome mirrors the remote exit code.
 */
function remoteHandle(
  hosts: RemoteHostsService,
  context: RemoteSpecContext,
  spec: SubprocessSpawnSpec,
): SubprocessHandle {
  const controller = new AbortController()
  const signal = spec.signal === undefined ? controller.signal : AbortSignal.any([spec.signal, controller.signal])
  const stdoutCap = maxBytesOf(spec.stdio.stdout)
  const stderrCap = maxBytesOf(spec.stdio.stderr)

  const env = forwardedEnv(spec.env)
  const request = {
    cwd: remoteDirectory(context, spec.cwd),
    args: spec.argv.slice(1),
    ...env === undefined ? {} : { env },
  }

  // One round trip serves both the outcome and the collected streams. Issuing
  // the command twice would double the remote work and could pair an exit code
  // with text that came from a different run.
  const payload: Promise<RemoteGitResult> = hosts.agentFor(context.hostId).gitExec(request, signal)

  const done: Promise<SubprocessOutcome> = payload.then(
    (result): SubprocessOutcome => result.exitCode === null
      ? { exitCode: null, signal: 'SIGKILL' }
      : { exitCode: result.exitCode, signal: null },
    (error: unknown): SubprocessOutcome => {
      // An aborted request is a terminated process from the caller's side, so
      // it settles rather than rejecting: the panel classifies causes itself.
      if (signal.aborted) return { exitCode: null, signal: 'SIGKILL' }
      throw error
    },
  )

  return {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    control: undefined,
    collected: collectedOf(payload, stdoutCap, stderrCap),
    done,
    terminate: () => { controller.abort() },
    waitForExit: () => Promise.resolve(true),
  }
}

/** Clamp a configured stream cap; a spec without one gets the agent's cap. */
function maxBytesOf(mode: unknown): number {
  if (typeof mode === 'object' && mode !== null && 'maxBytes' in mode) {
    const value = (mode as { maxBytes?: unknown }).maxBytes
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.min(Math.trunc(value), MAX_STREAM_BYTES)
    }
  }
  return MAX_STREAM_BYTES
}

/**
 * Build the collect-mode readers over one eventual result.
 *
 * The readers are synchronous by contract, so the text is served from a slot the
 * payload fills; a read before settlement sees whatever has arrived (nothing),
 * which is what an offset-based reader over an unfinished stream means. The
 * panel always awaits `done` first.
 *
 * A stream the agent truncated, or one longer than the requested cap, reports
 * `lossy` so the caller cannot mistake a tail for the whole output.
 */
function collectedOf(
  payload: Promise<RemoteGitResult>,
  stdoutCap: number,
  stderrCap: number,
): SubprocessCollectedOutputs {
  const state = { stdout: '', stderr: '', truncated: false }
  void payload.then(
    (result) => {
      state.stdout = result.stdout
      state.stderr = result.stderr
      state.truncated = result.truncated
    },
    () => {
      // A failed request leaves both streams empty; `done` reports the failure.
    },
  )
  const reader = (side: 'stdout' | 'stderr', cap: number) => ({
    readFrom(fromByte: number): SubprocessOutputRead {
      const whole = state[side]
      const text = limitTail(whole, cap)
      const lossy = state.truncated || text.length < whole.length
      if (fromByte >= text.length) return { text: '', nextOffset: text.length, lossy }
      return { text: text.slice(fromByte), nextOffset: text.length, lossy }
    },
  })
  return { stdout: reader('stdout', stdoutCap), stderr: reader('stderr', stderrCap) }
}

/** Keep the tail of a stream at a byte cap, matching collect-mode semantics. */
function limitTail(text: string, cap: number): string {
  if (cap <= 0 || text.length <= cap) return text
  return text.slice(text.length - cap)
}

/**
 * Map the spawn spec's working directory onto its remote spelling.
 *
 * Two forms arrive, and both name the same workspace:
 *
 * - a path below the local anchor (`inspectCheckout`'s first call, and every
 *   Session-relative query); everything below the anchor is relative and
 *   therefore identical in both namespaces, so only the prefix differs;
 * - a path already in the remote namespace, which `inspectCheckout` produced by
 *   canonicalizing Git's own output and then used for every later command.
 *
 * The second form is returned unchanged rather than joined onto the root, which
 * would duplicate the prefix (`/srv/project/srv/project`).
 * @param context - the mirrored workspace facts.
 * @param cwd - the local working directory from the spawn spec.
 * @returns an absolute POSIX path in the remote execution world.
 */
function remoteDirectory(context: RemoteSpecContext, cwd: string): string {
  const normalized = cwd.split('\\').join('/')
  if (context.remoteDirectory === true) return remotePath.resolve(normalized)
  const anchor = context.anchor.split('\\').join('/')
  if (normalized === anchor) return context.remoteRoot
  if (normalized.startsWith(`${anchor}/`)) {
    return remotePath.join(context.remoteRoot, normalized.slice(anchor.length + 1))
  }
  // Not under the anchor: the caller named a path the mirror does not own, so
  // hand it to the agent unchanged rather than inventing a mapping.
  return normalized
}

/** Forward only the environment entries the remote Git bridge accepts. */
function forwardedEnv(env: NodeJS.ProcessEnv | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined
  const forwarded: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (FORWARDED_ENV.test(key)) forwarded[key] = value
  }
  return Object.keys(forwarded).length === 0 ? undefined : forwarded
}
