/**
 * The path, sequence, hashing and stream helpers the mirror's two halves share.
 *
 * They lived in `events.ts` because the first caller did, which made "canonicalize
 * this path" a reason to import the projection module. `events.ts` re-exports
 * them, so existing importers keep their import path.
 *
 * @module dsh-waypoint/mirror/util
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * Resolve a local path, including one whose last components do not exist yet.
 *
 * `realpathSync` resolves the whole string or nothing, and "nothing" is the
 * common case here: a file about to be created, or a directory a tool is asking
 * about. Returning the unresolved spelling then made every consumer compare it
 * against a *resolved* anchor, which breaks as soon as the two differ — macOS
 * (`/var/…` is a symlink to `/private/var/…`) and any Windows junction are the
 * two shapes that were seen. Resolving the longest existing prefix and appending
 * the rest keeps the two sides comparable without inventing a location.
 *
 * A non-absolute spelling is returned unchanged: this function resolves paths,
 * it does not invent a base.
 *
 * @param path - a local path, which may not exist.
 * @returns the resolved form of the path, or the input when nothing resolves.
 */
export function canonicalPath(path: string): string {
  if (!isAbsolute(path)) return path
  try {
    return realpathSync(path)
  } catch {
    return resolveExistingPrefix(path)
  }
}

/**
 * The real path of the longest existing prefix, plus the unresolved tail.
 * @param path - an absolute local path.
 * @returns the resolved prefix with the missing components appended.
 */
function resolveExistingPrefix(path: string): string {
  /** Missing components, deepest last. */
  const missing: string[] = []
  let current = path
  for (;;) {
    const parent = dirname(current)
    if (parent === current) return path
    missing.unshift(basename(current))
    current = parent
    try {
      return join(realpathSync(current), ...missing)
    } catch {
      // This prefix does not exist either; walk up one more level.
    }
  }
}

export function key(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`
}

/**
 * The Session's next sequence number, as a plain `number`.
 *
 * `Session.seq` is a branded `SessionLogOffset` — the sibling of `SessionSeq`,
 * and branded for the same reason: an event position must not be handed to a
 * parameter that means a different kind of number. The brand lives in the type
 * only, so arithmetic needs the underlying primitive, and this is the one place
 * that says so. It replaces a cast per call site, each of which restated the
 * same fact and would have kept compiling after the field was renamed.
 *
 * @param session - the Session whose next free sequence number is wanted.
 * @returns that position as a number; `session.seq` is the log length.
 */
export function localSeq(session: Session): number {
  return Number(session.seq)
}

/**
 * Collect one byte stream, refusing as soon as it passes `limit`.
 *
 * The limit is enforced while reading, not after: a file the caller cannot
 * forward should not be buffered in full first. The provider streams in bounded
 * chunks precisely so a caller can stop early, and stopping here releases the
 * source through the iterator's own `return`.
 *
 * @param source - ordered chunks, typically `attachments.readFileStream`.
 * @param limit - largest total the caller accepts.
 * @param overflow - builds the error thrown when the stream exceeds `limit`.
 * @returns the exact bytes.
 */
export async function readAllBytes(
  source: AsyncIterable<Uint8Array>,
  limit: number,
  overflow: () => Error,
): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of source) {
    total += chunk.byteLength
    if (total > limit) throw overflow()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function safe(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16)
}

/**
 * Run an async worker over items with at most `limit` in flight.
 *
 * A rejection stops new work from starting, lets in-flight work settle, and is
 * then rethrown. Draining before rethrowing matters for prefetch callers: the
 * caller's next step may delete or replace the things those workers touch, and
 * an abandoned rejection would become an unhandled rejection.
 *
 * @param items - items to visit in order.
 * @param limit - largest number of workers allowed at once.
 * @param worker - async work for one item.
 */
export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const width = Math.max(1, Math.min(limit, items.length))
  let next = 0
  let failed: { error: unknown } | undefined
  await Promise.all(Array.from({ length: width }, async () => {
    for (;;) {
      if (failed !== undefined) return
      const index = next
      if (index >= items.length) return
      next += 1
      const item = items[index]
      if (item === undefined) return
      try {
        await worker(item)
      } catch (error) {
        if (failed === undefined) failed = { error }
        return
      }
    }
  }))
  if (failed !== undefined) throw failed.error
}
