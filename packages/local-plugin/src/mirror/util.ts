/**
 * The path, hashing and stream helpers the mirror's two halves share.
 *
 * They lived in `events.ts` because the first caller did, which made "canonicalize
 * this path" a reason to import the projection module. `events.ts` re-exports
 * them, so existing importers keep their import path.
 *
 * @module dsh-waypoint/mirror/util
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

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
