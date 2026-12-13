/**
 * Remote-backed `ctx.fs` reads for the Forge panel.
 *
 * The Forge panel reads file contents through `ctx.fs` when it builds a file's
 * "new side": `local-diff.ts` resolves a path against the checkout root and
 * calls `readBytes`, and `inspectCheckout` canonicalizes Git's printed
 * top-level through `processPath(resolve(...))`. For a mirrored workspace every
 * one of those calls targets the empty local anchor, so the panel reports a
 * checkout whose files are all empty.
 *
 * This adapter answers exactly those reads from the remote agent and leaves
 * every write untouched.
 *
 * WHY ONLY READS
 * A mirrored Session's file tools execute on the remote host, not here; the
 * local service is called only by host-side readers (Forge, the change
 * recorder, the native file panel). Routing a local write would therefore be a
 * second, competing path to the same file, and nothing in this feature needs
 * one. Leaving the write methods alone keeps this adapter's blast radius to the
 * question it answers: "what is in this file right now on the remote?".
 *
 * WHY A SYNTHETIC TARGET KEY
 * `FsTarget.targetKey` is contractually opaque to consumers, so this module may
 * mint its own: a `wp-remote:` prefix plus the host id and remote path. Every
 * other method decodes that prefix to decide whether a target came from this
 * adapter, which is why no consumer ever has to parse it.
 *
 * The workspace tree and document preview read through `files.ts` instead: that
 * adapter replaces `workspaceFiles`, this one replaces `ctx.fs`. They share the
 * anchor-to-remote-root mapping by design; neither is a fallback for the other.
 *
 * @module dsh-waypoint/remote/fs
 */

import { posix as remotePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  FsError,
  FsTargetKey,
  FsVersion,
  type FsDirEntry,
  type FsInfo,
  type FsPathInfo,
  type FsTarget,
} from '@deepseek-ai/dsh-fs'
import { AGENT_PAGE_BYTES, type AgentCapability, type RemoteAgentClient, type RemoteFileStat } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { PathAttributionPort } from '../mirror/contracts.ts'
import { LocalError } from '../errors.ts'
import { classifyDirectory, isAnyAbsolute, isRemoteAbsolute, remoteRootContains } from '../mirror/anchor-path.ts'
import { attributeRemotePath, mirroredPathWorld } from '../mirror/path-owner.ts'
import { replaceMethods } from './install.ts'

/** Opcode prefix identifying a target this adapter minted. */
const REMOTE_TARGET_PREFIX = 'wp-remote:'

/** Largest single file this adapter will assemble from paged reads. */
const MAX_ASSEMBLED_BYTES = 32 * 1024 * 1024

/**
 * How many unmappable paths one install remembers having warned about.
 *
 * The set is for deduplication — a polling panel must not repeat the same line — not
 * for storage, so it needs a bound the panel's lifetime cannot outgrow. A path that
 * is permanently unmappable is one entry; a moving one is the runaway case this
 * caps.
 */
const REPORTED_MISS_LIMIT = 512

/** One decoded remote target. */
interface DecodedTarget {
  readonly hostId: string
  readonly remotePath: string
}

/** The mirrored workspace facts one routed path needs. */
type MirrorWorkspace = { readonly hostId: string; readonly remoteRoot: string; readonly anchor: string }

/**
 * Whether a remote path is inside (or is) one workspace's remote root.
 *
 * A bare prefix test would claim `/data/home/user00X` for `/data/home/user00`, so
 * the separator is part of the comparison.
 *
 * @param root - the workspace's remote root.
 * @param path - a remote absolute path.
 * @returns whether the path names a directory at or below the root.
 */
function wrapsRemoteRoot(root: string, path: string): boolean {
  return remoteRootContains(root, path)
}

/** Encode a target key the other methods can recognize. */
function encodeTarget(hostId: string, path: string): FsTarget {
  return {
    targetKey: FsTargetKey(`${REMOTE_TARGET_PREFIX}${encodeURIComponent(hostId)}:${path}`),
    displayPath: path,
  }
}

