/**
 * Remote-backed `workspaceFiles` for native workspace trees and file previews.
 *
 * Mirrored workspaces have a local anchor path. The stock workspace-files
 * service would read that empty anchor; this adapter maps the anchor prefix to
 * the remote workspace root and serves every operation from the remote agent
 * over the existing SSH tunnel.
 *
 * WHY THIS ONE LAYER IS ENOUGH (and a client-side proxy is not needed):
 * the Host's Typert Gateway resolves a Remote method *per call*, not once at
 * mount time. `prepareInvocation` does
 *
 *     const method = Reflect.get(callReceiver, implementation)
 *     if (typeof method !== 'function') throw 'gateway/method-unavailable'
 *
 * and `invokePrepared` then does `Reflect.apply(prepared.method, receiver, args)`.
 * The receiver is the service instance, and every method installed below is an
 * own property of that instance, so a replacement here shadows the prototype
 * implementation for every caller: the browser's generated Remote methods, the
 * native sidebar tree, and the document preview alike. No browser-side proxy can
 * observe or change that resolution, so adding one only creates a second
 * interception point — and a wrong one: a client proxy that forwards the wire
 * JSON hands `readBytes` callers a base64 *string* where
 * `WorkspaceFileBytes.data` is contractually a `Uint8Array`. Leaving the call on
 * the generated path lets Typert's codec encode the real Buffer this module
 * returns.
 *
 * The Forge panel's `ctx.fs` reads are a sibling adapter in `fs.ts`: same mirror
 * and same tunnel, but a different Host service. It answers the file's "new side"
 * and deliberately leaves writes untouched, so the two do not overlap.
 *
 * @module dsh-waypoint/remote/files
 */

import * as localPath from 'node:path'
import * as remotePath from 'node:path/posix'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import type {
  WorkspaceByteReadOptions,
  WorkspaceDirectoryListing,
  WorkspaceFileBytes,
  WorkspaceFileRange,
  WorkspaceFileStat,
  WorkspaceFileText,
  WorkspaceFileWatchFrame,
} from '@deepseek-ai/dsh-api-workspace-files'
import {
  AGENT_PAGE_BYTES,
  type AgentCapability,
  type RemoteAgentClient,
  type RemoteFileSearchRequest,
  type RemoteFileSearchResult,
} from '@dsh-waypoint/protocol'
import { LocalError } from '../errors.ts'
import { MAX_LISTED_ENTRIES } from '../limits.ts'
import type { RemoteHostsService } from '../service.ts'
import type { PathAttributionPort } from '../mirror/contracts.ts'
import { classifyDirectory, isAnyAbsolute } from '../mirror/anchor-path.ts'
import {
  resolveClassifiedFileTarget,
  type ClassifiedPathNamespace,
  type PathApi,
  type RemoteFileTarget,
} from './remote-path.ts'
import { installReplacements } from './install.ts'
import { WORKSPACE_FILE_METHOD_SIGNATURES } from './patch-contract.ts'

/** rc5 `WorkspaceFiles.Config.maxLines` default. */
const DEFAULT_READ_LINES = 5_000

/** Largest line window one remote `fileRead` request accepts. */
const READ_PAGE_LINES = 2_000

/** rc5 `WorkspaceFiles.Config.maxBytes` default, used when a range names no length. */
const DEFAULT_BYTE_WINDOW = 2 * 1024 * 1024

/** rc5 `WorkspaceFiles.Config.maxFileBytes` default for a complete-file read. */
const MAX_COMPLETE_BYTES = 32 * 1024 * 1024

/** The two path namespaces one mirrored-workspace path is resolved in. */
export interface RemotePathNamespaces {
  /** Syntax of the local anchor: the machine the sidebar runs on. */
  readonly localPath: PathApi
  /** Syntax of the remote root, which is always POSIX. */
  readonly remotePath: PathApi
}

/**
 * The namespaces a production install resolves against.
 *
 * Named rather than inlined so the default is visible at the signature: this is
 * the real machine, and a caller that passes something else is stating which
 * machine's spellings it wants the adapter to decide on.
 */
const PLATFORM_PATH_NAMESPACES: RemotePathNamespaces = { localPath, remotePath }

/**
 * Install the adapter over the host's workspace-files service.
 *
 * @param ctx - host context that owns the service being replaced.
 * @param mirrors - resolves a workspace root to the mirror that owns it.
 * @param hosts - remote agent clients.
 * @param paths - path namespaces to decide in; defaults to this machine's.
 * @param platform - the machine whose spellings a path is classified against;
 *   defaults to this one. Passed explicitly for the same reason every other
 *   adapter takes it: "is this spelling absolute here" has two answers, and only
 *   the caller knows which machine it is asking about.
 * @returns a restorer that puts each method back the way it was found. Calling
 * it twice is safe and idempotent: the second call is a no-op.
 */
