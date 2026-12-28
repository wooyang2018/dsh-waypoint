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
import type { PathAttributionPort, RemoteFileContext, SessionRoutingPort } from '../mirror/contracts.ts'
import { classifyDirectory, isAnyAbsolute, isRemoteAbsolute, remoteRootContains } from '../mirror/anchor-path.ts'
import {
  resolveClassifiedFileTarget,
  type ClassifiedPathNamespace,
  type PathApi,
  type RemoteFileTarget,
} from './remote-path.ts'
import { installReplacements, replaceMethods } from './install.ts'
import { WORKSPACE_FILE_METHOD_SIGNATURES } from './patch-contract.ts'

/**
 * rc5 `WorkspaceFiles.Config` values this adapter assumes.
 *
 * These are the rc5 defaults, not protocol constants: a Host whose configuration
 * changes any of them will disagree with a mirrored Session at the boundary.
 * rc5 exposes the effective limits on no Remote method, so the adapter cannot
 * read them from the host today; the values are named here so the assumption is
 * visible in one place.
 */

/** rc5 `WorkspaceFiles.Config.maxLines` default: page size and largest page in lines. */
const DEFAULT_READ_LINES = 5_000

/** rc5 `WorkspaceFiles.Config.maxBytes` default: page byte cap and largest byte window. */
const DEFAULT_BYTE_WINDOW = 2 * 1024 * 1024

/** rc5 `WorkspaceFiles.Config.maxFileBytes` default for a complete-file read. */
const MAX_COMPLETE_BYTES = 32 * 1024 * 1024

/**
 * The rc5 Remote failure codes this adapter can produce for `workspaceFiles`.
 *
 * Declared structurally rather than imported from `dsh-typert-protocol`: this
 * package carries no value dependency on that package (see `remote/rename.ts`),
 * so the names and detail shapes below follow `dsh-api-workspace-files`'s
 * declaration in `RemoteErrorDetailsMap` and the Gateway's `remoteErrorOf`,
 * which recognizes `isDSHRemoteError === true` plus a string `code`.
 */
export type WorkspaceFileRemoteCode =
  | 'workspace-file/not-found'
  | 'workspace-file/not-regular-file'
  | 'workspace-file/not-text'
  | 'workspace-file/not-directory'
  | 'workspace-file/too-large'
  | 'workspace-file/outside-workspace'
  | 'workspace-file/search-failed'
  | 'workspace-file/watch-unsupported'
  | 'gateway/bad-request'
  | 'gateway/internal'

/**
 * One failure as the rc5 Gateway sees it.
 *
 * The adapter is an own-property replacement inside the Host process, so the
 * call from the browser reaches it through `TypertGatewayService.invokeRpc`
 * without a transport in between. The Gateway's `rpcFailure` keeps an error
 * only when `remoteErrorOf(error)` matches — `isDSHRemoteError === true` and a
 * string `code` — and folds everything else into `gateway/internal`. A
 * plain `LocalError` is exactly such an "everything else": its code, its
 * details, and the rc5 client's branches on `workspace-file/*` were all lost.
 *
 * The object is an `Error` first so in-process callers still see an ordinary
 * failure; the marker, code and details are assigned on top. `cause` stays
 * in-process only, exactly as rc5's `RemoteError` documents.
 */
function remoteFailure(
  code: WorkspaceFileRemoteCode,
  message: string,
  details: Record<string, unknown>,
  options: { readonly cause?: unknown; readonly uiKey?: string } = {},
): Error {
  const error = new Error(message, options.cause === undefined ? undefined : { cause: options.cause })
  error.name = 'RemoteError'
  return Object.assign(error, {
    isDSHRemoteError: true as const,
    code,
    details,
    ...(options.uiKey === undefined ? {} : { ui: { key: options.uiKey } }),
  })
}

/**
 * Translate a caught failure into the rc5 Gateway's failure vocabulary.
 *
 * The Gateway only keeps failures `remoteErrorOf` recognizes, so every failure
 * this adapter may raise must end up carrying `isDSHRemoteError: true` and a
 * code the rc5 map declares:
 *
 * - A failure the agent answered with (`RemoteProtocolError`) already carries
 *   the agent's named `workspace-file/*` code, or a transport code
 *   (`agent/unavailable` from `hosts.agentFor`, `auth/forbidden`, …) that rc5
 *   does not declare. Those transport failures become `gateway/internal` with
 *   the agent's original code kept under `details.remoteCode`, which rc5's
 *   client passes through verbatim for unknown codes. `request/invalid` is the
 *   agent's malformed-request answer and corresponds to `gateway/bad-request`.
 *   `directory/unreadable` is a permission failure at a path the workspace
 *   naming already admitted; rc5 has no declared code for it, so it becomes
 *   `gateway/internal` with the original code kept — which still reaches the
 *   browser's generic failure line instead of being mistaken for "not found".
 * - A failure this adapter raised locally is a `LocalError`: `request/invalid`
 *   is `gateway/bad-request`, a `workspace-file/*` code is kept with the
 *   details rc5 declares for it.
 * - Anything else (a programming fault, a revoked tunnel) is `gateway/internal`
 *   with its message, exactly what the Gateway would have produced itself.
 *
 * `gateway/cancelled` is the Gateway's own answer for an aborted call, so an
 * aborted signal is left for the Gateway to name.
 *
 * @param error - the caught failure.
 * @returns an error whose `isDSHRemoteError` is true and whose `code` is a
 *   string, or the original value when the call was aborted.
 */
