/**
 * The replay-window sidecar.
 *
 * `mirrors.json` is rewritten once per remote event: `RemoteMirrorService#saveCritical()` runs inside
 * `#followStream`, and `lastSeq` has to reach disk with the event that advanced
 * it. The replay table (`MirrorRecord.replayWindow`) is the only unbounded part
 * of that document — up to `MIRROR_REPLAY_WINDOW` pairs per Session — so keeping
 * it there turned every event into a stringify, temp write and rename of a
 * multi-megabyte file. It lives here instead, where a whole-file write is
 * merge-throttled by `RemoteMirrorService.#requestWindowsSave`.
 *
 * Staleness is safe by construction. `#restoredMapping` never trusts the table:
 * it verifies every pair against both logs — the remote event type at that
 * remote seq, and the local event type at the local seq it claims — and drops
 * the pairs it cannot check. A file that lags therefore only shrinks the range a
 * fork boundary or a compaction span can be proved against, and that refusal
 * path already exists ("open the Session and try again"). `lastSeq` stays in
 * `mirrors.json`, written per event, so where the mirror has got to is exactly
 * as durable as it was.
 *
 * Written by `#saveCritical()` through `#requestWindowsSave`, read by `#load()` for the
 * records that carry no table of their own (a table found in `mirrors.json`
 * wins, so a file written before this split keeps working). The keys are
 * `key(hostId, remoteSessionId)` from `util.ts` — the same key
 * `MirrorState.sessions` uses.
 *
 * @module dsh-waypoint/mirror/windows-store
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Format version of `mirror-windows.json`; a different one is not read. */
export const WINDOWS_VERSION = 1

/** One remote→local seq table, as the file holds it. */
export type StoredWindows = Record<string, Array<[number, number]>>

/**
 * Where a state directory keeps its replay tables.
 * @param stateDir - the mirror's state directory, the one `mirrors.json` is in.
 * @returns the sidecar's path.
 */
export function windowsFile(stateDir: string): string {
  return join(stateDir, 'mirror-windows.json')
}

/**
 * Read the replay tables a previous run left behind.
 *
 * Never throws: a missing file is a first run, and a file this code cannot
 * understand is treated as absent rather than repaired, because a table is only
 * ever advisory (see the module comment). Entries that are not a
 * `[number, number]` pair are dropped; a key whose table survives none of them
 * is dropped with it.
 *
 * @param file - path from {@link windowsFile}.
 * @returns the tables by mirror key, or undefined when there are none to read.
 */
export async function loadWindows(file: string): Promise<StoredWindows | undefined> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.version !== WINDOWS_VERSION || !isRecord(parsed.windows)) {
    return undefined
  }
  const windows: StoredWindows = {}
  for (const [ref, value] of Object.entries(parsed.windows)) {
    if (!Array.isArray(value)) continue
    const pairs = value.filter(isPair)
    if (pairs.length > 0) windows[ref] = pairs
  }
  return windows
}

/**
 * The mode a new sidecar is created with.
 *
 * Exported so a test can assert the *request*, not the result: the tables name
 * hosts, so the file must be owner-only, and `0o600` matches `mirrors.json` beside
 * it. On Windows `mode` is accepted and ignored — the ACL comes from the parent
 * directory — so asserting the file's bits there asserts the platform, not this
 * code. Naming the value is what makes it assertable everywhere: a case can
 * compare the request against this constant without depending on the filesystem
 * modelling POSIX bits at all.
 */
export const WINDOWS_FILE_MODE = 0o600

/**
 * Write the replay tables, replacing the file atomically.
 *
 * The temp file plus rename is what keeps a concurrent reader (the next start,
 * after an unclean shutdown) from parsing half a document, and
 * {@link WINDOWS_FILE_MODE} keeps the result owner-only.
 *
 * @param file - path from {@link windowsFile}.
 * @param windows - tables by mirror key; the caller's snapshot, not a live map.
 * @returns the mode the write was issued with, so a caller can assert the request
 *   on a platform whose filesystem does not report it back.
 */
export async function saveWindows(
  file: string,
  windows: Record<string, ReadonlyArray<readonly [number, number]>>,
): Promise<{ mode: number }> {
  await mkdir(dirname(file), { recursive: true })
  const text = `${JSON.stringify({ version: WINDOWS_VERSION, windows }, null, 2)}\n`
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, text, { mode: WINDOWS_FILE_MODE })
  await rename(temp, file)
  return { mode: WINDOWS_FILE_MODE }
}

/** Whether a parsed JSON value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether one table entry is a usable `[remoteSeq, localSeq]` pair. */
function isPair(value: unknown): value is [number, number] {
  return Array.isArray(value)
    && value.length === 2
    && value.every(item => typeof item === 'number' && Number.isFinite(item))
}
