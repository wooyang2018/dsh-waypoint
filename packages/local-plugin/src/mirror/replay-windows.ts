/**
 * The durable-record files and the replay tables they carry, in one owner.
 *
 * `mirrors.json` and `mirror-windows.json` have separate stores and formats.
 * This class owns both stores and the in-memory replay tables between them, so
 * a single place decides when a table is replaced, forgotten, loaded, or handed
 * to the sidecar writer. The service still owns what is in `mirrors.json` and
 * what happens to local projections when a record is discarded.
 *
 * @module dsh-waypoint/mirror/replay-windows
 */

import { MirrorRecordStore, type MirrorRecordLoad } from './record-store.ts'
import type { MirrorState } from './types.ts'
import {
  WindowsStore,
  loadWindows,
  windowsFile,
  type ReplayTable,
  type StoredWindows,
  type WindowsStoreLog,
} from './windows-store.ts'

/**
 * How many remote seqs of the replay table a record keeps.
 *
 * The table only has to reach as far back as the questions a re-attach can be
 * asked — a fork boundary and a compaction span — and those name the events a
 * user is looking at, which in practice sit well inside the last few hundred.
 * 512 covers that with room to spare while keeping the table a few kilobytes
 * per Session rather than tens. It is not a correctness bound: a range the table
 * cannot reach is refused by the existing "open the Session and try again" path
 * (`#restoredMapping`, which delegates to `restoreReplayMapping`, and
 * `forwardFork`), never guessed, so a smaller window costs a longer provable
 * span and nothing else.
 */
export const MIRROR_REPLAY_WINDOW = 512

/**
 * Take the contiguous tail of a replay table, for storage.
 *
 * The table is keyed by remote seq and a gap means an event the mirror
 * deliberately skipped, so only the run ending at the newest entry is contiguous
 * enough to be trusted later. A record with a hole gets no window at all rather
 * than a window that would translate a spacing the remote does not have.
 *
 * @param mapping - the runtime's remote→local table.
 * @param limit - how many entries to keep at most.
 * @returns the pairs, oldest first, or undefined when there is nothing to keep.
 */
export function replayWindowPairs(
  mapping: ReadonlyMap<number, number>,
  limit: number,
): Array<[number, number]> | undefined {
  if (mapping.size === 0) return undefined
  const entries = [...mapping.entries()].sort((left, right) => left[0] - right[0])
  const pairs: Array<[number, number]> = []
  let previousRemote: number | undefined
  for (let index = entries.length - 1; index >= 0 && pairs.length < limit; index -= 1) {
    const [remote, local] = entries[index]!
    if (previousRemote !== undefined && previousRemote - remote !== 1) break
    // A window is only meaningful while it is strictly increasing on both sides.
    const next = pairs[0]
    if (next !== undefined && next[1] <= local) break
    pairs.unshift([remote, local])
    previousRemote = remote
  }
  return pairs.length === 0 ? undefined : pairs
}

/** What the replay-window owner needs from the service that keeps the record. */
export interface MirrorReplayWindowsOptions {
  /** Directory holding both record files. */
  readonly stateDir: string
  /** Receives the sidecar writer's failure warnings. */
  readonly log: WindowsStoreLog
  /** Mirror keys currently present in the record; only these reach the sidecar. */
  readonly sessionKeys: () => readonly string[]
}

/**
 * Own the record stores, the replay tables, and their load/prune/write order.
 *
 * The caller supplies the record snapshot on every write. This class derives
 * each mounted table from its runtime mapping, keeps a still-unmounted record's
 * loaded table, writes the record, then requests the sidecar write without
 * awaiting it. A refused rebuild is the caller's decision and never reaches
 * `write`.
 */
export class MirrorReplayWindows {
  readonly #records: MirrorRecordStore
  readonly #windows: WindowsStore
  readonly #stateDir: string
  readonly #sessionKeys: () => readonly string[]
  /** The replay tables in memory, keyed like the mirror record's sessions. */
  #tables: StoredWindows = {}