export function asWorkspaceFileRemoteError(error: unknown): unknown {
  if (isRemoteFailure(error)) return error
  const message = error instanceof Error && error.message !== '' ? error.message : String(error)
  if (error instanceof LocalError) {
    if (error.code === 'request/invalid') {
      return remoteFailure('gateway/bad-request', message, {}, { cause: error })
    }
    if (error.code === 'workspace-file/not-regular-file') {
      return remoteFailure('workspace-file/not-regular-file', message, normalizeNotRegularDetails(error.details))
    }
    if (error.code === 'workspace-file/too-large') {
      return remoteFailure('workspace-file/too-large', message, normalizeTooLargeDetails(error.details), { cause: error })
    }
    if (error.code === 'workspace-file/not-found') {
      return remoteFailure('workspace-file/not-found', message, normalizePathDetails(error.details), { cause: error })
    }
    if (error.code === 'workspace-file/outside-workspace') {
      return remoteFailure('workspace-file/outside-workspace', message, normalizePathDetails(error.details), { cause: error })
    }
    if (error.code === 'workspace-file/not-directory') {
      const details = error.details
      const kind = details.kind === 'file' || details.kind === 'symlink' ? details.kind : 'other'
      return remoteFailure('workspace-file/not-directory', message, { path: typeof details.path === 'string' ? details.path : '', kind }, { cause: error })
    }
    if (error.code === 'workspace-file/search-failed') {
      return remoteFailure('workspace-file/search-failed', message, {}, { cause: error })
    }
    if (error.code === 'workspace-file/watch-unsupported') {
      return remoteFailure('workspace-file/watch-unsupported', message, normalizeWatchDetails(error.details, message), { cause: error })
    }
    // A malformed request, and every other local refusal this adapter has no
    // rc5 code for (an outdated agent, a disconnected host). The Gateway would
    // have folded these into `gateway/internal`; naming their cause keeps the
    // code on the wire for in-process readers and the browser's generic line.
    return remoteFailure('gateway/internal', message, { remoteCode: error.code }, { cause: error })
  }
  // A failure the agent answered with (`RemoteProtocolError`) or any other
  // thrown value. A named `workspace-file/*` code is the agent's own answer and
  // is kept; the details are normalized to the shape rc5 declares so a client
  // narrowing on `details.kind` reads a value it knows.
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'workspace-file/not-found' || code === 'workspace-file/not-regular-file'
    || code === 'workspace-file/too-large' || code === 'workspace-file/outside-workspace') {
    return remoteFailure(code, message, normalizePathDetails((error as { details?: unknown }).details), { cause: error })
  }
  if (code === 'workspace-file/not-directory') {
    const details = isRecord((error as { details?: unknown }).details) ? (error as { details: Record<string, unknown> }).details : {}
    const kind = details.kind === 'file' || details.kind === 'symlink' ? details.kind : 'other'
    return remoteFailure(code, message, { path: typeof details.path === 'string' ? details.path : '', kind }, { cause: error })
  }
  if (code === 'workspace-file/not-text') {
    return remoteFailure(code, message, normalizePathDetails((error as { details?: unknown }).details), { cause: error })
  }
  if (code === 'workspace-file/search-failed') {
    return remoteFailure(code, message, {}, { cause: error })
  }
  if (code === 'workspace-file/watch-unsupported') {
    return remoteFailure(code, message, normalizeWatchDetails((error as { details?: unknown }).details, message), { cause: error })
  }
  if (code === 'request/invalid') {
    return remoteFailure('gateway/bad-request', message, {}, { cause: error })
  }
  return remoteFailure('gateway/internal', message, typeof code === 'string' ? { remoteCode: code } : {}, { cause: error })
}

/** rc5 `not-regular-file` details: `{path, kind}` where `kind` is one of three words. */
function normalizeNotRegularDetails(details: unknown): Record<string, unknown> {
  const record = isRecord(details) ? details : {}
  return { path: typeof record.path === 'string' ? record.path : '', kind: kindOf(record.kind) }
}

/** rc5 `too-large` details: `{path, limit: number}`. */
function normalizeTooLargeDetails(details: unknown): Record<string, unknown> {
  const record = isRecord(details) ? details : {}
  return {
    path: typeof record.path === 'string' ? record.path : '',
    limit: typeof record.limit === 'number' && Number.isFinite(record.limit) ? record.limit : 0,
  }
}

/** rc5 path-only details (`not-found`, `outside-workspace`, …): `{path}`. */
function normalizePathDetails(details: unknown): Record<string, unknown> {
  const record = isRecord(details) ? details : {}
  const path = typeof record.path === 'string' ? record.path : ''
  const kind = record.kind
  if (kind === 'directory' || kind === 'symlink' || kind === 'other' || kind === 'file') {
    return { path, kind }
  }
  return { path }
}