export function installRemoteWorkspaceFiles(
  ctx: Context,
  mirrors: PathAttributionPort,
  hosts: RemoteHostsService,
  paths: RemotePathNamespaces = PLATFORM_PATH_NAMESPACES,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const service = ctx.get('workspaceFiles') as unknown as WorkspaceFilesLike | undefined
  if (service === undefined) return () => {}

  const originalRead = service.read.bind(service)
  const originalReadBytes = service.readBytes.bind(service)
  const originalStat = service.stat.bind(service)
  const originalList = service.list.bind(service)
  const originalChanges = service.changes.bind(service)
  const originalSearch = service.search.bind(service)
  // Each implementation is typed from the service contract, which is what keeps
  // the parameter shapes after the assignment is replaced by a local.
  const read: WorkspaceFilesLike['read'] = async (scope, path, range, signal) => {
    const target = targetOf(mirrors, paths, platform, scope.workspaceRoot, path)
    if (target === undefined) return originalRead(scope, path, range, signal)
    const offset = range.offset ?? 1
    const limit = range.limit ?? DEFAULT_READ_LINES
    if (!Number.isSafeInteger(offset) || offset < 1) {
      throw new LocalError('request/invalid', 'read offset must be a safe integer of at least 1')
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_READ_LINES) {
      throw new LocalError('request/invalid', `read limit must be between 1 and ${String(DEFAULT_READ_LINES)}`)
    }
    const client = agentFor(hosts, target.hostId, 'file.read')
    let cursor = offset
    let remaining = limit
    let lines = 0
    let text = ''
    let eof = false
    let first: Awaited<ReturnType<typeof client.fileRead>> | undefined
    while (remaining > 0) {
      const page = await client.fileRead(target.remotePath, cursor, Math.min(remaining, READ_PAGE_LINES), signal)
      first ??= page
      if (page.lines === 0) {
        eof = page.eof
        break
      }
      if (lines > 0) text += '\n'
      text += page.text
      lines += page.lines
      remaining -= page.lines
      cursor += page.lines
      if (page.eof) {
        eof = true
        break
      }
      if (remaining === 0) break
    }
    return {
      ...(first as NonNullable<typeof first>),
      absolutePath: target.localPath,
      offset,
      lines,
      text,
      eof,
    }
  }

  const readBytes: WorkspaceFilesLike['readBytes'] = async (scope, path, options, signal) => {
    let target = targetOf(mirrors, paths, platform, scope.workspaceRoot, path)
    if (target === undefined) return originalReadBytes(scope, path, options, signal)
    if (options.baseFile !== undefined) {
      const relative = path.replace(/\\/g, '/')
      if (relative.length === 0 || isAnyAbsolute(relative) || /^[a-z][a-z\d+.-]*:/iu.test(relative) || relative.includes('\0')) {
        throw new LocalError('request/invalid', 'path must be relative when baseFile is provided')
      }
      const base = targetOf(mirrors, paths, platform, scope.workspaceRoot, options.baseFile)
      if (base === undefined) return originalReadBytes(scope, path, options, signal)
      const client = agentFor(hosts, base.hostId, 'file.stat')
      const baseInfo = await client.fileStat(base.remotePath, signal)
      if (baseInfo.type !== 'file') {
        throw new LocalError('workspace-file/not-regular-file', `not a regular file: ${base.remotePath}`, {
          retryable: false,
          details: { path: path, kind: baseInfo.type ?? 'other' },
        })
      }
      const resolvedRemote = remotePath.resolve(remotePath.dirname(base.remotePath), relative)
      const localSegments = relative.split('/')
      target = {
        hostId: base.hostId,
        remotePath: resolvedRemote,
        localPath: localPath.resolve(localPath.dirname(base.localPath), ...localSegments),
        relativePath: '',
        workspaceRoot: base.workspaceRoot,
      }
    }
    const client = agentFor(hosts, target.hostId, 'file.bytes')
    const chunks: Buffer[] = []
    let cursor = 0
    let remaining: number
    let complete = options.range === undefined
    if (complete) {
      const info = await agentFor(hosts, target.hostId, 'file.stat').fileStat(target.remotePath, signal)
      if (info.type !== 'file') {
        throw new LocalError('workspace-file/not-regular-file', `not a regular file: ${target.remotePath}`, {
          retryable: false,
          details: { path, kind: info.type ?? 'other' },
        })
      }
      if (info.bytes !== undefined && info.bytes > MAX_COMPLETE_BYTES) {
        throw new LocalError('workspace-file/too-large', `"${target.remotePath}" exceeds the ${String(MAX_COMPLETE_BYTES)} byte cap`, {
          retryable: false,
          details: { path: target.localPath, limit: MAX_COMPLETE_BYTES },
        })
      }
      remaining = info.bytes ?? Number.POSITIVE_INFINITY
    } else {
      const range = options.range as NonNullable<WorkspaceByteReadOptions['range']>
      cursor = range.offset ?? 0
      remaining = range.length ?? DEFAULT_BYTE_WINDOW
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        throw new LocalError('request/invalid', 'byte range offset must be a safe integer of at least 0')
      }
      if (!Number.isSafeInteger(remaining) || remaining < 1) {
        throw new LocalError('request/invalid', 'byte range length must be a safe integer of at least 1')
      }
    }
    let first: Awaited<ReturnType<typeof client.fileBytes>> | undefined
    let eof = false
    let total = 0
    while (remaining > 0 || first === undefined) {
      const step = remaining > 0 ? Math.min(AGENT_PAGE_BYTES, remaining) : 1
      const page = await client.fileBytes(target.remotePath, cursor, step, signal)
      first ??= page
      const bytes = Buffer.from(page.data, 'base64')
      if (total + bytes.length > MAX_COMPLETE_BYTES) {
        throw new LocalError('workspace-file/too-large', `"${target.remotePath}" exceeds the ${String(MAX_COMPLETE_BYTES)} byte cap`, {
          retryable: false,
          details: { path: target.localPath, limit: MAX_COMPLETE_BYTES },
        })
      }
      chunks.push(bytes)
      total += bytes.length
      cursor += bytes.length
      remaining -= bytes.length
      if (page.eof || bytes.length === 0) {
        eof = page.eof || complete
        break
      }
      if (complete && first?.bytes !== undefined && total >= first.bytes) {
        eof = true
        break
      }
    }
    const result = first as NonNullable<typeof first>
    return {
      ...result,
      absolutePath: target.localPath,
      offset: options.range?.offset ?? 0,
      data: Buffer.concat(chunks),
      eof: complete ? true : eof,
    }
  }

  const stat: WorkspaceFilesLike['stat'] = async (scope, path, signal) => {
    const target = targetOf(mirrors, paths, platform, scope.workspaceRoot, path)
    if (target === undefined) return originalStat(scope, path, signal)
    const result = await agentFor(hosts, target.hostId, 'file.stat').fileStat(target.remotePath, signal)
    return { ...result, absolutePath: target.localPath }
  }

  const list: WorkspaceFilesLike['list'] = async (scope, path, signal) => {
    const target = targetOf(mirrors, paths, platform, scope.workspaceRoot, path)
    if (target === undefined) return originalList(scope, path, signal)
    const result = await agentFor(hosts, target.hostId, 'file.list').fileList(target.remotePath, signal)
    // The agent already capped `entries` and told us so. Re-slicing here was both
    // redundant and lossy: it re-applied a second, hard-coded cap of the same value,
    // so the two could drift apart silently, and it kept the flag only because the
    // spread happened to carry it. The cap lives in `limits.ts` now, and the flag is
    // what the panel reads to say "there are more".
    return { ...result, path: target.relativePath, entries: result.entries.slice(0, MAX_LISTED_ENTRIES) }
  }

  const changes: WorkspaceFilesLike['changes'] = (scope, path, signal) => {
    const target = targetOf(mirrors, paths, platform, scope.workspaceRoot, path)
    if (target === undefined) return originalChanges(scope, path, signal)
    return watchAgent(agentFor(hosts, target.hostId, 'file.watch'), target, signal, ctx.logger)
  }

  // Search is the one operation the panel asks for that the stock service would
  // answer from the local anchor, so without this a mirrored workspace always
  // reports "no results". Its result paths are workspace-relative, which is the
  // same namespace `list` uses, so nothing needs mapping on the way out.
  //
  // The agent receives an absolute root rather than a Session identity: it holds
  // no mirror state, and a request carrying only a query would let it search
  // whatever directory it happened to default to.
  const search: WorkspaceFilesLike['search'] = async (scope, request, signal) => {
    const target = targetOf(mirrors, paths, platform, scope.workspaceRoot, '')
    if (target === undefined) return originalSearch(scope, request, signal)
    return agentFor(hosts, target.hostId, 'file.search').fileSearch(
      { ...request, path: target.remotePath },
      signal,
    ).catch((error: unknown) => {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'directory/unreadable'
        || code === 'workspace-file/not-found'
        || code === 'workspace-file/not-directory'
        || code === 'workspace-file/outside-workspace'
        || code === 'workspace-file/search-failed'
        || code === 'request/invalid') {
        throw new LocalError(code, error instanceof Error ? error.message : String(error), {
          retryable: false,
          cause: error,
        })
      }
      throw error
    })
  }

  return installReplacements(
    service as unknown as object,
    { read, readBytes, stat, list, changes, search },
    WORKSPACE_FILE_METHOD_SIGNATURES,
  )
}

