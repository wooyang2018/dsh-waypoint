/**
 * The `mirrors.json` record file, and nothing else.
 *
 * Extracted from `RemoteMirrorService` because the file format had exactly two owners
 * there — `#load` and `#writeRecords` — while the class around them held 223 members.
 * The service still decides *what* to persist (which records exist, when a position
 * moved); this module decides *how*, and after this no method in the service names
 * `#state` at all.
 *
 * **Not the replay-table sidecar.** `mirror/windows-store.ts` already owns that file,
 * and it is reused rather than reimplemented: the sidecar's staleness contract
 * (advisory, verified on read, `[number, number]` pairs only) is written down there
 * and a second copy would be a second set of rules. This module owns the record file's
 * temp-write-and-rename and the serialising chain; the sidecar keeps its own.
 *
 * Three properties the service relied on, preserved here:
 *
 * - **Writes are serialised through one chain**, and the chain survives a rejection so
 *   the *next* save still runs. The caller sees its own write's outcome.
 * - **`replayWindow` is stripped.** It is the only unbounded part of a record, this
 *   file is rewritten once per remote event, and the tables live in the sidecar.
 * - **The file is mode `0600`**: it carries workspace paths and Session titles.
 *
 * @module dsh-waypoint/mirror/record-store
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

/** Where a load ended up, so the owner can tell "first run" from "unreadable". */
export interface MirrorRecordLoad<T> {
  /** The parsed records, or `undefined` when there was nothing usable to read. */
  readonly records: Readonly<Record<string, T>> | undefined
  /** Set when a file existed but could not be read as this build's format. */
  readonly failure: Error | undefined
  /**
   * Which kind of failure this is, when there is one.
   *
   * They need different sentences and different actions: `damaged` is a file that
   * is corrupt or has the wrong shape for this build (worth inspecting by hand),
   * `version` is a readable file from another build whose mapping is a disposable
   * cache (worth archiving and rebuilding, not repairing). A reader told "corrupt"
   * about a newer file would go looking for damage that is not there.
   */
  readonly kind: 'damaged' | 'version' | undefined
  /** The document's own `version`, when it parsed far enough to carry one. */
  readonly version: unknown
}

/** One record document, as the caller hands it over to be serialised. */
export type MirrorRecordsSnapshot = Readonly<Record<string, unknown>>

/** What the store needs from its owner, and nothing more. */
export interface MirrorRecordStoreOptions {
  /** Directory holding the record file. */
  readonly stateDir: string
  /**
   * Run before each write, so the caller can refresh what it is about to serialise.
   *
   * This is the one piece of the service that would otherwise have had to move here,
   * and it moved as a callback instead: the replay tables live on the records, so a
   * save has to snapshot them first. As a callback the store stays ignorant of mirror
   * state and the service keeps the decision.
   */
  readonly beforeWrite?: () => void
}

/** The record file this module owns. */
const RECORD_FILE = 'mirrors.json'

/**
 * Read and write `mirrors.json`.
 *
 * Owns the format; owns no decision about content. Safe to call after `dispose`,
 * which only waits for work already in flight.
 */
export class MirrorRecordStore {
  readonly #options: MirrorRecordStoreOptions
  /** Serialises writes; a rejection is swallowed for the chain, not for the caller. */
  #saveQueue: Promise<void> = Promise.resolve()

  constructor(options: MirrorRecordStoreOptions) {
    this.#options = options
  }

