/**
 * The data shapes the mirror passes around, declared away from its state machine.
 *
 * They live here rather than in `mirror/service.ts` because both sides of that
 * file need them: `service.ts` owns the records, and `events.ts` — the pure
 * projection half — reads the runtime they describe. Declaring them in one of the
 * two made the pair a type-only cycle, so any third module that wanted a record's
 * shape had to import it from the largest file in the package. Here they are a
 * leaf: this module imports no sibling, and both halves import it.
 *
 * Nothing in here is executable, so moving a declaration between this file and
 * the service cannot change behaviour; it only widens the visibility of shapes
 * that were already reachable through the declarations they appear in.
 *
 * @module dsh-waypoint/mirror/types
 */

/** One remote model choice, as the mirror forwards it. */
export interface MirrorModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

/** What the mirror remembers about one mirrored Session, across restarts. */
export interface MirrorRecord {
  readonly hostId: string
  readonly remoteSessionId: string
  localSessionId: string
  readonly remoteWorkspaceId: string | null
  readonly anchor: string
  /** Local parent Session id when this record mirrors a remote subagent child. */
  readonly parentSessionId?: string
  /**
   * Whether the owning host reports this Session as archived.
   *
   * The remote keeps the log and drops the Session from every grouping surface,
   * so the local mirror keeps its history but the host will refuse its next
   * prompt. Persisted so the flag survives a restart, and refreshed by every sync
   * pass that can read the host's archive set.
   */
  remoteArchived?: boolean
  lastSeq: number
  /**
   * The local log's length at the moment `lastSeq` last advanced.
   *
   * `lastSeq` alone cannot be checked: it says where the mirror had got to, not
   * whether the transcript it describes is the one still loaded. A mount that
   * replays from a `lastSeq` the log has already passed appends history a second
   * time, and a second `goal/change` create is enough to freeze the local goal
   * projection for good. This number is the evidence a later mount needs to see
   * the log grow past what the record accounts for, and the only durable witness
   * a mirror has — its Session log lives in memory.
   *
   * Absent on records written before this field existed; such a record cannot be
   * checked, so it is trusted as it stands rather than rewritten.
   */
  localSeqAtLastSeq?: number
  /**
   * The tail of the remote→local seq table, as it stood at the last save.
   *
   * A re-attach has to place a replaying replacement, and cut a fork boundary, in
   * the numbering of a log this process did not build. Rebuilding that table
   * positionally (`local[i] ↔ remote[i]`) is wrong — the local log carries events
   * the remote never sent — so the mirror keeps the table it actually recorded and
   * verifies it against both logs before using it ({@link RemoteMirrorService.#restoredMapping}).
   * Contiguous by construction; absent when the table had a hole.
   */
  replayWindow?: ReadonlyArray<readonly [remoteSeq: number, localSeq: number]>
  updatedAt: string
}

/** The two queues of one Session's pending input. */
export interface MirrorQueues {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
}

/** One queue a splice can address. */
export type MirrorQueueTarget = 'next-turn' | 'next-step'

/**
 * The queue surface one mirrored Agent exposes to the Host.
 *
 * The kebab-case and camelCase spellings are the same two lists:
 * `createMirrorInbox` answers `'next-turn'` and `nextTurn` with one list and
 * `'next-step'` and `nextStep` with the other. `locateQueuedItem` and
 * `remove`/`replace` read the camelCase names; `splice` addresses a list by the
 * kebab-case target DSH's queue API passes in. Reading either spelling shows
 * writes made through the other, so neither is a stale copy.
 *
 * The lists come from the Session's own `inbox` projection — the fold over the
 * persisted `agent/inbox/spliced` events, which is also what the client's queue
 * dock renders. A composition with no projection service (the test doubles)
 * falls back to arrays this inbox owns, exactly as it worked before
 * (`createMirrorInbox`). A private array used to be the only queue, and that
 * made the two disagree the moment the process changed: a row queued before a
 * restart stayed on screen while this side had forgotten it, so nothing could
 * edit, remove or send it. Reading the projection removes that second owner
 * wherever the Host provides one.
 */
export interface MirrorInbox {
  readonly 'next-turn': readonly unknown[]
  readonly 'next-step': readonly unknown[]
  readonly nextTurn: readonly unknown[]
  readonly nextStep: readonly unknown[]
  readonly hasPending: boolean
  remove(id: unknown): boolean
  replace(id: unknown, message: unknown): boolean
  splice(target: string, start: number, deleteCount: number, inserted: unknown[]): unknown[]
  clear(): void
}