/** rc5 `watch-unsupported` details: `{path}`. */
function normalizeWatchDetails(details: unknown, message: string): Record<string, unknown> {
  const record = isRecord(details) ? details : {}
  return { path: typeof record.path === 'string' && record.path !== '' ? record.path : message }
}

/** Narrow an unknown value to a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * The `kind` rc5's `not-regular-file` and `not-directory` details accept.
 *
 * The agent reports `'other'` for a socket or special file, which is already
 * the word rc5 uses; an absent or unrecognized value falls back to `'other'`
 * rather than inventing a kind the client cannot narrow on.
 */
function kindOf(kind: unknown): 'directory' | 'symlink' | 'other' | 'file' {
  return kind === 'directory' || kind === 'symlink' || kind === 'file' ? kind : 'other'
}

/**
 * Run one remote operation and guarantee its failure is a named Remote failure.
 *
 * Delegated local-only calls bypass this: the stock service raises its own
 * errors and its callers are in-process. Every error that leaves a routed call
 * crosses the Gateway, which is why it is normalized here, at the one exit.
 */
async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw asWorkspaceFileRemoteError(error)
  }
}

/**
 * A watch stream that fails before any agent stream opened.
 *
 * `changes` is a synchronous method returning an iterable, so it cannot throw
 * its routing refusal at call time the way the unary methods do; the refusal
 * is carried by an iterable that rejects on first iteration instead. The
 * Gateway's stream `sendFailure` keeps the named code only when the termination
 * reason carries the marker, so the error goes through the same translation as
 * every other exit.
 */
function failingWatch(error: unknown): AsyncIterable<WorkspaceFileWatchFrame> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<WorkspaceFileWatchFrame> {
      return {
        next: (): Promise<IteratorResult<WorkspaceFileWatchFrame>> => Promise.reject(asWorkspaceFileRemoteError(error)),
      }
    },
  }
}

/** Bytes decoded in one step of {@link readTextWindow}; bounds one decode's cost. */
const DECODE_SLICE_BYTES = 64 * 1024

/** One assembled text window, without the path mapping `read` adds. */
interface TextWindow {
  readonly version: string
  readonly bytes?: number
  readonly text: string
  readonly lines: number
  readonly eof: boolean
}

/**
 * Cut one rc5 `read` page from the remote file's UTF-8 text.
 *
 * The agent's `fileRead` cannot express this contract: it normalizes CRLF
 * through `readline`, replaces invalid UTF-8 with U+FFFD, silently rewrites a
 * line over 32 KiB as `… [line truncated]` and caps a page at 1 MiB rather
 * than rc5's configured `maxBytes`. A page is therefore cut here from the raw
 * bytes (`fileBytes`), exactly as rc5's `WorkspaceFiles.cutPage` cuts it from
 * `ctx.fs.streamText`:
 *
 * - lines end at `\n`; a line's `\r` stays in the text; no line is shortened;
 * - `bytes` counts the UTF-8 bytes of the in-page lines plus one for each
 *   newline between them; exceeding `maxBytes` refuses the whole page with
 *   `workspace-file/too-large` instead of returning a shorter one;
 * - bytes are decoded as UTF-8 with `fatal: true` only up to the first
 *   character past the page; an invalid sequence raises
 *   `workspace-file/not-text` (the caller also checks the page for NUL);
 * - `eof` is true only when the page reaches the file's final line; a page
 *   that ended because it hit `limit` or `maxBytes` reports `eof: false`.
 *
 * The remote `fileBytes` pages are bounded by `AGENT_PAGE_BYTES`; nothing
 * beyond the page's last character is decoded.
 *
 * @param client - the host's agent client.
 * @param remotePath - the file in the host's execution world.
 * @param displayPath - the caller's spelling, used in refusals.
 * @param offset - first 1-based line of the page.
 * @param limit - largest number of lines on the page.
 * @param signal - aborts the remote reads.
 * @returns the page's text, line count, EOF flag and file version.
 */