  /** Absolute path of the record file, for a log line that wants to name it. */
  get recordPath(): string {
    return join(this.#options.stateDir, RECORD_FILE)
  }

  /**
   * Read the record file.
   *
   * The distinct answers matter more than the parsed value: a *missing* file and an
   * *unreadable* one look identical to a caller that only gets `undefined`, and
   * treating both as "empty" makes the next sync recreate every mirror — orphaning
   * the history still on disk. That is the failure a single `catch` used to produce.
   *
   * Only a readable object with a numeric version different from
   * `currentVersion` is `version` — the one failure the caller may discard and
   * rebuild from. Malformed JSON, a missing version, or a current-version
   * document whose shape is broken is `damaged` and stays refused.
   *
   * @param parse validates one parsed document into this build's record shape.
   * @param currentVersion the one record version this build writes and reads.
   * @returns the records and, when a present file failed, the reason.
   */
  async load<T>(
    parse: (raw: unknown) => Readonly<Record<string, T>> | undefined,
    currentVersion: number,
  ): Promise<MirrorRecordLoad<T>> {
    let text: string
    try {
      text = await readFile(this.recordPath, 'utf8')
    } catch (error) {
      // Missing is a first run; anything else is a file this process may not read.
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return { records: undefined, failure: undefined, kind: undefined, version: undefined }
      }
      return {
        records: undefined,
        failure: error instanceof Error ? error : new Error(String(error)),
        kind: 'damaged',
        version: undefined,
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      return {
        records: undefined,
        failure: error instanceof Error ? error : new Error(String(error)),
        kind: 'damaged',
        version: undefined,
      }
    }
    const version = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { version?: unknown }).version
      : undefined
    const records = parse(parsed)
    if (records === undefined) {
      if (typeof version === 'number' && Number.isFinite(version) && version !== currentVersion) {
        return {
          records: undefined,
          failure: new Error(`record version ${String(version)} is not one this build can read`),
          kind: 'version',
          version,
        }
      }
      return {
        records: undefined,
        failure: new Error('record is not a valid document for this build'),
        kind: 'damaged',
        version,
      }
    }
    return { records, failure: undefined, kind: undefined, version }
  }

  /**
   * Write the record file.
   *
   * The caller passes the document rather than the store reaching for one: the service
   * still owns which records exist. The temp-write-and-rename is what makes a crash
   * leave the previous file rather than half of this one.
   *
   * @param snapshot the document to serialise.
   * @returns the write's own outcome; a rejection reaches the caller while the queue
   *   keeps running for the next caller.
   */
  async write(snapshot: MirrorRecordsSnapshot): Promise<void> {
    this.#options.beforeWrite?.()
    const text = `${JSON.stringify(snapshot, (key, value) => (key === 'replayWindow' ? undefined : value), 2)}\n`
    const task = this.#saveQueue.then(async () => {
      await mkdir(this.#options.stateDir, { recursive: true })
      const temp = `${this.recordPath}.${randomUUID()}.tmp`
      await writeFile(temp, text, { mode: 0o600 })
      await rename(temp, this.recordPath)
    })
    this.#saveQueue = task.then(() => undefined, () => undefined)
    await task
  }

  /**
   * Stop accepting writes and wait for the one in flight.
   *
   * Called from `dispose`. Waiting is what keeps "the process is going away" from
   * racing a half-written file into existence; a later {@link write} still runs,
   * because a caller that reaches here during teardown has already decided its own
   * record matters.
   */
  async dispose(): Promise<void> {
    await this.#saveQueue.catch(() => undefined)
  }

  /**
   * Move an unreadable-version record out of the way before rebuilding over it.
   *
   * Only a file whose format this build does not read reaches this method. The
   * bytes are moved untouched into a fresh directory below `stateDir/discarded`
   * so they stay available for inspection; the current format never reads them
   * back. The destination is unique and never derived from the file's version.
   *
   * Companion files (the replay-table sidecar) move with the record. A missing
   * companion is ignored; any other move error rolls back what already moved
   * and rethrows, so the caller can keep refusing this record instead of
   * leaving a half-discarded state behind.
   *
   * @param companions - absolute paths of sibling files to archive with the record.
   * @returns absolute path of the archive directory that now holds the record.
   */
  async discardRecord(companions: readonly string[] = []): Promise<string> {
    const archiveRoot = join(this.#options.stateDir, 'discarded')
    const target = join(
      archiveRoot,
      `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID().slice(0, 8)}`,
    )
    await mkdir(target, { recursive: true })
    const moved: Array<{ from: string; to: string }> = []
    try {
      const recordTarget = join(target, RECORD_FILE)
      await rename(this.recordPath, recordTarget)
      moved.push({ from: this.recordPath, to: recordTarget })
      for (const companion of companions) {
        const companionTarget = join(target, basename(companion))
        try {
          await rename(companion, companionTarget)
        } catch (error) {
          if ((error as { code?: unknown }).code === 'ENOENT') continue
          throw error
        }
        moved.push({ from: companion, to: companionTarget })
      }
      return target
    } catch (error) {
      for (const entry of moved.reverse()) {
        try {
          await rename(entry.to, entry.from)
        } catch {
          // The original stays in the archive; the caller reports the failure
          // and refuses the record, so no write can overwrite what is left.
        }
      }
      throw error
    }
  }
}
