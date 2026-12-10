/**
 * Session state that only the process owning the Agent can write: goals and
 * Team mode.
 *
 * Both are the same shape of fact. A `goal/change` or `team/mode` event is
 * appended to the Session log *by the process that runs the conversation*, and
 * the mirrored copy of that log is a replay. A local append therefore produces a
 * banner or a toggle that looks live, drives local behaviour, and is unknown to
 * the machine actually running the turn. These types let the local plugin hand
 * the operation to the owning host instead, which then appends the event itself
 * — so the mirror sees it exactly like any other replayed event and needs no
 * second writer.
 *
 * The vocabulary mirrors `@deepseek-ai/dsh-goal` and `@deepseek-ai/dsh-agent-team`
 * without importing them: this package must stay installable next to a DSH
 * release that does not compose either service, and the wire shapes are small
 * and stable.
 *
 * @module @dsh-waypoint/protocol/session-state
 */

/**
 * One goal operation, named the way the remote service names it.
 *
 * Six of these are durable mutations the owning host appends itself. `get` is
 * the seventh and the only read: it exists because a mirrored copy of the log
 * can be *wrong* about a goal without knowing it.
 *
 * The replay is a strict fold — `@deepseek-ai/dsh-goal` latches the first
 * invalid event into the projection's `failure` and never folds another one —
 * so a single event the mirror failed to place freezes this side's banner for
 * the rest of the Session's life, and every later mutation is refused by the
 * host as a stale revision. Nothing the client can read says so: the frozen
 * value is a perfectly valid-looking goal. Reconciling therefore needs the
 * host's own answer for this exact Session, and `goals.get` in-process cannot
 * supply it, because that call reads the same frozen projection.
 */
export type RemoteGoalOperation =
  | 'create'
  | 'edit'
  | 'pause'
  | 'resume'
  | 'complete'
  | 'clear'
  | 'block'
  | 'get'

/**
 * Compare-and-set identity of one exact goal revision.
 *
 * Travels back to the caller: a `clear` answers with a tombstone, and an `edit`
 * or phase change needs the revision the caller just observed.
 */
export interface RemoteGoalRef {
  /** Stable goal identity. */
  readonly id: string
  /** Positive revision; every durable mutation increments it. */
  readonly revision: number
}

/** Machine-routable explanation carried by a blocked goal. */
export interface RemoteGoalBlockReason {
  /** Stable lower-kebab-case classification. */
  readonly code: string
  /** Non-empty explanation shown to humans and models. */
  readonly message: string
}

/** Durable goal lifecycle phase. */
export type RemoteGoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/** Whether the owning process may automatically continue an active goal. */
export type RemoteGoalActivation = 'armed' | 'disarmed'

/**
 * One goal as the owning host reports it.
 *
 * A superset of the durable snapshot: the derived counters and timestamps come
 * from the remote projection, and `activation` is process-local there. The local
 * copy of this value is not written anywhere — the replayed `goal/change` is
 * what updates the mirror — it is only the answer to the forwarded call.
 */
export interface RemoteGoalView extends RemoteGoalRef {
  /** Human-requested completion objective. */
  readonly objective: string
  /** Durable lifecycle phase. */
  readonly phase: RemoteGoalPhase
  /** Present exactly while `phase` is `blocked`. */
  readonly blockedReason?: RemoteGoalBlockReason
  /** Total admitted goal-round cap. */
  readonly maxGoalRounds: number
  /** Highest admitted round number for this goal. */
  readonly roundsStarted: number
  /** Epoch milliseconds of the create mutation. */
  readonly createdAt: number
  /** Epoch milliseconds of the latest mutation. */
  readonly updatedAt: number
  /** Process-local continuation eligibility on the owning host. */
  readonly activation: RemoteGoalActivation
}

/**
 * One forwarded goal operation.
 *
 * A single body shape rather than one route per operation: the operations differ
 * only in which fields they need, and the owner's own service is the one that
 * validates them (`create` needs an objective, `pause` needs a ref, and so on).
 * Re-declaring those rules here would let the two drift.
 *
 * `get` is the one operation that carries no field at all. It is a read with no
 * subject beyond the Session in the path, so a body that names an objective or
 * a ref alongside it is rejected rather than ignored: an operation that *looks*
 * like a write would be forwarded, refused or accepted, and the caller would
 * have no way to tell it was never a read.
 */
