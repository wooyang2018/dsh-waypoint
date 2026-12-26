/**
 * Remote filesystem service backing the local workspace-files adapter.
 *
 * This module is deliberately path-agnostic: the local plugin already maps a
 * workspace anchor or a transcript's absolute path into the remote execution
 * world. The agent only enforces read-only semantics, size/page caps, and
 * stable errors.
 *
 * @module dsh-waypoint-agent/files
 */

import { createReadStream } from 'node:fs'
import { watch as fsWatch } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  AGENT_PAGE_BYTES,
  MAX_LISTED_ENTRIES,
  RemoteProtocolError,
  type RemoteDirectoryListing,
  type RemoteFileBytes,
  type RemoteFileEntry,
  type RemoteFileListing,
  type RemoteFileStat,
  type RemoteFileText,
  type RemoteFileWatchFrame,
} from '@dsh-waypoint/protocol'

const MAX_LINE = 32 * 1024
const MAX_PAGE = 1024 * 1024
const MAX_DIRECTORY_ENTRIES = 500
/** Debounce window for one filesystem event burst. */
const WATCH_DEBOUNCE_MS = 80

/**
 * Expand a leading `~` against the *user's* home directory.
 *
 * Only `listDirectories` uses this: the path arrives from the workspace-creation
 * browser, so it means what a person means by `~`. DSH's own paths are anchored
 * at `DSH_HOME` instead — `config.ts`'s `resolveUserPath` is that function, and
 * the two must not be swapped.
 */
function expand(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return resolve(homedir(), path.slice(2))
  return resolve(path)
}

function statVersion(value: { mtimeNs: bigint; size: bigint }): string {
  return `${value.mtimeNs.toString()}:${value.size.toString()}`
}

/** What one stat result is, in the vocabulary the wire uses. */
type PathType = 'file' | 'directory' | 'other'

/** Classify one stat result. */
function statType(value: { isFile(): boolean; isDirectory(): boolean }): PathType {
  if (value.isDirectory()) return 'directory'
  return value.isFile() ? 'file' : 'other'
}

/** The refusal a read owes a path that is not a regular file. */
function notRegularFile(path: string, kind: PathType): RemoteProtocolError {
  return new RemoteProtocolError({
    code: 'workspace-file/not-regular-file',
    message: `not a regular file: ${path}`,
    details: { path, kind },
  })
}

/**
 * The protocol failure one filesystem error becomes.
 *
 * A permission failure reported as "not found" sends the reader to check a path
 * that is correct; `directory/unreadable` at least says the host could not look.
 * ENOENT and anything unexpected stay "not found", because the reader can act on
 * that.
 *
 * One function because `fileStat` and `listFile` answer the same question about
 * the same errno and did so differently: the listing reported every error as
 * "not found", so a denied directory looked deleted — including to the file
 * watch, which polls the listing.
 */
function fileError(error: unknown, path: string): RemoteProtocolError {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') {
    return new RemoteProtocolError({
      code: 'directory/unreadable',
      message: `permission denied: ${path}`,
      details: { path },
      cause: error,
    })
  }
  return new RemoteProtocolError({ code: 'workspace-file/not-found', message: `not found: ${path}`, details: { path }, cause: error })
}

/**
 * Stat one path, whatever it is.
 *
 * Answering a directory here rather than throwing is what lets the local `fs`
 * adapter tell the truth: it has nowhere else to learn the type from, and a
 * caller that only wants metadata (the file tree, `workingDirectory.ensure`)
 * asks exactly this question. The reads below keep their own refusal, because a
 * reader genuinely cannot read a directory.
 */
async function fileStat(path: string): Promise<RemoteFileStat> {
  let value
  try {
    value = await stat(path, { bigint: true })
  } catch (error) {
    throw fileError(error, path)
  }
  const type = statType(value)
  return {
    absolutePath: path,
    version: statVersion(value),
    // `bytes` stays file-only: a directory has no size this protocol defines,
    // and reporting `st_size` for one would invite a caller to page it.
    ...type === 'file' ? { bytes: Number(value.size) } : {},
    type,
  }
}

/**
 * Stat one path, whatever it is — a directory included.
 *
 * The HTTP `file-stat` route answers with this, because the callers that only
 * want metadata (the file tree, `workingDirectory.ensure`) legitimately ask about
 * a directory. The reads go through {@link statRegular} instead, which is where
 * the refusal for a non-file lives.
 */
export async function statFile(path: string): Promise<RemoteFileStat> {
  return fileStat(path)
}

/**
 * Stat a path and refuse anything that is not a regular file.
 *
 * `fileStat` answers a directory rather than throwing, so the refusal a read owes
 * lives here. It is not cosmetic: `createReadStream` on a directory yields EISDIR
 * on Linux, and the reader below treats an unreadable stream as an empty one —
 * reporting "0 lines" for a directory, which is indistinguishable from an empty
 * file.
 *
 * @param path - the path about to be read.
 * @returns its stat, with `type: 'file'`.
 * @throws `workspace-file/not-regular-file` for a directory or a special file.
 */