interface WorkspaceFilesLike {
  read(scope: { workspaceRoot: string }, path: string, range: WorkspaceFileRange, signal: AbortSignal): Promise<WorkspaceFileText>
  readBytes(scope: { workspaceRoot: string }, path: string, options: WorkspaceByteReadOptions, signal: AbortSignal): Promise<WorkspaceFileBytes>
  stat(scope: { workspaceRoot: string }, path: string, signal: AbortSignal): Promise<WorkspaceFileStat>
  list(scope: { workspaceRoot: string }, path: string, signal: AbortSignal): Promise<WorkspaceDirectoryListing>
  changes(scope: { workspaceRoot: string }, path: string, signal: AbortSignal): AsyncIterable<WorkspaceFileWatchFrame>
  search(
    scope: { workspaceRoot: string },
    request: RemoteFileSearchRequest,
    signal: AbortSignal,
  ): Promise<RemoteFileSearchResult>
}

/**
 * Resolve the agent client or fail with a visible "Reinstall" instruction.
 *
 * Throws `LocalError` with the `error.agentOutdated` copy, which the panel renders
 * as an instruction rather than a stack. `fs.ts` has the `ctx.fs` twin of this
 * helper and throws `FsError` instead.
 */
function agentFor(hosts: RemoteHostsService, hostId: string, capability: AgentCapability): RemoteAgentClient {
  if (!hosts.supportsAgent(hostId, capability)) {
    throw new LocalError(
      'agent/unavailable',
      `remote agent does not advertise ${capability}; reinstall it`,
      { retryable: false, ui: { key: 'error.agentOutdated' } },
    )
  }
  return hosts.agentFor(hostId)
}

