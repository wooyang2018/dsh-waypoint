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
 * funnels every command into `spawn` — after a single `resolveExecutable` call
 * whose result only builds that argv, and which therefore needs no replacement.
 * No UI code is involved and the panel's own logic keeps running unchanged.
 *
 * WHY A GIT-ONLY NARROWNESS
 * `spawn` here does not become a general remote exec. A spec whose `cwd` names a
 * mirrored workspace is refused unless `argv[0]` is Git, and the remote agent
 * further narrows Git to the subcommands rc5 Forge and the change recorder issue
 * (including staging, restoring and reindex). Both refusals are deliberate: this
 * adapter exists for the Git panel, and a wider surface would be a much larger
 * change than the panel needs.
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
import { AGENT_STREAM_BYTES, type RemoteGitResult } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { PathAttributionPort } from '../mirror/contracts.ts'
import { LocalError } from '../errors.ts'
import { attributeRemotePath, mirroredPathWorld } from '../mirror/path-owner.ts'
import { classifyDirectory, toPosix } from '../mirror/anchor-path.ts'
import { installReplacements } from './install.ts'
import { REQUIRED_SUBPROCESS_METHODS, SUBPROCESS_SIGNATURES } from './patch-contract.ts'

/** Environment entries forwarded to the remote Git process. */
const FORWARDED_ENV = /^(GIT_|LC_ALL$)/

/** Executable names this adapter is willing to run remotely. */
const GIT_BASENAMES: ReadonlySet<string> = new Set(['git', 'git.exe'])

/** What a deadline kill reads as, once the wire said `timedOut`. */
const TIMEOUT_DIAGNOSTIC = 'dsh-waypoint: the remote git command timed out and was killed on the host'

/**
 * Cap on remote paths remembered as "already warned about".
 *
 * One panel refresh produces on the order of twenty paths and a Session sees a
 * handful of checkouts, so the cap guards against a runaway producer rather than a
 * real bound. The oldest entry goes first, because that is the least recent work:
 * an old path that reappears then earns one more warning, which is the behaviour a
 * warning should have — a permanent suppression set would hide a routing problem
 * that came back.
 */
const REPORTED_UNATTRIBUTABLE_LIMIT = 256