async function readTextWindow(
  client: RemoteAgentClient,
  remotePath: string,
  displayPath: string,
  offset: number,
  limit: number,
  signal: AbortSignal,
): Promise<TextWindow> {
  const maxBytes = DEFAULT_BYTE_WINDOW
  const last = offset + limit - 1
  const lines: string[] = []
  let current = ''
  let bytes = 0
  let lineNumber = 1
  let version: string | undefined
  let size: number | undefined
  let cursor = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })

  const notText = (): Error => remoteFailure('workspace-file/not-text', `"${displayPath}" is not UTF-8 text`, { path: displayPath })
  const tooLarge = (): Error => remoteFailure(
    'workspace-file/too-large',
    `lines ${String(offset)}-${String(last)} of "${displayPath}" exceed the ${String(maxBytes)} byte cap`,
    { path: displayPath, limit: maxBytes },
  )
  const admit = (size: number): void => {
    bytes += size
    if (bytes > maxBytes) throw tooLarge()
  }
  const complete = (): void => {
    if (lines.length > 0) admit(1)
    lines.push(current)
    current = ''
  }
  /**
   * Consume one decoded chunk the way rc5's `cutPage` consumes stream chunks.
   * @returns `'stop'` when the page's last line is complete and more text follows.
   */
  const consume = (chunk: string): 'stop' | 'continue' => {
    let position = 0
    while (position < chunk.length) {
      if (lineNumber > last) return 'stop'
      const newline = chunk.indexOf('\n', position)
      const segment = newline === -1 ? chunk.slice(position) : chunk.slice(position, newline)
      if (lineNumber >= offset) {
        admit(Buffer.byteLength(segment, 'utf8'))
        current += segment
      }
      if (newline === -1) break
      if (lineNumber >= offset) complete()
      lineNumber += 1
      position = newline + 1
    }
    return 'continue'
  }

  for (;;) {
    const page = await client.fileBytes(remotePath, cursor, AGENT_PAGE_BYTES, signal)
    version ??= page.version
    if (size === undefined && page.bytes !== undefined) size = page.bytes
    const chunk = Buffer.from(page.data, 'base64')
    if (chunk.length === 0) break
    cursor += chunk.length
    for (let start = 0; start < chunk.length; start += DECODE_SLICE_BYTES) {
      let text: string
      try {
        text = decoder.decode(chunk.subarray(start, Math.min(start + DECODE_SLICE_BYTES, chunk.length)), { stream: true })
      } catch {
        throw notText()
      }
      if (text !== '' && consume(text) === 'stop') {
        return {
          version: version as string,
          ...(size === undefined ? {} : { bytes: size }),
          text: lines.join('\n'),
          lines: lines.length,
          eof: false,
        }
      }
    }
    if (page.eof) break
    if (page.bytes !== undefined && cursor >= page.bytes) break
  }
  let trailing: string
  try {
    trailing = decoder.decode()
  } catch {
    throw notText()
  }
  if (trailing !== '' && consume(trailing) === 'stop') {
    return {
      version: version as string,
      ...(size === undefined ? {} : { bytes: size }),
      text: lines.join('\n'),
      lines: lines.length,
      eof: false,
    }
  }
  // Only an in-page line can be pending here: earlier lines were never kept,
  // and a character past the page returned above.
  if (current.length > 0) complete()
  return {
    version: version as string,
    ...(size === undefined ? {} : { bytes: size }),
    text: lines.join('\n'),
    lines: lines.length,
    eof: true,
  }
}

/**
 * Whether a value already carries the rc5 Remote failure marker.
 *
 * Mirrors `remoteErrorOf` in `dsh-typert-protocol/src/remote-error.ts`: marker
 * plus string code, structural rather than `instanceof`.
 */