export interface RemoteGoalRequest {
  /** Operation to perform on the owning host. */
  readonly op: RemoteGoalOperation
  /** `create`/`edit`: the new objective. */
  readonly objective?: string
  /** `create`/`edit`: the round cap. */
  readonly maxGoalRounds?: number
  /** Every operation except `create` and `get`: the revision the caller observed. */
  readonly ref?: RemoteGoalRef
  /** `block`: the policy-owned reason. */
  readonly reason?: RemoteGoalBlockReason
}

/**
 * The owning host's answer to one forwarded operation.
 *
 * `view` is the fresh value every mutating operation except `clear` returns;
 * `cleared` is the tombstone `clear` produces. Both are optional because which
 * one is present is decided by `op`, exactly as the remote service's own return
 * types are.
 *
 * `get` answers `view` **only when the host currently holds a goal**. A Session
 * with no goal — never created, cleared, or finished and cleared — answers
 * `op` alone, because an absent goal is the authoritative answer and inventing
 * a placeholder would make "no goal" indistinguishable from "the read failed".
 */
export interface RemoteGoalResult {
  /** The operation this answer belongs to. */
  readonly op: RemoteGoalOperation
  /** Resulting goal, for every operation except `clear`. Absent for a `get` with no current goal. */
  readonly view?: RemoteGoalView
  /** Tombstone produced by `clear`. */
  readonly cleared?: RemoteGoalRef
}

/** Team mode selection for one Session tree root. */
export interface RemoteTeamModeRequest {
  /** Whether Team tools and guidance are enabled. */
  readonly enabled: boolean
}

/** The selection that took effect on the owning host. */
export interface RemoteTeamModeResult {
  /** Mode after the write, as the remote committed it. */
  readonly enabled: boolean
}

/** One queued message's replacement content, as an edit supplies it. */
export interface RemoteQueueTextBlock {
  readonly type: string
  readonly text?: string
}

/**
 * One action on a still-pending queue item.
 *
 * The three members are DSH's own `updateQueue` variants, restated here because
 * this package does not depend on the Session controller: `edit` replaces the
 * text, `remove` drops the item, and `steer` hands it to the turn already running.
 */
export type RemoteQueueAction =
  | { readonly kind: 'edit'; readonly content: readonly RemoteQueueTextBlock[] }
  | { readonly kind: 'remove' }
  | { readonly kind: 'steer' }

/**
 * One queue mutation forwarded to the Session's owning host.
 *
 * `itemId` is the identity that host minted when the message was queued. That is
 * the whole point of forwarding: an id this side invented would name nothing on the
 * machine whose queue is being edited.
 */
export interface RemoteQueueMutationRequest {
  /** Identity of the pending message, as the owning host's inbox names it. */
  readonly itemId: string
  readonly action: RemoteQueueAction
}

/** Receipt for one committed queue mutation. */
export interface RemoteQueueMutationResult {
  readonly accepted: true
}

/**
 * What one Session has accepted but not yet acted on.
 *
 * The queue is the input this process holds before a turn or a step begins; the
 * plan selection is the mode change it holds until the next accepted pre-step.
 * Both are process state on the owning host — the queue reaches that host's log
 * only as `agent/inbox/spliced`, which the mirror replays for its offline
 * fallback, and a *pending* plan selection is not in the log at all.
 *
 * Messages are opaque here on purpose. They are DSH's own `UserMessage` values,
 * owned by a package this one does not depend on, and every consumer forwards
 * them back verbatim rather than reading their fields.
 */
export interface RemoteSessionPending {
  /** Input waiting for a turn (`next-turn`) or for the next step (`next-step`). */
  readonly queue: {
    readonly 'next-turn': readonly unknown[]
    readonly 'next-step': readonly unknown[]
  }
  /**
   * The plan mode as the owning host reads it.
   *
   * `active` is the logged state. `pending` is present only while a selection
   * waits for the next accepted pre-step — a change made between turns commits
   * immediately and shows up in `active` alone.
   */
  readonly plan: {
    readonly active: boolean
    readonly pending?: boolean
  }
}

/**
 * One change to a Session's working directory, forwarded to its owning host.
 *
 * The directory belongs to the remote execution world — the host that runs the
 * Agent owns `working-directory/change` — so the request carries only the path
 * the caller wants; whether it is usable is the owning service's decision.
 */
export interface RemoteWorkingDirectoryRequest {
  /** Directory in the owner's namespace; resolved and validated by that host. */
  readonly path: string
}

/** The directory the owning host committed. */
export interface RemoteWorkingDirectoryResult {
  /** Canonical directory after the host's own resolution and normalization. */
  readonly cwd: string
}
