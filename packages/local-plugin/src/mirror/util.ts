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
import type { Session } from '@deepseek-ai/dsh-session'

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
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
