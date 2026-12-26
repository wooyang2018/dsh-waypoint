/**
 * The durable `mirrors.json` record owner.
 *
 * A mirrored Session is an ephemeral projection: its identity, replay mapping
 * and progress live only in memory and are rebuilt from the remote snapshot on
 * the next start. Only the workspace bindings (anchor, local workspace row,
 * title) and the test-visibility manifest survive a restart, so this module
 * owns the record store and nothing else.
 *
 * @module dsh-waypoint/mirror/replay-windows
 */

import { MirrorRecordStore, type MirrorRecordLoad } from './record-store.ts'
import type { MirrorState } from './types.ts'

export interface MirrorReplayWindowsOptions {
  /** Directory holding the record file. */
  readonly stateDir: string
}

/** Own the durable mirror record store. */
export class MirrorReplayWindows {
  readonly #records: MirrorRecordStore

  constructor(options: MirrorReplayWindowsOptions) {
    this.#records = new MirrorRecordStore({ stateDir: options.stateDir })
  }

  /** Absolute path of the record file, for a log line that wants to name it. */
  get recordPath(): string {
    return this.#records.recordPath
  }

  /**
   * Read the record file.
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
   * Move a record of another build out of the way before rebuilding over it.
   *
   * @returns the directory holding the moved record.
   */
  async discardRecord(): Promise<string> {
    return await this.#records.discardRecord()
  }

  /**
   * Write the current durable document.
   *
   * @param snapshot the caller's complete durable record document.
   * @returns the write's outcome.
   */
  async write(snapshot: MirrorState): Promise<void> {
    await this.#records.write(snapshot)
  }
}