/** The slice of `ctx.subprocess` this installer replaces. */
interface SubprocessLike {
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

/**
 * What one routed spawn needs: the host that runs it, and the directory to run in.
 *
 * One directory string, already in the remote world's spelling. The panel arrives
 * with either name for the same workspace — the local anchor at first, and the
 * remote absolute path once `inspectCheckout` has canonicalized Git's output — and
 * deciding which is this module's job, not the handle's.
 */
interface RoutedSpec {
  readonly hostId: string
  /** Absolute POSIX directory in that host's execution world. */
  readonly directory: string
}

/**
 * Resolve a working directory to the host and remote directory that should run it.
 *
 * Both namespaces are accepted because the panel uses both: `cwd` below the anchor
 * for a Session, and the remote absolute path once `inspectCheckout` has run.
 * Looking up only the anchor would send the second form to the local provider,
 * which finds no repository at a POSIX path and reports "not a checkout".
 *
 * A remote path does not name a host on its own: two hosts can serve the same
 * directory, and an `ungrouped` workspace rooted at a home directory encloses every
 * project below it. `hostForRemotePathOnBehalfOf` applies the layered rule
 * (`mirror/path-owner.ts`), and `mintedContextForPath` supplies the
 * evidence when the string cannot: the one host that produced this exact path in
 * this process. What remains, if anything, is a genuine tie — refused rather than
 * routed somewhere plausible, because guessing sends Git to a host with no such
 * directory, which Git reports as `spawn ENOENT`, and the panel then hides the
 * changed-files card. A path no host can be attributed to is served locally and
 * reported through `onUnattributed`; the same absolute string may name a local
 * directory, and refusing would fail that reading.
 *
 * @param mirrors - the mirror registry.
 * @param cwd - the spawn spec's working directory.
 * @param platform - the client whose path spellings this decides between; injected so
 *   the POSIX arm is provable from a Windows development machine.
 * @param onUnattributed - reports a mirrored path that no host could be attributed to.
 * @returns the host and its directory, or undefined for a local path.
 * @throws `LocalError` when a remote path is claimed by more than one real
 *   workspace and nothing else settles it.
 */
function contextOf(
  mirrors: PathAttributionPort,
  cwd: string,
  platform: NodeJS.Platform,
  /**
   * Called when a *mirrored* path cannot be attributed to a host.
   *
   * The caller serves it locally, because a client and a remote can share an
   * absolute layout and refusing would fail a path that may legitimately be local.
   * Reporting it is what keeps that fallback from being silent.
   */
  onUnattributed?: (cwd: string) => void,
): RoutedSpec | undefined {
  // One classification (`mirror/anchor-path.ts`): a local anchor is matched before
  // the POSIX read, so a `cwd` this machine names still runs in the host's world.
  const classified = classifyDirectory(cwd, platform, mirrors)
  if (classified.kind === 'anchor') {
    return { hostId: classified.workspace.hostId, directory: classified.remotePath }
  }
  // A relative or local-only spelling cannot name a directory on a host.
  if (classified.kind === 'unknown') return undefined
  const outcome = attributeRemotePath(classified.path, mirroredPathWorld(mirrors), {
    order: ['claims', 'session', 'provenance'],
    sessionId: mirrors.lastResolvedSession(),
  })
  if (outcome.kind === 'owned') {
    // The host is settled, and the directory is the path itself: the agent runs
    // exactly where the string already points.
    return { hostId: outcome.workspace.hostId, directory: remotePath.resolve(toPosix(cwd)) }
  }
  if (outcome.kind === 'tie') {
    // Only a genuine tie is refused: two real workspaces on different hosts, which
    // nothing settled. A path no real workspace names is not a tie, and reporting it
    // as one named hosts that were not in conflict.
    throw new LocalError(
      'request/invalid',
      `dsh-waypoint: could not run git in "${cwd}": more than one mirrored host serves that directory`,
      { retryable: false, details: { cwd } },
    )
  }
  // A mirror encloses it but no host can be attributed. Local execution is the only
  // answer that cannot be wrong for *both* readings of the path — the same absolute
  // string may be a local directory — so it is served locally and reported.
  if (outcome.enclosed) onUnattributed?.(cwd)
  return undefined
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
  mirrors: PathAttributionPort,
  hosts: RemoteHostsService,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const service = ctx.get('subprocess') as unknown as SubprocessLike | undefined
  if (service === undefined) return () => {}

  const originalSpawn = service.spawn.bind(service)

  /** Paths already reported as mirrored-but-unattributable, so one refresh warns once. */
  const reportedUnattributed = new Set<string>()

  const spawn = (spec: SubprocessSpawnSpec): SubprocessHandle => {
    // A cwd two real workspaces tie on throws from `contextOf` rather than
    // returning undefined: running the command locally would execute it against the
    // empty anchor and report "not a git repository", which reads as "this is not a
    // mirrored workspace" instead of "I could not tell which host".
    const context = contextOf(mirrors, spec.cwd, platform, cwd => {
      if (reportedUnattributed.has(cwd)) return
      // Re-inserting moves the entry to the newest position, so the eviction below
      // keeps discarding the least recently reported path.
      reportedUnattributed.delete(cwd)
      reportedUnattributed.add(cwd)
      if (reportedUnattributed.size > REPORTED_UNATTRIBUTABLE_LIMIT) {
        const oldest = reportedUnattributed.values().next()
        if (!oldest.done) reportedUnattributed.delete(oldest.value)
      }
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

  return installReplacements(
    service as unknown as object,
    { spawn },
    SUBPROCESS_SIGNATURES,
    REQUIRED_SUBPROCESS_METHODS,
  )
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
 * @param context - the host and directory the spec was routed to.
 * @param spec - the original spawn request.
 * @returns a handle whose outcome mirrors the remote exit code.
 */
function remoteHandle(
  hosts: RemoteHostsService,
  context: RoutedSpec,
  spec: SubprocessSpawnSpec,
): SubprocessHandle {
  const controller = new AbortController()
  const signal = spec.signal === undefined ? controller.signal : AbortSignal.any([spec.signal, controller.signal])
  const stdoutCap = maxBytesOf(spec.stdio.stdout)
  const stderrCap = maxBytesOf(spec.stdio.stderr)

  const env = forwardedEnv(spec.env)
  const request = {
    cwd: context.directory,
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
      return Math.min(Math.trunc(value), AGENT_STREAM_BYTES)
    }
  }
  return AGENT_STREAM_BYTES
}

/**
 * Build the collect-mode readers over one eventual result.
 *
 * The readers are synchronous by contract, so the text is served from a slot the
 * payload fills; a read before settlement sees whatever has arrived (nothing), which
 * is what an offset-based reader over an unfinished stream means. The panel always
 * awaits `done` first — but *relying* on that is not the same as it being visible, and
 * the difference is invisible to the caller: an unsettled read answering
 * `{ text: '', nextOffset: 0, lossy: false }` is byte-for-byte what a command that
 * ran and produced nothing answers. A caller that read too early would have no way
 * to tell "no output yet" from "no output".
 *
 * `lossy` is that channel, and it is the honest one: the contract already gives it the
 * meaning "this value is not the whole stream", which is exactly what an unsettled
 * read is. Reporting it costs a caller that reads early nothing — it falls back to the
 * same path a truncated stream takes — and it turns a silent emptiness into a flag.
 *
 * Offsets are **bytes**, which is what the `SubprocessOutputReader` contract
 * says: `fromByte` is a whole-stream byte coordinate and `nextOffset` continues
 * from it. The streams are therefore held as `Buffer`s and sliced with
 * `subarray`; a `String#slice` offset would land in the wrong place as soon as
 * the output carries a non-ASCII path or a `core.quotePath=false` diff.
 *
 * A stream the agent truncated, or one longer than the requested cap, reports
 * `lossy` so the caller cannot mistake a tail for the whole output.
 */
function collectedOf(
  payload: Promise<RemoteGitResult>,
  stdoutCap: number,
  stderrCap: number,
): SubprocessCollectedOutputs {
  const state = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: false, settled: false }
  void payload.then(
    (result) => {
      state.stdout = Buffer.from(result.stdout, 'utf8')
      state.stderr = Buffer.from(
        // `SubprocessOutcome` has no field for a cause, so a deadline kill says
        // so where a reader of the collected streams will see it.
        result.timedOut
          ? `${result.stderr}${result.stderr === '' || result.stderr.endsWith('\n') ? '' : '\n'}`
            + `${TIMEOUT_DIAGNOSTIC}\n`
          : result.stderr,
        'utf8',
      )
      state.truncated = result.truncated
      state.settled = true
    },
    () => {
      // A failed request leaves both streams empty; `done` reports the failure.
      // The flag still flips: the emptiness is now final rather than pending.
      state.settled = true
    },
  )
  const reader = (side: 'stdout' | 'stderr', cap: number) => ({
    readFrom(fromByte: number): SubprocessOutputRead {
      const whole = state[side]
      const tail = limitTail(whole, cap)
      // An unsettled read is reported lossy for the reason in the doc comment above:
      // the emptiness is not yet a fact about the command.
      const lossy = !state.settled || state.truncated || tail.length < whole.length
      if (fromByte >= tail.length) return { text: '', nextOffset: tail.length, lossy }
      return { text: tail.subarray(fromByte).toString('utf8'), nextOffset: tail.length, lossy }
    },
  })
  return { stdout: reader('stdout', stdoutCap), stderr: reader('stderr', stderrCap) }
}

/** Keep the tail of a stream at a byte cap, matching collect-mode semantics. */
function limitTail(bytes: Buffer, cap: number): Buffer {
  if (cap <= 0 || bytes.length <= cap) return bytes
  return bytes.subarray(bytes.length - cap)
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