/**
 * Decide where one call is served from: the remote agent, or the stock service.
 *
 * Three outcomes, and each adapter method above already spells all three:
 *
 * - `undefined` because the root is no mirror — the stock service answers.
 * - `undefined` because the path is local-only (see `resolveRemoteFileTarget`) —
 *   the stock service answers, which is how a mirrored Session still opens a
 *   file the Desktop composer referenced by its own absolute path.
 * - a target — the call goes to the owning host's agent.
 *
 * The namespace question is `classifyDirectory`'s, like every other adapter
 * (`fs.ts`, `subprocess.ts`, `working-directory.ts`). Deciding it here by asking
 * `remotePath.isAbsolute(path)` first is right on a Windows client and *wrong* on
 * a POSIX one: there the anchor is itself POSIX-absolute, so
 * the first branch matched the mirror's own anchor and then failed the containment
 * test against the remote root. It worked only because the anchor happened not to
 * be inside the remote root — a layout, not a rule. Put an anchor under a remote
 * root that is `/tmp` and the file tree would be read as a remote path.
 *
 * A delegated call must reach the binding taken before installation, never the
 * replacement installed above it; calling back through the service would
 * recurse. Every caller holds that original for exactly this reason.
 *
 * @param mirrors - resolves the anchor to its mirror.
 * @param paths - the two namespaces the path is decided in.
 * @param platform - the machine whose spellings the classifier should read.
 * @param workspaceRoot - the local anchor the caller addressed.
 * @param path - the path as the caller spelled it.
 * @returns the target, or `undefined` for the stock service.
 */
function targetOf(
  mirrors: PathAttributionPort,
  paths: RemotePathNamespaces,
  platform: NodeJS.Platform,
  workspaceRoot: string,
  path: string,
): RemoteFileTarget | undefined {
  const context = mirrors.remoteFileContext(workspaceRoot)
  if (context === undefined) return undefined
  const classified = classifyDirectory(path, platform, mirrors)
  const namespace: ClassifiedPathNamespace = classified.kind === 'anchor'
    // The classification answers for the path as spelled; the remote root this
    // call was addressed through is the one the caller's scope named, which is the
    // same workspace or the caller asked the wrong root.
    ? { kind: 'anchor', remotePath: classified.remotePath }
    : classified.kind === 'remote'
      ? { kind: 'remote', path: classified.path }
      : { kind: 'local', path: classified.path }
  return resolveClassifiedFileTarget({
    hostId: context.hostId,
    workspaceRoot,
    remoteRoot: context.remoteRoot,
    path,
    localPath: paths.localPath,
    remotePath: paths.remotePath,
    namespace,
  })
}