export function isRemoteFailure(value: unknown): value is Error & {
  readonly isDSHRemoteError: true
  readonly code: string
  readonly details: Record<string, unknown>
} {
  return typeof value === 'object' && value !== null
    && (value as { isDSHRemoteError?: unknown }).isDSHRemoteError === true
    && typeof (value as { code?: unknown }).code === 'string'
}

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
 * @param mirrors - resolves a workspace root to the mirror that owns it, and a
 *   Session id to its mirror record (so a Session whose committed directory is a
 *   remote path still routes to its host).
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
  mirrors: WorkspaceFilesMirrors,
  hosts: RemoteHostsService,
  paths: RemotePathNamespaces = PLATFORM_PATH_NAMESPACES,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const service = ctx.get('workspaceFiles') as unknown as WorkspaceFilesLike | undefined
  if (service === undefined) return () => {}

  const resolver: FileTargetResolver = { mirrors, paths, platform }
  const originalRead = service.read.bind(service)
  const originalReadBytes = service.readBytes.bind(service)
  const originalStat = service.stat.bind(service)
  const originalList = service.list.bind(service)
  const originalChanges = service.changes.bind(service)
  const originalSearch = service.search.bind(service)
  // Each implementation is typed from the service contract, which is what keeps
  // the parameter shapes after the assignment is replaced by a local.
  const read: WorkspaceFilesLike['read'] = async (scope, location, range, signal) => {
    return guarded(async () => {
      const target = targetOf(resolver, scope, location)
      if (target === undefined) return originalRead(scope, location, range, signal)
      const path = location.path
      const offset = range.offset ?? 1
      const limit = range.limit ?? DEFAULT_READ_LINES
      if (!Number.isSafeInteger(offset) || offset < 1) {
        throw new LocalError('request/invalid', 'read offset must be a safe integer of at least 1')
      }
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_READ_LINES) {
        throw new LocalError('request/invalid', `read limit must be between 1 and ${String(DEFAULT_READ_LINES)}`)
      }
      const client = agentFor(hosts, target.hostId, 'file.bytes')
      const page = await readTextWindow(client, target.remotePath, path, offset, limit, signal)
      if (page.text.includes('\u0000')) {
        throw remoteFailure('workspace-file/not-text', `"${path}" contains NUL bytes`, { path })
      }
      return {
        absolutePath: target.localPath,
        version: page.version,
        ...(page.bytes === undefined ? {} : { bytes: page.bytes }),
        offset,
        lines: page.lines,
        text: page.text,
        eof: page.eof,
      }
    })
  }

  const readBytes: WorkspaceFilesLike['readBytes'] = async (scope, location, options, signal) => {
    return guarded(async () => {
      let target = targetOf(resolver, scope, location)
      if (target === undefined) return originalReadBytes(scope, location, options, signal)
      const path = location.path
      if (options.baseFile !== undefined) {
        const relative = path.replace(/\\/g, '/')
        if (relative.length === 0 || isAnyAbsolute(relative) || /^[a-z][a-z\d+.-]*:/iu.test(relative) || relative.includes('\0')) {
          throw new LocalError('request/invalid', 'path must be relative when baseFile is provided')
        }
        const base = targetOf(resolver, scope, { ...location, path: options.baseFile })
        if (base === undefined) return originalReadBytes(scope, location, options, signal)
        const baseClient = agentFor(hosts, base.hostId, 'file.stat')
        const baseInfo = await baseClient.fileStat(base.remotePath, signal)
        if (baseInfo.type !== 'file') {
          throw new LocalError('workspace-file/not-regular-file', `not a regular file: ${base.remotePath}`, {
            retryable: false,
            details: { path: options.baseFile, kind: kindOf(baseInfo.type) },
          })
        }
        // rc5 resolves a relative `baseFile` target against the base file's
        // directory in the host's own syntax and does not confine it to the
        // workspace (`WorkspaceFiles.relativePath` → `locateFile`); the local
        // anchor spelling mirrors that position.
        const resolvedRemote = remotePath.resolve(remotePath.dirname(base.remotePath), relative)
        target = {
          hostId: base.hostId,
          remotePath: resolvedRemote,
          localPath: localPath.resolve(localPath.dirname(base.localPath), ...relative.split('/')),
          relativePath: '',
          workspaceRoot: base.workspaceRoot,
        }
      }
      const client = agentFor(hosts, target.hostId, 'file.bytes')
      const chunks: Buffer[] = []
      let cursor = 0
      let remaining: number
      const complete = options.range === undefined
      if (complete) {
        const info = await agentFor(hosts, target.hostId, 'file.stat').fileStat(target.remotePath, signal)
        if (info.type !== 'file') {
          throw new LocalError('workspace-file/not-regular-file', `not a regular file: ${target.remotePath}`, {
            retryable: false,
            details: { path, kind: kindOf(info.type) },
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
        if (cursor + remaining > Number.MAX_SAFE_INTEGER) {
          throw new LocalError('request/invalid', 'offset plus length must stay a safe integer')
        }
        if (remaining > DEFAULT_BYTE_WINDOW) {
          throw new LocalError('workspace-file/too-large', `${String(remaining)} bytes of "${path}" exceed the ${String(DEFAULT_BYTE_WINDOW)} byte cap`, {
            retryable: false,
            details: { path: target.localPath, limit: DEFAULT_BYTE_WINDOW },
          })
        }
      }
      let first: Awaited<ReturnType<typeof client.fileBytes>> | undefined
      let eof = false
      let total = 0
      const cap = complete ? MAX_COMPLETE_BYTES : DEFAULT_BYTE_WINDOW
      while (remaining > 0 || first === undefined) {
        const step = remaining > 0 ? Math.min(AGENT_PAGE_BYTES, remaining) : 1
        const page = await client.fileBytes(target.remotePath, cursor, step, signal)
        first ??= page
        const bytes = Buffer.from(page.data, 'base64')
        if (total + bytes.length > cap) {
          throw new LocalError('workspace-file/too-large', `"${target.remotePath}" exceeds the ${String(cap)} byte cap`, {
            retryable: false,
            details: { path: target.localPath, limit: cap },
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
        absolutePath: target.localPath,
        version: result.version,
        ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
        offset: options.range?.offset ?? 0,
        data: Buffer.concat(chunks),
        eof: complete ? true : eof,
      }
    })
  }

  const stat: WorkspaceFilesLike['stat'] = async (scope, location, signal) => {
    return guarded(async () => {
      const target = targetOf(resolver, scope, location)
      if (target === undefined) return originalStat(scope, location, signal)
      const result = await agentFor(hosts, target.hostId, 'file.stat').fileStat(target.remotePath, signal)
      return {
        absolutePath: target.localPath,
        version: result.version,
        ...(result.bytes === undefined ? {} : { bytes: result.bytes }),
      }
    })
  }

  const list: WorkspaceFilesLike['list'] = async (scope, location, signal) => {
    return guarded(async () => {
      const target = targetOf(resolver, scope, location)
      if (target === undefined) return originalList(scope, location, signal)
      const result = await agentFor(hosts, target.hostId, 'file.list').fileList(target.remotePath, signal)
      // The agent already capped `entries` and told us so. Re-slicing here was both
      // redundant and lossy: it re-applied a second, hard-coded cap of the same value,
      // so the two could drift apart silently, and it kept the flag only because the
      // spread happened to carry it. The cap lives in `limits.ts` now, and the flag is
      // what the panel reads to say "there are more".
      return { ...result, path: target.relativePath, entries: result.entries.slice(0, MAX_LISTED_ENTRIES) }
    })
  }

  const changes: WorkspaceFilesLike['changes'] = (scope, location, signal) => {
    let target: RemoteFileTarget | undefined
    try {
      target = targetOf(resolver, scope, location)
    } catch (error) {
      return failingWatch(asWorkspaceFileRemoteError(error))
    }
    if (target === undefined) return originalChanges(scope, location, signal)
    let client: RemoteAgentClient
    try {
      client = agentFor(hosts, target.hostId, 'file.watch')
    } catch (error) {
      return failingWatch(asWorkspaceFileRemoteError(error))
    }
    return watchAgent(client, target, signal, ctx.logger)
  }

  // Search is the one operation the panel asks for that the stock service would
  // answer from the local anchor, so without this a mirrored workspace always
  // reports "no results". Its result paths are workspace-relative, which is the
  // same namespace `list` uses, so nothing needs mapping on the way out.
  //
  // The agent receives an absolute root rather than a Session identity: it holds
  // no mirror state, and a request carrying only a query would let it search
  // whatever directory it happened to default to.
  const search: WorkspaceFilesLike['search'] = async (scope, location, request, signal) => {
    return guarded(async () => {
      const target = targetOf(resolver, scope, location)
      if (target === undefined) return originalSearch(scope, location, request, signal)
      if (typeof request.query !== 'string' || request.query.trim().length === 0) {
        throw new LocalError('request/invalid', 'query must not be blank')
      }
      return await agentFor(hosts, target.hostId, 'file.search').fileSearch(
        { ...request, path: target.remotePath },
        signal,
      ).catch((error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'workspace-file/not-found' || code === 'workspace-file/not-directory'
          || code === 'workspace-file/outside-workspace' || code === 'workspace-file/search-failed'
          || code === 'request/invalid') {
          throw new LocalError(code, error instanceof Error ? error.message : String(error), {
            retryable: false,
            cause: error,
            details: { path: target.localPath },
          })
        }
        throw error
      })
    })
  }

  return installReplacements(
    service as unknown as object,
    { read, readBytes, stat, list, changes, search },
    WORKSPACE_FILE_METHOD_SIGNATURES,
  )
}

/**
 * The part of an rc.1 `WorkspaceFileScope` this adapter reads.
 *
 * `sessionId` is present on every real scope (stock builds it from the wire id)
 * and absent only from the earlier anchor-only shape a direct caller used.
 * rc.1 replaced the single `workspaceRoot` with the Session's authorized
 * `(host, rootDir)` bindings: `roots`.
 */
interface FileScope {
  readonly sessionId?: string
  readonly roots?: readonly FileRootBinding[]
  /** Legacy direct-caller shape; still read so older doubles stay usable. */
  readonly workspaceRoot?: string
}

/** One rc.1 authorized root binding: the host and its absolute directory. */
interface FileRootBinding {
  readonly host: { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string }
  readonly rootDir: string
}

/** rc.1 `WorkspaceLocation`: the target host and absolute path. */
interface FileLocation {
  readonly hostId?: string
  readonly path: string
}

interface WorkspaceFilesLike {
  read(scope: FileScope, location: FileLocation, range: WorkspaceFileRange, signal: AbortSignal): Promise<WorkspaceFileText>
  readBytes(scope: FileScope, location: FileLocation, options: WorkspaceByteReadOptions, signal: AbortSignal): Promise<WorkspaceFileBytes>
  stat(scope: FileScope, location: FileLocation, signal: AbortSignal): Promise<WorkspaceFileStat>
  list(scope: FileScope, location: FileLocation, signal: AbortSignal): Promise<WorkspaceDirectoryListing>
  changes(scope: FileScope, location: FileLocation, signal: AbortSignal): AsyncIterable<WorkspaceFileWatchFrame>
  search(
    scope: FileScope,
    location: FileLocation,
    request: RemoteFileSearchRequest,
    signal: AbortSignal,
  ): Promise<RemoteFileSearchResult>
}

/**
 * What this adapter asks of the mirror registry.
 *
 * `remoteFileContextForSession` is the addition over {@link PathAttributionPort}:
 * the mirror record (host, remote root, canonical anchor) for a *local* Session
 * id, or `undefined` when the id is not a mirror. `RemoteMirrorService` already
 * has that record (`mirrorFor` plus `remoteFileContextForSessionPath`, whose
 * record is keyed by `(host, remoteSessionId)`); the port member is declared
 * optional here so existing doubles that only answer by anchor still compile.
 */
export interface WorkspaceFilesMirrors extends PathAttributionPort {
  remoteFileContextForSession?(localSessionId: string): RemoteFileContext | undefined
  /** The mirror record for a local Session id; a draft answers with an empty remote Session id. */
  mirrorFor?(localSessionId: string): { readonly hostId: string; readonly remoteSessionId: string } | undefined
}

/** The path namespaces, platform rules and mirror registry one install resolves with. */
interface FileTargetResolver {
  readonly mirrors: WorkspaceFilesMirrors
  readonly paths: RemotePathNamespaces
  readonly platform: NodeJS.Platform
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
 * The scope's `workspaceRoot` is not trusted on its own. rc5 builds the scope
 * before the call from `sessionProjections.workingDirectory` or
 * `sandboxPolicy.resolve`; a mirrored Session replays the remote's
 * `workspace-root/change`, so after a remote `/cd` that root is a *remote*
 * absolute path and `remoteFileContext` cannot match it against an anchor.
 * Trusting it dropped every `workspaceFiles` call of such a Session to the
 * stock service, which then read this machine's disk. The Session id is the
 * stable identity: if it names a mirror, the owning host and the mirror's
 * root/anchor come from the attribution table, and the path is classified
 * against that anchor.
 *
 * @param resolver - mirrors, path namespaces and the platform spelling rules.
 * @param scope - the rc.1 scope: `sessionId` plus authorized root bindings.
 * @param location - the target host and absolute path the caller spelled.
 * @returns the target, or `undefined` for the stock service.
 */
function targetOf(
  resolver: FileTargetResolver,
  scope: FileScope,
  location: FileLocation,
): RemoteFileTarget | undefined {
  const { mirrors, paths, platform } = resolver
  const context = fileContextOf(mirrors, scope)
  if (context === undefined) return undefined
  const path = location.path
  const workspaceRoot = context.anchor
  // What the caller addresses is relative to the directory the host's scope
  // names — the live Session's current working directory, which after a remote
  // `/cd` is no longer the workspace root. Translate that window: a path
  // staying below the remote root becomes workspace-relative (which takes the
  // anchor path the tree has always used); a path outside it keeps the host's
  // own POSIX spelling.
  //
  // A scope whose root is an anchor (or a spelling this machine alone owns) is
  // addressing the mirror's own workspace; a POSIX-absolute root that owns no
  // anchor is the host's directory, which is what rc5's derived scope becomes
  // once the remote Session moves.
  const mirror = scope.sessionId === undefined ? undefined : mirrors.mirrorFor?.(scope.sessionId)
  const draft = mirror !== undefined && mirror.remoteSessionId === ''
  // rc.1 attaches the Session's roots to the scope; the caller's location may
  // name a remote execution host explicitly. A location whose hostId names this
  // mirror's host addresses the remote world directly, while a local location
  // (no hostId) is classified against the anchor exactly as before.
  const remoteLocation = location.hostId !== undefined
    && (location.hostId === context.hostId || mirror?.hostId === location.hostId)
  const sessionRoot = scopeRootOf(scope)
  const scopeRoot = remoteLocation
    ? remotePath.resolve(context.remoteRoot)
    : draft
    || sessionRoot === undefined
    || !isRemoteAbsolute(sessionRoot)
    || mirrors.remoteFileContext(sessionRoot) !== undefined
      ? remotePath.resolve(context.remoteRoot)
      : remotePath.resolve(sessionRoot)
  const windowInside = remoteRootContains(context.remoteRoot, scopeRoot)
  // An anchor-owned spelling is already a name for this workspace's own tree
  // (a file tab, a transcript link): `classifyDirectory` maps it through the
  // anchor before anything else, exactly as before.
  const direct = classifyDirectory(path, platform, mirrors)
  let candidate: string
  if (direct.kind === 'anchor') {
    candidate = path
  } else if (path === '' || isAnyAbsolute(path)) {
    candidate = path === '' ? scopeRoot : path
  } else if (windowInside) {
    candidate = remotePath.resolve(scopeRoot, path)
  } else {
    // The scope names a directory outside this workspace and the caller asked
    // a relative name there: the host has no spelling to resolve it against.
    throw new LocalError('workspace-file/outside-workspace', `"${path}" is outside the workspace of ${scope.sessionId ?? 'this Session'}`, {
      retryable: false,
      details: { path },
    })
  }
  const classified = candidate === path ? direct : classifyDirectory(candidate, platform, mirrors)
  const namespace: ClassifiedPathNamespace = classified.kind === 'anchor'
    // The classification answers for the path as spelled; the remote root this
    // call was addressed through is the one the caller's mirror owns, which is
    // the same workspace or the caller asked the wrong root.
    ? { kind: 'anchor', remotePath: classified.remotePath }
    : classified.kind === 'remote'
      ? { kind: 'remote', path: classified.path }
      : { kind: 'local', path: classified.path }
  const resolved = resolveClassifiedFileTarget({
    hostId: context.hostId,
    workspaceRoot,
    remoteRoot: context.remoteRoot,
    path: candidate,
    localPath: paths.localPath,
    remotePath: paths.remotePath,
    namespace,
  })
  if (resolved === undefined) return undefined
  return resolved
}

/**
 * The mirror a workspaceFiles call belongs to.
 *
 * The rc.1 scope names a Session id and its authorized root bindings. A
 * mirrored Session is recognized by the id first, because its root may be a
 * remote path (or the deployment fallback) once the remote Session has moved.
 * A local Session built with `workspaceRoot` inside an anchor — the shape
 * earlier doubles and callers used — still resolves by anchor, and a local
 * Session outside every anchor stays on the stock service.
 */
function fileContextOf(mirrors: WorkspaceFilesMirrors, scope: FileScope): RemoteFileContext | undefined {
  const bySession = scope.sessionId === undefined
    ? undefined
    : mirrors.remoteFileContextForSession?.(scope.sessionId)
  if (bySession !== undefined) return bySession
  const root = scopeRootOf(scope)
  if (root === undefined) return undefined
  return mirrors.remoteFileContext(root)
}

/**
 * The directory an rc.1 scope authorizes, or the legacy single-root shape.
 *
 * rc.1 binds a Session to `(host, rootDir)` pairs; the local binding's root is
 * what a file path inside the workspace is relative to. A remote editing host
 * binding carries the host's own directory, which the mirror already knows.
 */
function scopeRootOf(scope: FileScope): string | undefined {
  if (scope.workspaceRoot !== undefined) return scope.workspaceRoot
  const roots = scope.roots
  if (roots === undefined || roots.length === 0) return undefined
  const local = roots.find(binding => binding.host.kind === 'local') ?? roots[0]
  return local?.rootDir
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
      if (watchFailureIsPermanent(error)) {
        // A named workspace-file refusal keeps its code; anything else the
        // agent answered with is permanent for the same reason and leaves
        // through the same translation. Between attempts a transient failure
        // keeps the agent's own `retryable` flag for `watchFailureIsPermanent`.
        const permanent = isRemoteFailure(error) || error instanceof LocalError ? error : asWorkspaceFileRemoteError(error)
        throw asWorkspaceFileRemoteError(permanent)
      }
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

/** rc5 `OfficeKit` methods this adapter may replace. */
export const OFFICE_KIT_METHODS = ['render', 'generation'] as const

/** The slice of rc5 `officeKit` this installer interposes on. */
interface OfficeKitLike {
  render(scope: { readonly sessionId: string; readonly workspaceRoot: string }, path: string, priority: 'foreground' | 'background', signal: AbortSignal): Promise<unknown>
  generation(signal: AbortSignal): unknown
}

/**
 * Refuse Office rendering for mirrored Sessions with a named, actionable failure.
 *
 * rc5's document preview converts doc/docx/xls/xlsx/ppt/pptx through the local
 * Host's `officeKit.render`. That method re-reads the source through
 * `workspaceFiles.stat`, then compares `fs.processPath(fs.resolve(source.absolutePath))`
 * against `source.absolutePath`. Our `stat` answers with the *local anchor*
 * (what the file resource address resolves to on this machine) while the local
 * `ctx.fs` adapter reports the remote path from `processPath`, so the comparison
 * can never hold and every Office preview on a mirror failed as
 * `document-render/failed` with reason `source-changed` — a misleading "the
 * file changed" for a file that did not.
 *
 * Forwarding `render` needs a remote-agent route that runs the owning Host's own
 * `officeKit` (the plugin cannot render on the far machine by itself). Until
 * that route exists, the honest answer is a named refusal telling the reader
 * where the preview does work. It is a `RemoteError` shape so the Gateway keeps
 * the code: rc5's preview renders `failure.message` for a code it does not
 * know, and that message is the instruction. `generation` is left alone: it
 * carries no path and the preview can still read the host's renderer identity.
 *
 * @param ctx - host context, read for the optional `officeKit` service.
 * @param mirrors - decides which Sessions belong to a remote host.
 * @returns a restorer safe to call twice; a no-op when rc5 mounted no officeKit.
 */
export function installRemoteOfficeKitRefusal(ctx: Context, mirrors: SessionRoutingPort): () => void {
  const service = ctx.get('officeKit') as unknown as OfficeKitLike | undefined
  if (service === undefined) return () => {}
  const originalRender = service.render
  if (typeof originalRender !== 'function') return () => {}
  const render: OfficeKitLike['render'] = async (scope, path, priority, signal) => {
    const sessionId = scope.sessionId
    if (sessionId !== undefined && mirrors.mirrorFor(sessionId) !== undefined) {
      throw officeKitRefused(path)
    }
    return await Reflect.apply(originalRender, service, [scope, path, priority, signal])
  }
  return replaceMethods(service as unknown as object, { render })
}

/**
 * The refusal an Office preview on a mirrored Session answers with.
 *
 * Shaped as a `RemoteError` (marker, string code, plain details): the Gateway
 * preserves the code and the message, so the preview shows the sentence rather
 * than the generic "source changed". The localised `ui` key is carried for
 * in-process callers.
 */
function officeKitRefused(path: string): Error {
  return remoteFailure(
    'gateway/internal',
    `Office preview for "${path}" is not available for a mirrored Session yet: the document is on the remote host. Open it in that host's DSH Web UI or download it here.`,
    { operation: 'officeKit.render', path, remoteCode: 'mirror/unsupported' },
    { uiKey: 'error.mirrorUnsupported' },
  )
}