async function statRegular(path: string): Promise<RemoteFileStat & { readonly type: 'file' }> {
  const info = await fileStat(path)
  if (info.type !== 'file') throw notRegularFile(path, info.type)
  return { ...info, type: 'file' }
}

/** Read one text page with the same line semantics as the old SSH helper. */
export async function readText(path: string, offsetInput?: number, limitInput?: number): Promise<RemoteFileText> {
  const info = await statRegular(path)
  const offset = Math.max(1, Math.trunc(offsetInput ?? 1))
  const limit = Math.max(1, Math.min(Math.trunc(limitInput ?? 200), 2_000))
  const lines: string[] = []
  let pageBytes = 0
  let index = 0
  let sawMore = false
  const input = createReadStream(path)
  const reader = createInterface({ input, crlfDelay: Infinity })
  try {
    const iterator = reader[Symbol.asyncIterator]()
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) break
      const raw = next.value
      index += 1
      if (index < offset) continue
      if (lines.length >= limit || pageBytes + Buffer.byteLength(raw) + 1 > MAX_PAGE) {
        sawMore = true
        break
      }
      // `MAX_LINE` is a byte budget, so cut by bytes. Slicing the string by
      // character left a CJK line three bytes long per character, i.e. up to
      // ~3x the intended page size for a line that still read as "truncated".
      const encoded = Buffer.from(raw, 'utf8')
      const line = encoded.length > MAX_LINE
        ? `${encoded.subarray(0, MAX_LINE).toString('utf8')}… [line truncated]`
        : raw
      if (line.includes('\u0000')) {
        throw new RemoteProtocolError({ code: 'workspace-file/not-text', message: `not UTF-8 text: ${path}`, details: { path } })
      }
      lines.push(line)
      pageBytes += Buffer.byteLength(line) + 1
      if (lines.length >= limit) {
        // The size budget above answers "this page is full" by itself. Here the
        // *line* budget is what stopped the loop, and that cannot tell "the page
        // is exactly the whole file" from "more lines follow" — so peek once. The
        // answer is the page's `eof`.
        const more = await iterator.next()
        sawMore = more.done !== true
        break
      }
    }
  } finally {
    reader.close()
    input.destroy()
  }
  return {
    ...info,
    offset,
    lines: lines.length,
    text: lines.join('\n'),
    eof: !sawMore,
  }
}

/** Read one bounded byte window. */
export async function readBytes(path: string, offsetInput?: number, lengthInput?: number): Promise<RemoteFileBytes> {
  // Same refusal as `readText`: `open(path, 'r')` succeeds for a directory on
  // most POSIX hosts and the first `read` is what fails, so the check has to come
  // before the handle is opened.
  const info = await statRegular(path)
  const offset = Math.max(0, Math.trunc(offsetInput ?? 0))
  const length = Math.max(0, Math.min(Math.trunc(lengthInput ?? AGENT_PAGE_BYTES), AGENT_PAGE_BYTES))
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const result = await handle.read(buffer, 0, length, offset)
    return {
      ...info,
      offset,
      data: buffer.subarray(0, result.bytesRead).toString('base64'),
      eof: offset + result.bytesRead >= (info.bytes ?? 0),
    }
  } finally {
    await handle.close()
  }
}

/**
 * List direct children of one directory.
 *
 * `readdir`'s own `Dirent` already answers "is this a file or a directory", so
 * the type comes from there and only a file needs a `stat` — for its size, which
 * is the one fact the dirent does not carry. `stat`-ing every child and then
 * slicing the result would cost 100 000 syscalls to return 2 000 rows from a
 * directory with 100 000 entries; `/files/watch` calls this every heartbeat, so
 * one panel open would cost 100 000 syscalls every two seconds.
 *
 * The cap is applied to the entries that will be returned, so the work is bounded
 * by `MAX_LISTED_ENTRIES` rather than by the directory's size. `truncated` still reports
 * the total, which is what the panel's "showing the first N" needs.
 */
export async function listFile(path: string): Promise<RemoteFileListing> {
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (error) {
    throw fileError(error, path)
  }
  const sorted = entries.sort((left, right) => left.name.localeCompare(right.name))
  const truncated = sorted.length > MAX_LISTED_ENTRIES
  const listed: RemoteFileEntry[] = []
  for (const entry of sorted.slice(0, MAX_LISTED_ENTRIES)) {
    // A symlink is `other` in DSH's own vocabulary, and following it here would
    // report a target the caller cannot open by that path.
    let type: RemoteFileEntry['type'] = 'other'
    let size: number | undefined
    if (entry.isDirectory()) type = 'directory'
    else if (entry.isFile()) {
      type = 'file'
      try {
        // The one field a `Dirent` does not carry. A child that disappears
        // between `readdir` and here stays listed without a size.
        size = Number((await stat(join(path, entry.name), { bigint: true })).size)
      } catch {
        size = undefined
      }
    }
    listed.push({ name: entry.name, type, ...size === undefined ? {} : { size } })
  }
  return { path, entries: listed, truncated }
}