/** First wait after a failed watch attempt; the ladder doubles from here. */
const WATCH_RETRY_BASE_MS = 2_000

/** Longest wait between watch attempts; the stream itself is the recovery. */
const WATCH_RETRY_MAX_MS = 30_000

/**
 * Wire codes a watch request answers the same way on every attempt.
 *
 * Same rule `service.ts` applies to an agent failure, plus `route/not-found`: an
 * agent that lost a route is an agent that needs reinstalling, and retrying it
 * every two seconds only hides that behind a watch that never updates.
 */
const PERMANENT_WATCH_CODES = new Set([
  'auth/missing',
  'auth/invalid',
  'auth/forbidden',
  'route/not-found',
  'protocol/version-mismatch',
  'request/invalid',
  'workspace-file/watch-unsupported',
])

/** Whether a watch failure cannot be fixed by trying again. */
function watchFailureIsPermanent(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { retryable?: unknown }).retryable === false) return true
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return PERMANENT_WATCH_CODES.has(direct)
  const remote = (error as { details?: { remoteCode?: unknown } }).details?.remoteCode
  return typeof remote === 'string' && PERMANENT_WATCH_CODES.has(remote)
}

/**
 * Wait one retry interval, giving up the moment the watch is aborted.
 *
 * The retry ladder ends at thirty seconds, and the sleep must watch the signal: a
 * sleep that ignored it would leave a timer holding the generator — and the agent
 * client with it — alive for up to half a minute after the consumer had gone.
 * Nothing observes that, so it would be a resource leak rather than a visible bug:
 * the stream stops producing,
 * the user sees a closed panel, and only the process knows otherwise.
 *
 * The timer is cleared on abort as well as on expiry, so a closed panel releases it
 * immediately instead of letting it fire into a generator nobody reads.
 *
 * @param delay - milliseconds to wait.
 * @param signal - aborts the wait.
 * @returns whether the wait completed (false means it was cut short).
 */
function sleepAbortable(delay: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delay)
    // `unref` where the host allows it: a pending retry must never be the reason the
    // process stays alive.
    timer.unref?.()
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Follow one remote path, reconnecting while the consumer still wants it.
 *
 * A failure is reported once and then retried on a doubling delay; an answer a
 * retry cannot change ends the stream instead of being retried forever. Only a
 * stream that actually opened is announced as `ready`; announcing a failed attempt
 * that way would make a dead watch look idle.
 * @param client - the host's agent client.
 * @param target - the watched path in both namespaces.
 * @param signal - aborts the watch.
 * @param logger - where a failure is reported; repeats drop to debug.
 */
async function* watchAgent(
  client: RemoteAgentClient,
  target: RemoteFileTarget,
  signal: AbortSignal,
  logger: Context['logger'],
): AsyncGenerator<WorkspaceFileWatchFrame> {
  let ready = false
  let delay = WATCH_RETRY_BASE_MS
  let lastFailure = ''
  while (!signal.aborted) {
    let completed = false
    try {
      for await (const frame of client.followFileChanges(target.remotePath, signal)) {
        // Any frame proves the stream opened: the retry ladder and the reported
        // failure are over.
        delay = WATCH_RETRY_BASE_MS
        lastFailure = ''
        if (frame.kind === 'ready') {
          if (!ready) {
            ready = true
            yield { kind: 'ready' }
          }
          continue
        }
        yield {
          kind: 'change',
          change: 'absent' in frame.change
            ? { absolutePath: target.localPath, absent: true }
            : { absolutePath: target.localPath, version: frame.change.version },
        }
      }
      completed = true
    } catch (error) {
      if (signal.aborted) return
      // A permission or capability answer is the same on every attempt, and
      // retrying it forever both hides the failure and issues a request every
      // two seconds for as long as the workspace is open.
      if (watchFailureIsPermanent(error)) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (lastFailure === message) {
        logger.debug('dsh-waypoint: watching %s still failing: %s', target.remotePath, message)
      } else {
        lastFailure = message
        logger.warn('dsh-waypoint: watching %s failed: %s', target.remotePath, message)
      }
    }
    // A stream that ended without ever announcing readiness is still a working
    // watch; a failed attempt must not claim the watch is live.
    if (completed && !ready) {
      ready = true
      yield { kind: 'ready' }
    }
    if (!await sleepAbortable(delay, signal)) return
    delay = Math.min(delay * 2, WATCH_RETRY_MAX_MS)
  }
}
