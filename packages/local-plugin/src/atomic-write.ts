/**
 * Atomic UTF-8 text writes for the plugin's local JSON state files.
 *
 * The files carry workspace paths, Session titles and preference switches, so
 * callers keep the mode owner-only (`0o600`) and write through a uniquely named
 * temp file before renaming. A crash leaves the previous file, not half of this one.
 *
 * @module dsh-waypoint/atomic-write
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * Replace one file atomically.
 *
 * @param file - destination path.
 * @param text - complete UTF-8 content, already serialised by the caller.
 * @param mode - creation mode requested for the temp file; the rename keeps it.
 * @returns the mode requested, so a caller can assert it where POSIX bits are
 *   not modelled by the filesystem.
 */
export async function writeTextAtomic(file: string, text: string, mode: number): Promise<number> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, text, { mode })
  await rename(temp, file)
  return mode
}