/**
 * List child directories for the workspace-creation picker.
 *
 * Same bound as {@link listFile}: the `Dirent` decides "directory" for the
 * common case, and a `stat` is only needed for an entry a dirent cannot classify
 * — which does not arise on a POSIX filesystem, where `dirent.isDirectory()` is
 * a read of the mode already parsed from `readdir`. Kept because a filesystem
 * answering `DT_UNKNOWN` reports `false` for both `isFile` and `isDirectory`, and
 * silently dropping those entries would present a half-empty picker.
 */
export async function listDirectories(rawPath = '~'): Promise<RemoteDirectoryListing> {
  const path = expand(rawPath)
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch (error) {
    throw new RemoteProtocolError({ code: 'directory/unreadable', message: `could not read remote directory ${path}`, details: { path }, cause: error })
  }
  const sorted = entries.sort((left, right) => left.name.localeCompare(right.name))
  const truncated = sorted.length > MAX_DIRECTORY_ENTRIES
  const dirs: Array<{ name: string; path: string }> = []
  for (const entry of sorted.slice(0, MAX_DIRECTORY_ENTRIES)) {
    let isDirectory = entry.isDirectory()
    if (!isDirectory && !entry.isFile()) {
      // `DT_UNKNOWN`: the dirent could not say, so ask. This is the only stat
      // left in the loop and it costs nothing on a filesystem that answers.
      try {
        isDirectory = (await stat(join(path, entry.name))).isDirectory()
      } catch {
        continue
      }
    }
    if (!isDirectory) continue
    dirs.push({ name: entry.name, path: join(path, entry.name) })
  }
  return {
    path,
    parent: dirname(path) || path,
    entries: dirs,
    truncated,
  }
}

/** Current version of a watched file or directory listing. */
async function watchedVersion(path: string): Promise<string> {
  const info = await stat(path, { bigint: true })
  if (info.isFile()) return statVersion(info)
  if (!info.isDirectory()) throw notRegularFile(path, 'other')
  const listing = await listFile(path)
  return `${listing.truncated ? 'cut' : 'full'}:${listing.entries.map(entry => `${entry.name}:${entry.type}:${entry.size ?? ''}`).join(',')}`
}

/**
 * Watch one target through the OS watcher and emit invalidation frames.
 *
 * rc5's own workspace watch is event-driven; polling a directory every two
 * seconds only made a large workspace pay for a full listing on a timer. The
 * stream still yields `ready` before any change and never synthesizes a change
 * for the snapshot that existed when it opened.
 */
export async function* watchFile(path: string, signal: AbortSignal): AsyncGenerator<RemoteFileWatchFrame> {
  let last: string | null = await watchedVersion(path)
  let watcher: ReturnType<typeof fsWatch>
  try {
    watcher = fsWatch(path, { persistent: false })
  } catch (error) {
    throw new RemoteProtocolError({
      code: 'workspace-file/watch-unsupported',
      message: `could not initialize a filesystem watch: ${error instanceof Error ? error.message : String(error)}`,
      details: { path },
      retryable: false,
      cause: error,
    })
  }
  const queue: Array<string | null> = []
  let wake: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false
  let failure: Error | undefined
  let sampling = false
  let again = false
  const push = (value: string | null): void => {
    if (closed) return
    last = value
    queue.push(value)
    wake?.()
    wake = undefined
  }
  const sample = async (): Promise<void> => {
    if (closed) return
    if (sampling) {
      again = true
      return
    }
    sampling = true
    try {
      const next = await watchedVersion(path).catch(error => {
        const code = (error as { code?: unknown }).code
        if (code === 'workspace-file/not-found' || code === 'ENOENT') return null
        throw error
      })
      if (next !== last) push(next)
    } catch (error) {
      if (closed) return
      failure = error instanceof Error ? error : new Error(String(error))
      wake?.()
      wake = undefined
    } finally {
      sampling = false
      if (again && !closed) {
        again = false
        schedule()
      }
    }
  }
  const schedule = (): void => {
    if (closed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void sample()
    }, WATCH_DEBOUNCE_MS)
    timer.unref?.()
  }
  const onEvent = (): void => { schedule() }
  const onError = (error: Error): void => {
    if (closed) return
    failure = error
    wake?.()
    wake = undefined
  }
  watcher.on('change', onEvent)
  watcher.on('error', onError)
  const aborted = new Promise<void>(resolve => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
  try {
    if (signal.aborted) return
    yield { kind: 'ready' }
    for (;;) {
      if (signal.aborted) break
      if (failure !== undefined) throw failure
      const next = queue.shift()
      if (next !== undefined) {
        yield next === null
          ? { kind: 'change', change: { absolutePath: path, absent: true } }
          : { kind: 'change', change: { absolutePath: path, version: next } }
        continue
      }
      if (closed) break
      await Promise.race([aborted, new Promise<void>(resolve => { wake = resolve })])
      wake = undefined
    }
  } finally {
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    watcher.off('change', onEvent)
    watcher.off('error', onError)
    watcher.close()
  }
}
