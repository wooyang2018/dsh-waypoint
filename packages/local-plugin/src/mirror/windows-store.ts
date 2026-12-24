/**
 * The replay-window sidecar and its write queue.
 *
 * `mirrors.json` is rewritten once per remote event: the record is written on
 * every stream event, and `lastSeq` has to reach disk with the event that
 * advanced it. The replay table — up to 512 pairs per Session — is the only
 * unbounded part of mirror state, so it lives here instead, where a whole-file
 * write is merged and throttled by `WindowsStore.request()`. `MirrorReplayWindows`
 * owns the in-memory tables and supplies the snapshot callback; see
 * `mirror/replay-windows.ts`.
 *
 * Staleness is safe by construction. `#restoredMapping` and the pure
 * `restoreReplayMapping` that verifies its pairs never trust the table: every
 * pair is checked against both logs — the remote event type at that remote seq,
 * and the local event type at the local seq it claims — and pairs it cannot
 * check are dropped. A file that lags therefore only shrinks the range a
 * fork boundary or a compaction span can be proved against, and that refusal
 * path already exists ("open the Session and try again"). `lastSeq` stays in
 * `mirrors.json`, written per event, so where the mirror has got to is exactly
 * as durable as it was.
 *
 * The tables for mounted runtimes are refreshed from their replay mappings by
 * `MirrorReplayWindows`, which snapshots them to this class on request;
 * `mirrors.json` carries no table and is never read for one. The keys are
 * `key(hostId, remoteSessionId)` from `util.ts` — the same key
 * `MirrorState.sessions` uses.
 *
 * @module dsh-waypoint/mirror/windows-store
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeTextAtomic } from '../atomic-write.ts'

/** The one logger method a failed sidecar write needs. */
export interface WindowsStoreLog {
  warn(format: string, ...args: unknown[]): void
}

/** Format version of `mirror-windows.json`; a different one is not read. */
export const WINDOWS_VERSION = 1

/** One remote→local seq table, as the file holds it. */
export type StoredWindows = Record<string, Array<[number, number]>>

/** One table as a caller hands it over: pairs need not be mutable. */
export type ReplayTable = ReadonlyArray<readonly [remoteSeq: number, localSeq: number]>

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
 * The writer for one `mirror-windows.json` file.
 *
 * Writes are queued so a burst of saves folds into one rewrite: at most one
 * write is in flight, and a request that arrives while one runs marks the tables
 * dirty and gets a trailing write once it finishes. A failed write is reported
 * through the optional logger and never rejects: the file is advisory and the
 * next request asks again.
 */
export class WindowsStore {
  readonly #file: string
  readonly #tables: () => Record<string, ReplayTable>
  readonly #log: WindowsStoreLog | undefined
  #write: Promise<void> | undefined
  #dirty = false
  #failing = false

  /**
   * @param file - path from {@link windowsFile}.
   * @param tables - returns the tables to persist when a queued write runs, so a
   *   burst of saves collapses into the newest snapshot rather than replaying
   *   every intermediate one.
   * @param log - receives one warning per failure streak; omitted means silent.
   */
  constructor(file: string, tables: () => Record<string, ReplayTable>, log?: WindowsStoreLog) {
    this.#file = file
    this.#tables = tables
    this.#log = log
  }

  /** Ask for a write of the current tables; a burst folds into one trailing write. */
  request(): void {
    this.#dirty = true
    if (this.#write !== undefined) return
    this.#write = this.#drain().finally(() => {
      this.#write = undefined
      if (this.#dirty) this.request()
    })
  }

  /** Wait for the write in flight and any trailing write it starts. */
  async flush(): Promise<void> {
    for (;;) {
      const pending = this.#write
      if (pending !== undefined) {
        await pending
        continue
      }
      if (!this.#dirty) return
      this.request()
    }
  }

  /** Write once per pending request, one write at a time. */
  async #drain(): Promise<void> {
    while (this.#dirty) {
      this.#dirty = false
      try {
        await saveWindows(this.#file, this.#tables())
        this.#failing = false
      } catch (error) {
        if (!this.#failing) {
          this.#log?.warn('dsh-waypoint: could not persist mirror replay windows: %s', String(error))
        }
        this.#failing = true
        // Do not spin on a failing destination: the next request retries.
        this.#dirty = false
      }
    }
  }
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
  const text = `${JSON.stringify({ version: WINDOWS_VERSION, windows }, null, 2)}\n`
  return { mode: await writeTextAtomic(file, text, WINDOWS_FILE_MODE) }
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