/**
 * Decode a target key, or return undefined for a target this adapter did not
 * mint. `undefined` is the routing decision: everything else delegates.
 * @param target - the caller's target.
 * @returns the host and remote path, when this adapter owns the target.
 */
function decodeTarget(target: FsTarget): DecodedTarget | undefined {
  const key = String(target.targetKey)
  if (!key.startsWith(REMOTE_TARGET_PREFIX)) return undefined
  const rest = key.slice(REMOTE_TARGET_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return undefined
  const hostId = decodeURIComponent(rest.slice(0, separator))
  const path = rest.slice(separator + 1)
  return isRemoteAbsolute(path) ? { hostId, remotePath: path } : undefined
}

/** The slice of `ctx.fs` this installer replaces. */
interface FileSystemLike {
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget>
  processPath(target: FsTarget): string
  stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>
  lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined>
  readText(target: FsTarget, signal?: AbortSignal): Promise<string>
  readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array>
  listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
}

/**
 * Install the remote read routing over the host's filesystem service.
 *
 * @param ctx - host context whose `fs` service is patched.
 * @param mirrors - resolves a path or working directory to its remote workspace.
 * @param hosts - remote agent clients.
 * @returns a restorer that puts back exactly the properties it replaced.
 */
export function installRemoteFileSystem(
  ctx: Context,
  mirrors: PathAttributionPort,
  hosts: RemoteHostsService,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const service = ctx.get('fs') as unknown as FileSystemLike | undefined
  if (service === undefined) return () => {}

  const original = {
    resolve: service.resolve.bind(service),
    processPath: service.processPath.bind(service),
    stat: service.stat.bind(service),
    lstat: service.lstat.bind(service),
    readText: service.readText.bind(service),
    readBytes: service.readBytes.bind(service),
    readByteRange: service.readByteRange.bind(service),
    listDir: service.listDir.bind(service),
  }

  /**
   * Report a path whose base is a mirrored workspace but which did not map.
   *
   * Returning `undefined` hands the call to the local service, which answers about
   * the empty anchor. That is right for a path belonging to no mirror and wrong for
   * one that does, so only the latter is reported. Once per path, because a polling
   * panel would otherwise repeat the same line forever.
   *
   * @param operation - the fs method that failed to map.
   * @param path - the caller's path.
   * @param cwd - the base it was resolved against, if any.
   * @param hostId - the host the caller had pinned down, when it had one.
   */
  const reportedMisses = new Set<string>()
  /**
   * Remote directories already reported as cut by the agent's entry cap.
   *
   * `FsDirEntry[]` cannot carry the flag, so the warning is the only channel. Once
   * per path keeps a re-listing panel from repeating the line every refresh, and
   * the set is capped at {@link REPORTED_MISS_LIMIT} for the same reason the miss
   * set below is: deduplication needs a bound the panel's lifetime cannot outgrow.
   */
  const reportedTruncations = new Set<string>()
  const noteUnmapped = (
    operation: string,
    path: string,
    cwd: string | undefined,
    hostId?: string,
  ): void => {
    const base = cwd === undefined || cwd === '' ? path : cwd
    const mirrored = mirrors.remoteFileContext(base) !== undefined || mirrors.ownsMirroredRemotePath(base)
    if (!mirrored) return
    // Length-prefixed, not `\0`-joined: a path can contain any byte but `/`, so a
    // separator-joined key lets `{ path: 'a\0b', base: 'c' }` and `{ path: 'a',
    // base: 'b\0c' }` collide and the second miss is never reported.
    const key = `${String(operation.length)}:${operation}`
      + `${String(path.length)}:${path}`
      + `${String(base.length)}:${base}`
    if (reportedMisses.has(key)) return
    reportedMisses.add(key)
    // Bounded for the same reason the attribution's set is: a panel left open on a
    // moving path would otherwise grow this for as long as it runs.
    if (reportedMisses.size > REPORTED_MISS_LIMIT) {
      const oldest = reportedMisses.values().next()
      if (!oldest.done) reportedMisses.delete(oldest.value)
    }
    ctx.logger?.warn(
      'dsh-waypoint: %s could not map "%s" (base "%s") in a mirrored workspace; served locally, which reads the empty anchor',
      operation,
      path,
      base,
    )
    mirrors.noteRoutingMiss?.({ operation, path, base, ...hostId === undefined ? {} : { hostId } })
  }

  /**
   * Resolve one remote path to the workspace that owns it, on a named host's behalf.
   *
   * The decision is `mirror/path-owner.ts`; this adapter supplies the two kinds of
   * provenance files have — the host that produced this string here
   * (`noteMintedRemotePath`) and the workspace whose anchor the caller resolved the
   * path against — and keeps the exits callers depend on.
   *
   * Falling back to the local service is never the answer for a tie: it would read
   * the empty anchor and let a caller treat "I could not tell which host" as "this
   * is not a mirrored path" — the reading that hid the Forge panel's changed-files
   * card behind a git command sent to the wrong machine.
   *
   * @param path - the remote absolute path.
   * @param operation - the fs method, for the routing-miss record.
   * @param base - the workspace the caller resolved this path against, when it had one.
   * @returns the owning workspace roots, or undefined when nothing claims it.
   * @throws `LocalError` when more than one host claims the path and no provenance
   *   settles it.
   */
  const remoteOwnerOf = (
    path: string,
    operation: string,
    base?: MirrorWorkspace,
  ): MirrorWorkspace | undefined => {
    // The caller resolved the path against this workspace, so its root is evidence
    // about the string even though it is not a minted path.
    const produced = base !== undefined && wrapsRemoteRoot(base.remoteRoot, path) ? base : undefined
    const outcome = attributeRemotePath(path, mirroredPathWorld(mirrors), {
      order: ['claims', 'session', 'provenance'],
      sessionId: mirrors.lastResolvedSession?.(),
      base: produced,
    })
    if (outcome.kind === 'owned') return outcome.workspace
    if (outcome.kind === 'tie') {
      const message = `dsh-waypoint: remote path "${path}" belongs to more than one mirrored host; refusing to guess`
      ctx.logger?.warn(message)
      mirrors.noteRoutingMiss?.({ operation, path, base: path })
      throw new LocalError('request/invalid', message, {
        retryable: false,
        details: { path },
      })
    }
    // A mirror encloses it but no host can be attributed: recorded as a routing miss
    // and left to the caller, the same way a path no mirror claims is, instead of
    // raising a multi-host error that would be false.
    if (outcome.enclosed) {
      mirrors.noteRoutingMiss?.({ operation, path, base: path })
    }
    return undefined
  }

  /**
   * Mint the remote spelling this adapter hands out.
   *
   * Every remote string the rest of the process sees comes from here, and this is
   * the only place that knows both the string and the host it belongs to. A later
   * `spawn` receives that same string as a `cwd` with no workspace attached, so the
   * pair has to outlive this call.
   */
  const target = (hostId: string, path: string): FsTarget => {
    mirrors.noteMintedRemotePath(path, hostId)
    return encodeTarget(hostId, path)
  }

  /**
   * Map one caller path to a remote target.
   *
   * Four shapes arrive here and they need different handling:
   *
   * 1. A relative path against a base in the *local* namespace — the anchor or a
   *    subdirectory of it. This is the common case: a Session's cwd is its
   *    anchor, and everything below it is the same relative path in both
   *    namespaces.
   * 2. A relative path against a base in the *remote* namespace. `localDiff`
   *    reads each changed file with `resolve(path, { cwd: root })`, and after
   *    `inspectCheckout` that root is the remote checkout; the file path stays
   *    relative to it.
   * 3. An absolute path in the local namespace (the anchor itself or below it).
   * 4. An absolute path in the remote namespace below the workspace root.
   *    `inspectCheckout` canonicalizes Git's printed `--show-toplevel`,
   *    `--git-common-dir` and `--git-dir`; they are already remote-absolute and
   *    lie in neither local namespace, so the stock resolver would claim them
   *    and `processPath` would hand the panel a local path that does not exist.
   *
   * Anything else returns `undefined`, and the caller delegates to the local
   * service — which is how a genuinely local Session keeps the stock behaviour.
   * The delegation is each method's decision, not this function's, because the
   * unmapped case also has to be reported (see `noteUnmapped`).
   */
  const remoteTargetOf = (path: string, cwd: string | undefined): FsTarget | undefined => {
    // The base's own workspace is the strongest provenance available: a path this
    // caller resolved against a directory inside a mirror belongs to that mirror.
    const baseCwd = cwd ?? ''
    const base = baseCwd === '' ? undefined : mirrors.remoteFileContext(baseCwd)
    // A relative path is only meaningful against a base, so the base decides
    // the namespace and the path is joined onto its remote spelling.
    if (!isAnyAbsolute(path)) {
      if (base !== undefined) {
        const classified = classifyDirectory(baseCwd, platform, mirrors)
        const at = classified.kind === 'anchor' ? classified.remotePath : base.remoteRoot
        return target(base.hostId, remotePath.resolve(at, path))
      }
      if (baseCwd === '') return undefined
      const remote = remoteOwnerOf(baseCwd, 'resolve')
      if (remote !== undefined) return target(remote.hostId, remotePath.resolve(baseCwd, path))
      return undefined
    }
    // One classification (`mirror/anchor-path.ts`): the anchor is matched before
    // the POSIX read, so a local anchor on a POSIX client translates instead of
    // being forwarded as if it were the host's own spelling.
    const classified = classifyDirectory(path, platform, mirrors)
    if (classified.kind === 'anchor') return target(classified.workspace.hostId, classified.remotePath)
    const remote = remoteOwnerOf(path, 'resolve', base)
    if (remote !== undefined) return target(remote.hostId, remotePath.resolve(path))
    return undefined
  }

  const resolve = async (path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> => {
    const target = remoteTargetOf(path, opts?.cwd)
    if (target !== undefined) return target
    noteUnmapped('resolve', path, opts?.cwd)
    return await original.resolve(path, opts)
  }

  const processPath = (target: FsTarget): string => {
    const decoded = decodeTarget(target)
    // Forge canonicalizes Git's printed top-level through this call, so a
    // remote target must resolve to its remote spelling — returning the local
    // anchor here would make every later path lookup disagree with Git.
    if (decoded !== undefined) return decoded.remotePath
    return original.processPath(target)
  }

  /**
   * Run one agent read, reporting an absent remote path as `FS_NOT_FOUND`.
   *
   * The agent answers a missing path with `workspace-file/not-found`, but Host
   * consumers branch on the *Filesystem* error code: the Forge panel reads an
   * optional `.gitattributes` inside `try/catch` and tolerates only
   * `FsError` + `FS_NOT_FOUND`. A raw protocol error therefore made a
   * repository without that file fail its entire diff.
   *
   * A directory answered to a *read* is the other protocol code that reaches a
   * caller now that `fileStat` reports a type instead of throwing. It becomes
   * `FS_NOT_REGULAR_FILE`, not `FS_NOT_FOUND`: the path exists, and telling a
   * reader it is absent sends them to check a path that is correct.
   *
   * @param read - the agent call.
   * @param remotePath - the path being read, for the message.
   * @returns the agent's result.
   * @throws `FsError` with `FS_NOT_FOUND` when the remote path is absent.
   */
  const reading = async <T>(read: () => Promise<T>, remotePath: string): Promise<T> => {
    try {
      return await read()
    } catch (error) {
      if (isRemoteNotFound(error)) {
        throw new FsError(`not found on the remote host: ${remotePath}`, 'FS_NOT_FOUND', { cause: error })
      }
      if (isRemoteNotRegularFile(error)) {
        throw new FsError(`not a regular file on the remote host: ${remotePath}`, 'FS_NOT_REGULAR_FILE', { cause: error })
      }
      throw error
    }
  }

  /**
   * Map one agent stat onto the filesystem contract's vocabulary.
   *
   * `FsInfo.type` and `FsPathInfo.type` use the same three names the wire now
   * carries, so this is a passthrough rather than a mapping. An agent older than
   * the `type` field reports none, and `file` is what this adapter has always
   * answered for it — inventing a directory out of silence would be worse.
   *
   * `probe` is the way out of that silence when the caller can afford it: a
   * listing succeeds exactly for a directory, so it separates the two cases an
   * old agent collapses into one. Only the two stat entry points pass one, and
   * only for an answer that carried no type at all — a stat that already names
   * the type never pays for it.
   */
  const statInfo = (result: RemoteFileStat, probed?: 'directory'): FsInfo => {
    const type = result.type ?? probed ?? 'file'
    return {
      version: FsVersion(result.version),
      type,
      // `size` is documented as the byte size of a *regular* file, so a
      // directory's `st_size` is deliberately not passed on.
      ...result.bytes === undefined ? {} : { size: result.bytes },
    }
  }

  /**
   * Ask whether one remote path is a directory, for an agent too old to say.
   *
   * A successful listing is the only evidence available: `file.list` answers a
   * directory and refuses a file, and the refusal is the ordinary
   * `workspace-file/not-regular-file` an old agent already produces for a read.
   * Any *other* failure is not evidence of anything, so it answers `undefined`
   * and the caller keeps the historical `file`.
   *
   * @param hostId - the host the path is on.
   * @param path - the remote absolute path.
   * @param signal - caller cancellation.
   * @returns `'directory'` when the path listed, otherwise undefined.
   */
  const probeDirectory = async (
    hostId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<'directory' | undefined> => {
    try {
      await agentFor(hosts, hostId, 'file.list').fileList(path, signal)
      return 'directory'
    } catch {
      return undefined
    }
  }

  const stat = async (target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> => {
    const decoded = decodeTarget(target)
    if (decoded === undefined) return await original.stat(target, signal)
    const result = await reading(() => agentFor(hosts, decoded.hostId, 'file.stat').fileStat(decoded.remotePath, signal), decoded.remotePath)
    // An agent older than the `type` field cannot say what this is, and answering
    // `file` for a directory makes a mount, a preview or a `.gitattributes` probe
    // take the wrong branch. One listing settles it; see `probeDirectory`.
    const probed = result.type === undefined
      ? await probeDirectory(decoded.hostId, decoded.remotePath, signal)
      : undefined
    return statInfo(result, probed)
  }

  const lstat = async (path: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> => {
    const target = remoteTargetOf(path, opts?.cwd)
    if (target === undefined) return await original.lstat(path, opts, signal)
    const decoded = decodeTarget(target) as DecodedTarget
    const result = await reading(() => agentFor(hosts, decoded.hostId, 'file.stat').fileStat(decoded.remotePath, signal), decoded.remotePath)
    // The agent's stat follows the final component, so it can never report
    // `symlink`; the three values it can report are a subset of `FsPathInfo`'s.
    const probed = result.type === undefined
      ? await probeDirectory(decoded.hostId, decoded.remotePath, signal)
      : undefined
    return statInfo(result, probed)
  }

  const readText = async (target: FsTarget, signal?: AbortSignal): Promise<string> => {
    const decoded = decodeTarget(target)
    if (decoded === undefined) return await original.readText(target, signal)
    // The agent's text read is line-paged, so read every page. `eof` is the
    // authority on termination; a page cap would silently truncate a file. A
    // budget that runs out refuses the read instead — the contract returns one
    // string with no truncation flag, and half a file reported as the whole of
    // it is the silent wrong answer this adapter must not give.
    const client = agentFor(hosts, decoded.hostId, 'file.read')
    const chunks: string[] = []
    let assembled = 0
    let offset = 1
    for (;;) {
      // Through `reading` so a directory or a missing path reaches the caller in
      // the Filesystem vocabulary it already branches on, exactly as the stat
      // above does.
      const page = await reading(() => client.fileRead(decoded.remotePath, offset, 2_000, signal), decoded.remotePath)
      if (page.lines === 0) break
      // `+ 1` for the `\n` the join inserts between chunks.
      assembled += Buffer.byteLength(page.text) + 1
      if (assembled > MAX_ASSEMBLED_BYTES) {
        throw new FsError(
          `remote text exceeds ${MAX_ASSEMBLED_BYTES} bytes, this adapter's assembly limit: ${decoded.remotePath}`,
          'FS_TOO_LARGE',
        )
      }
      chunks.push(page.text)
      if (page.eof) break
      offset += page.lines
    }
    return chunks.join('\n')
  }

  const readBytes = async (target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> => {
    const decoded = decodeTarget(target)
    if (decoded === undefined) return await original.readBytes(target, signal, maxBytes)
    const info = await reading(() => agentFor(hosts, decoded.hostId, 'file.stat').fileStat(decoded.remotePath, signal), decoded.remotePath)
    if (info.bytes !== undefined && info.bytes > maxBytes) {
      throw new FsError(
        `remote file exceeds ${maxBytes} bytes: ${decoded.remotePath}`,
        'FS_TOO_LARGE',
      )
    }
    // What the caller asked for, capped by the file itself. The agent's page
    // ceiling is `readWindow`'s business: clamping to one page here made the
    // paging loop run once and hand back a prefix of a larger file.
    const wanted = Math.min(maxBytes, info.bytes ?? maxBytes)
    if (wanted > MAX_ASSEMBLED_BYTES) {
      throw new FsError(
        `remote file exceeds ${MAX_ASSEMBLED_BYTES} bytes, this adapter's assembly limit: ${decoded.remotePath}`,
        'FS_TOO_LARGE',
      )
    }
    return await reading(() => readWindow(hosts, decoded, 0, wanted, signal), decoded.remotePath)
  }

  const readByteRange = async (
    target: FsTarget,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> => {
    const decoded = decodeTarget(target)
    if (decoded === undefined) return await original.readByteRange(target, range, signal)
    if (range.length > MAX_ASSEMBLED_BYTES) {
      throw new FsError(
        `remote range of ${range.length} bytes exceeds this adapter's assembly limit of ${MAX_ASSEMBLED_BYTES}: ${decoded.remotePath}`,
        'FS_TOO_LARGE',
      )
    }
    return await reading(() => readWindow(hosts, decoded, range.offset, range.length, signal), decoded.remotePath)
  }

  const listDir = async (target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> => {
    const decoded = decodeTarget(target)
    if (decoded === undefined) return await original.listDir(target, signal)
    const listing = await agentFor(hosts, decoded.hostId, 'file.list').fileList(decoded.remotePath, signal)
    // `FsDirEntry[]` is DSH's type and has no field for the flag, so the one place a
    // consumer could learn that a directory was cut is this log. Dropping it silently
    // is what makes a >2,000-file checkout look like a complete checkout with fewer
    // files: the Forge panel and the sidebar tree both read a listing that is short
    // and neither says so. Once per path, like `noteUnmapped`, because the panel
    // re-lists on every refresh.
    if (listing.truncated && !reportedTruncations.has(decoded.remotePath)) {
      reportedTruncations.add(decoded.remotePath)
      // Bounded for the same reason `reportedMisses` is, and it was not: a panel
      // left open on a moving directory added one entry per path it ever listed,
      // for as long as the process ran. The set is for deduplication, not storage,
      // so a bound the panel's lifetime cannot outgrow is the whole requirement.
      if (reportedTruncations.size > REPORTED_MISS_LIMIT) {
        const oldest = reportedTruncations.values().next()
        if (!oldest.done) reportedTruncations.delete(oldest.value)
      }
      ctx.logger?.warn(
        'dsh-waypoint: listing %s on %s stopped at %s entries (the remote agent\'s cap); the callers of ctx.fs.listDir cannot tell a cut listing from a complete one',
        decoded.remotePath,
        decoded.hostId,
        String(listing.entries.length),
      )
    }
    return listing.entries.map(entry => ({
      name: entry.name,
      type: entry.type,
      target: encodeTarget(decoded.hostId, remotePath.join(decoded.remotePath, entry.name)),
      ...entry.size === undefined ? {} : { size: entry.size },
    }))
  }

  return replaceMethods(service as unknown as object, {
    resolve, processPath, stat, lstat, readText, readBytes, readByteRange, listDir,
  })
}

/**
 * Read one byte window, paging under the agent's per-request ceiling.
 * @param hosts - remote agent clients.
 * @param decoded - host and remote path.
 * @param offset - first byte.
 * @param length - maximum bytes.
 * @param signal - cancels every page.
 * @returns the bytes.
 */
async function readWindow(
  hosts: RemoteHostsService,
  decoded: DecodedTarget,
  offset: number,
  length: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const client = agentFor(hosts, decoded.hostId, 'file.bytes')
  const chunks: Buffer[] = []
  let cursor = offset
  // A backstop only: both callers refuse a length above the limit before they
  // get here, so this clamp is no longer the single thing standing between a
  // caller and an oversized assembly.
  let remaining = Math.min(length, MAX_ASSEMBLED_BYTES)
  while (remaining > 0) {
    const page = await client.fileBytes(decoded.remotePath, cursor, Math.min(remaining, AGENT_PAGE_BYTES), signal)
    const bytes = Buffer.from(page.data, 'base64')
    chunks.push(bytes)
    cursor += bytes.length
    remaining -= bytes.length
    if (page.eof || bytes.length === 0) break
  }
  return Buffer.concat(chunks)
}

/**
 * Whether an agent failure means the remote path does not exist.
 *
 * The protocol reports this as `workspace-file/not-found`; the Filesystem
 * contract reports it as `FS_NOT_FOUND`. Consumers only understand the latter,
 * so the two are bridged here.
 * @param error - the value the agent call rejected with.
 * @returns whether the remote path was absent.
 */
function isRemoteNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'workspace-file/not-found' || code === 'FS_NOT_FOUND'
}

/**
 * Whether an agent failure means the remote path is not a regular file.
 *
 * The agent raises this for a read of a directory or a special file. It is a
 * distinct answer from absence, so it is bridged to the distinct code rather
 * than folded into `FS_NOT_FOUND`.
 * @param error - the value the agent call rejected with.
 * @returns whether the remote path is not a regular file.
 */
function isRemoteNotRegularFile(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { code?: unknown }).code === 'workspace-file/not-regular-file'
}

/**
 * Resolve an agent client or fail with a visible "Reinstall" instruction.
 *
 * Throws `FsError` with `FS_IO_ERROR`, the error type every method in this
 * adapter already returns to `ctx.fs` callers. `files.ts` has the same helper
 * for the `workspaceFiles` surface and throws a `LocalError` there instead.
 */
function agentFor(hosts: RemoteHostsService, hostId: string, capability: AgentCapability): RemoteAgentClient {
  if (!hosts.supportsAgent(hostId, capability)) {
    throw new FsError(
      `remote agent for ${hostId} does not advertise ${capability}; reinstall it`,
      'FS_IO_ERROR',
    )
  }
  return hosts.agentFor(hostId)
}