  constructor(options: MirrorReplayWindowsOptions) {
    this.#stateDir = options.stateDir
    this.#sessionKeys = options.sessionKeys
    this.#records = new MirrorRecordStore({ stateDir: options.stateDir })
    this.#windows = new WindowsStore(
      windowsFile(options.stateDir),
      () => this.#snapshot(),
      options.log,
    )
  }

  /** Absolute path of the record file, for a log line that wants to name it. */
  get recordPath(): string {
    return this.#records.recordPath
  }

  /**
   * Read the record file without changing the loaded replay tables.
   *
   * @param parse validates one parsed document into the caller's record shape.
   * @param currentVersion the one record version this build reads and writes.
   * @returns the store's load result: missing, usable, damaged, or another version.
   */
  loadRecord<T>(
    parse: (raw: unknown) => Readonly<Record<string, T>> | undefined,
    currentVersion: number,
  ): Promise<MirrorRecordLoad<T>> {
    return this.#records.load(parse, currentVersion)
  }

  /**
   * Archive both files together and drop their in-memory replay tables on success.
   *
   * If either file cannot be moved, the store restores what it already moved and
   * this method rethrows; the tables stay available so the caller can keep
   * refusing without losing what it loaded.
   *
   * @returns the archive directory holding both files.
   */
  async discardRecord(): Promise<string> {
    const archiveDir = await this.#records.discardRecord([windowsFile(this.#stateDir)])
    this.#tables = {}
    return archiveDir
  }

  /**
   * Read the replay tables once, keeping only tables for existing records.
   *
   * Missing, unreadable, or different-version sidecars mean no tables and never
   * throw: a table is advisory and can only narrow a provable range.
   *
   * @param sessionRefs record keys present in the loaded mirror record.
   */
  async adoptWindows(sessionRefs: readonly string[]): Promise<void> {
    const windows = await loadWindows(windowsFile(this.#stateDir))
    this.#tables = {}
    if (windows === undefined) return
    for (const ref of sessionRefs) {
      const pairs = windows[ref]
      if (pairs !== undefined && pairs.length > 0) this.#tables[ref] = pairs
    }
  }

  /**
   * Read the loaded replay table for one mirror, without trusting it as a mapping.
   *
   * @param ref the mirror key, as the record's `sessions` table names it.
   * @returns the stored pairs, or undefined when this mirror has no table.
   */
  windowFor(ref: string): ReplayTable | undefined {
    return this.#tables[ref]
  }

  /** Drop one mirror's loaded replay table. */
  forget(ref: string): void {
    delete this.#tables[ref]
  }

  /**
   * Drop every loaded replay table whose record is no longer present.
   *
   * @param sessionRefs record keys that still exist after a pruning pass.
   */
  retain(sessionRefs: readonly string[]): void {
    const kept = new Set(sessionRefs)
    for (const ref of Object.keys(this.#tables)) {
      if (!kept.has(ref)) delete this.#tables[ref]
    }
  }

  /**
   * Persist the record, then request the sidecar write from its merged queue.
   *
   * Refreshing the mounted tables before serialising is what keeps a burst's
   * newest mapping in memory. The record write owns the awaited outcome; the
   * sidecar request is handed to `WindowsStore` before that await so both files
   * can be written independently, and a record failure does not swallow the
   * already-issued sidecar request.
   *
   * @param snapshot the caller's complete record document.
   * @param liveMappings mirror key to the mounted runtime's remote→local table.
   * @returns the record write's outcome.
   */
  async write(
    snapshot: MirrorState,
    liveMappings: ReadonlyMap<string, ReadonlyMap<number, number>>,
  ): Promise<void> {
    for (const [ref, mapping] of liveMappings) {
      const pairs = replayWindowPairs(mapping, MIRROR_REPLAY_WINDOW)
      if (pairs === undefined) delete this.#tables[ref]
      else this.#tables[ref] = pairs
    }
    const written = this.#records.write(snapshot)
    this.#windows.request()
    await written
  }

  /** Wait for the sidecar writes requested so far, including a queued trailing one. */
  async flush(): Promise<void> {
    await this.#windows.flush()
  }

  /** The tables the sidecar should hold: current records with a loaded table. */
  #snapshot(): Record<string, ReplayTable> {
    const windows: Record<string, ReplayTable> = {}
    for (const ref of this.#sessionKeys()) {
      const pairs = this.#tables[ref]
      if (pairs !== undefined && pairs.length > 0) windows[ref] = pairs
    }
    return windows
  }
}
