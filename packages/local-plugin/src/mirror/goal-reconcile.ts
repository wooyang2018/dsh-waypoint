/**
 * Repairing a mirrored Session's goal against the host that owns it.
 *
 * A mirrored Session's goal is a *replay*: `@deepseek-ai/dsh-goal` folds
 * `goal/change` events and the auto-continuation `user/message` that carries
 * each round counter. The fold is strict and, by design, unrecoverable in one
 * direction — the first event it cannot place is latched into the projection's
 * `failure`, after which every later event returns the *same* state. The frozen
 * value is a perfectly valid-looking goal, so nothing the user can see says the
 * mirror stopped listening: the banner keeps showing the phase it froze at, and
 * every mutation is refused by the host as a stale revision.
 *
 * Two mechanisms keep that from happening and repair it when it does:
 *
 * 1. **Correct input** (`isMirrorNoise` in `events.ts`) — round messages and
 *    every other real turn are replayed instead of being dropped as "not from a
 *    human". This is the fix; everything below is the backstop.
 * 2. **Reconciliation** (this module) — compare this side's fold with the host's
 *    own answer and repair it by appending the events the mirror missed.
 *
 * The split of responsibility between the two repair paths is forced by the
 * latch, and it is the reason `repairPlan` asks about `failure` before anything
 * else:
 *
 * - **not latched, merely behind** — the fold is still consuming events, so the
 *   missing ones can be appended and it will fold them. The repair is
 *   append-only and keeps the Session id the user is looking at.
 * - **latched** — no append can ever be folded again, so the local log itself has
 *   to be replaced. That is `rebuild`, which is expensive and changes the local
 *   Session id, which is why it is the last resort and never the first attempt.
 *
 * Nothing here imports `@deepseek-ai/dsh-goal`: this package must stay
 * installable next to a DSH release that composes no goal service, so the fold's
 * vocabulary is restated structurally and validated by its own rules. Every
 * synthesized event therefore has to satisfy those rules *exactly*, which is
 * what `GOAL_CHANGE_VERSION`-agnostic field checks below are for.
 *
 * @module dsh-waypoint/mirror/goal-reconcile
 */

import type { GoalProjectionState } from './projections.ts'
import type { RemoteGoalView } from '@dsh-waypoint/protocol'

/** What the local `goal` projection holds, and whether it is still folding. */
export interface LocalGoal {
  /** The goal the fold currently reports, or `null` when it holds none. */
  readonly current: GoalProjectionState | null
  /** The latched fold failure, or `null` while the fold still works. */
  readonly failure: string | null
}

/** One event to append to the local log, in fold order. */
export interface GoalRepairEvent {
  /** The event type to append. */
  readonly type: 'goal/change' | 'user/message'
  /** The exact payload the fold must accept. */
  readonly data: Record<string, unknown>
  /**
   * The goal identity this event asserts, carried beside the payload.
   *
   * A repair is built from a *view* of the host's goal, and the fold validates
   * every field of the event it is given. Restating the identity here is what
   * lets {@link repairableEvent} prove the payload says what the plan meant —
   * including the `clear` tombstone, whose payload names the *next* revision and
   * would otherwise have to be decoded back out by every caller.
   */
  readonly goalId: string
  /** The revision this event asserts: the goal's own, or the tombstone's target. */
  readonly revision: number
}

/**
 * What reconciliation decided to do.
 *
 * `unchanged` is the outcome of nearly every pass and must stay silent: a
 * mirror that agreed with its host has nothing to report, and a log line per
 * poll would bury the one that matters.
 */
export type RepairPlan =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'repair'; readonly events: readonly GoalRepairEvent[] }
  | { readonly kind: 'rebuild'; readonly reason: string }

/**
 * Compare this side's fold with the host's answer and decide what to do.
 *
 * The order of the checks is the design: a latched fold is answered before any
 * comparison, because "the values happen to match" says nothing there — the fold
 * stopped at the first bad event, and a later agreement is a coincidence that
 * would hide the damage until the next real mutation.
 *
 * @param local - the local projection state.
 * @param remote - the host's authoritative view, or undefined when it holds no goal.
 * @param version - the `goal/change` version already present in this log, or 1
 *   when it holds none. Taken from the log rather than assumed, so a release
 *   that bumps it does not turn every repair into a rejected event.
 * @returns the plan; `unchanged` when the two already agree.
 */
export function repairPlan(
  local: LocalGoal,
  remote: RemoteGoalView | undefined,
  version: number,
): RepairPlan {
  if (local.failure !== null) {
    return {
      kind: 'rebuild',
      reason: `the local goal fold stopped folding: ${local.failure}`,
    }
  }
  const current = local.current
  if (remote === undefined) {
    if (current === null) return { kind: 'unchanged' }
    // The host holds no goal and this side still does. A `clear` tombstone is
    // the only way to empty the fold, and it needs the current goal's next
    // revision — which is exactly the value the fold reports.
    return {
      kind: 'repair',
      events: [{
        type: 'goal/change',
        data: clearChange(current, version),
        goalId: current.goal.id,
        revision: current.goal.revision + 1,
      }],
    }
  }
  if (current === null) {
    // A goal this log never carried. Only a `create` can start a fold, and a
    // create is only legal for revision 1, active, with no rounds started; a
    // host goal that has moved past that point cannot be re-created here and
    // needs a rebuild.
    if (remote.revision !== 1 || remote.phase !== 'active' || remote.roundsStarted !== 0) {
      return {
        kind: 'rebuild',
        reason: `the host holds goal ${remote.id} at revision ${String(remote.revision)}, which no append can reintroduce`,
      }
    }
    return {
      kind: 'repair',
      events: [{
        type: 'goal/change',
        data: createChange(remote, version),
        goalId: remote.id,
        revision: remote.revision,
      }],
    }
  }
  if (current.goal.id !== remote.id) {
    return {
      kind: 'rebuild',
      reason: `this side folded goal ${current.goal.id} where the host holds ${remote.id}`,
    }
  }
  if (current.goal.revision > remote.revision) {
    // This side is *ahead* of its host, which no replay can produce: the log
    // would have had to contain a change the host never wrote.
    return {
      kind: 'rebuild',
      reason: `this side folded revision ${String(current.goal.revision)} where the host holds ${String(remote.revision)}`,
    }
  }
  const events: GoalRepairEvent[] = []
  // Rounds first: a snapshot change's `roundsStarted` is validated against the
  // fold's counter, so the counters have to be right before any phase change is
  // accepted.
  for (let round = current.roundsStarted + 1; round <= remote.roundsStarted; round += 1) {
    if (round > current.goal.maxGoalRounds) {
      return {
        kind: 'rebuild',
        reason: `the host reports ${String(remote.roundsStarted)} rounds, past this side's limit of ${String(current.goal.maxGoalRounds)}`,
      }
    }
    events.push({
      type: 'user/message',
      data: {
        id: `msg-${remote.id}-round-${String(round)}`,
        role: 'user',
        content: [{ type: 'text', text: roundPrompt(current.goal.objective, round, current.goal.maxGoalRounds) }],
        source: { kind: 'goal', goalId: remote.id, revision: current.goal.revision, round },
      },
      goalId: remote.id,
      revision: current.goal.revision,
    })
  }
  const roundsRepaired = events.length > 0
  if (current.goal.revision === remote.revision) {
    if (roundsRepaired) return { kind: 'repair', events }
    // Same identity and the same counters, yet the values differ. That is not a
    // replay gap — the fold would have the same numbers — so there is nothing
    // to append.
    if (!sameDefinition(current, remote) || current.goal.phase !== remote.phase) {
      return {
        kind: 'rebuild',
        reason: 'the local fold and the host disagree at the same revision, which no append can explain',
      }
    }
    return { kind: 'unchanged' }
  }
  if (remote.revision !== current.goal.revision + 1) {
    return {
      kind: 'rebuild',
      reason: `the host skipped from revision ${String(current.goal.revision)} to ${String(remote.revision)}`,
    }
  }
  if (!sameDefinition(current, remote)) {
    // An `edit` changes the definition; that is a mutation, not a phase change,
    // and it cannot be synthesized from the *new* values alone because the fold
    // compares the edit against the goal it already holds.
    return { kind: 'rebuild', reason: 'the host edited the goal definition, which only the host can replay' }
  }
  // A phase change at the next revision: the one snapshot a replay can produce
  // from the host's own values.
  const operation = phaseOperation(current.goal.phase, remote.phase)
  if (operation === undefined) {
    return {
      kind: 'rebuild',
      reason: `no single phase change goes from ${current.goal.phase} to ${remote.phase} at the next revision`,
    }
  }
  // Two transitions the fold validates beyond the phase pair itself, checked
  // here so a repair that would be rejected becomes a rebuild instead. A
  // rejected repair is the one outcome worse than a rebuild: it latches the
  // failure this module exists to clear.
  if (remote.phase === 'blocked' && remote.blockedReason === undefined) {
    return { kind: 'rebuild', reason: 'the host reports a blocked goal with no reason to replay' }
  }
  if (remote.phase === 'active' && remote.roundsStarted >= remote.maxGoalRounds) {
    return { kind: 'rebuild', reason: 'the host reports a resumed goal with an exhausted round budget' }
  }
  events.push({
    type: 'goal/change',
    data: snapshotChange(remote, operation, version),
    goalId: remote.id,
    revision: remote.revision,
  })
  return { kind: 'repair', events }
}

/**
 * Whether a synthesized repair event carries everything the fold needs.
 *
 * Called before anything is appended: a repair event the fold rejects is worse
 * than no repair at all. `applyGoalProjection` would latch the rejection into
 * `failure`, converting a cosmetic divergence into the permanent freeze this
 * whole module exists to undo.
 *
 * @param event - one planned event.
 * @returns whether the event is well formed for the fold, and asserts what it claims.
 */
export function repairableEvent(event: GoalRepairEvent): boolean {
  const data = event.data
  if (event.type === 'user/message') {
    const source = data['source'] as { kind?: unknown; goalId?: unknown; revision?: unknown; round?: unknown } | undefined
    if (source === undefined || source.kind !== 'goal') return false
    if (source.goalId !== event.goalId || source.revision !== event.revision) return false
    if (typeof source.round !== 'number' || !Number.isSafeInteger(source.round) || source.round < 1) return false
    return Array.isArray(data['content']) && data['content'].length > 0
  }
  if (data['kind'] !== 'goal/change') return false
  if (typeof data['version'] !== 'number') return false
  if (data['operation'] === 'clear') {
    const cleared = data['cleared'] as { id?: unknown; revision?: unknown } | undefined
    return cleared !== undefined && cleared.id === event.goalId && cleared.revision === event.revision
  }
  const goal = data['goal'] as { id?: unknown; revision?: unknown } | undefined
  return goal !== undefined && goal.id === event.goalId && goal.revision === event.revision
}

/** Whether two goals describe the same objective and round budget. */
function sameDefinition(local: GoalProjectionState, remote: RemoteGoalView): boolean {
  return local.goal.objective === remote.objective
    && local.goal.maxGoalRounds === remote.maxGoalRounds
}

/**
 * The text of one replayed goal round.
 *
 * It mirrors the producer's own prompt (`dsh-goal-round-driver`'s
 * `renderGoalRoundPrompt`) closely enough that the transcript reads the same
 * and the turn renders as a goal round rather than as an empty card: the
 * mirrored log keeps this message for as long as the Session exists, and the
 * user will scroll past it.
 *
 * A repair is a reconstruction, not a recording — the original text is in the
 * host's log, not in the view this side can read — so the wording says so.
 *
 * @param objective - the goal's objective.
 * @param round - the round number being replayed.
 * @param maxGoalRounds - the goal's round budget.
 * @returns the message body.
 */
function roundPrompt(objective: string, round: number, maxGoalRounds: number): string {
  return '<goal_round>\n'
    + `Objective: ${JSON.stringify(objective)}\n`
    + `Round: ${String(round)}/${String(maxGoalRounds)}\n\n`
    + 'Continue working toward the objective in this same session. Treat the current workspace, '
    + 'tool results, and durable session state as authoritative; inspect them instead of assuming '
    + 'earlier narration is still current. Make concrete progress and verify the result. Before '
    + 'claiming completion, gather evidence that the whole objective is achieved, read the current '
    + 'goal, and mark it complete. If work remains, leave the goal active for the next round. Follow '
    + 'the configured goal-tool policy before reporting a blocker.\n'
    + '</goal_round>'
}

/**
 * The single operation that moves `from` to `to` at the next revision.
 *
 * `edit`, `create` and `clear` are excluded on purpose: they are not phase
 * moves, and a synthesized one would have to reproduce a decision the host made
 * (a new objective) that the readable view no longer contains.
 *
 * @param from - phase this side folded.
 * @param to - phase the host reports.
 * @returns the operation, or undefined when no single operation reaches `to`.
 */
function phaseOperation(
  from: GoalProjectionState['goal']['phase'],
  to: RemoteGoalView['phase'],
): 'pause' | 'resume' | 'complete' | 'block' | undefined {
  if (to === 'paused') return from === 'active' ? 'pause' : undefined
  if (to === 'active') return from === 'paused' || from === 'blocked' ? 'resume' : undefined
  if (to === 'complete') return from !== 'complete' ? 'complete' : undefined
  if (to === 'blocked') return from === 'active' ? 'block' : undefined
  return undefined
}

/** Build the `create` snapshot the fold accepts for one fresh host goal. */
function createChange(remote: RemoteGoalView, version: number): Record<string, unknown> {
  return {
    kind: 'goal/change',
    version,
    operation: 'create',
    goal: {
      id: remote.id,
      revision: remote.revision,
      objective: remote.objective,
      phase: remote.phase,
      maxGoalRounds: remote.maxGoalRounds,
      ...remote.blockedReason === undefined ? {} : { blockedReason: remote.blockedReason },
    },
    roundsStarted: remote.roundsStarted,
    createdAt: remote.createdAt,
    updatedAt: remote.updatedAt,
  }
}

/**
 * Build one snapshot change from the host's own view.
 *
 * Every field is taken from the host rather than computed: the fold validates
 * `createdAt` equality, a non-decreasing `updatedAt`, and the exact
 * `roundsStarted` counter, so a locally invented timestamp is a rejected event
 * and a latched fold.
 *
 * @param remote - the host's view after the change.
 * @param operation - the phase move being replayed.
 * @param version - the change version this log already speaks.
 */
function snapshotChange(
  remote: RemoteGoalView,
  operation: 'pause' | 'resume' | 'complete' | 'block',
  version: number,
): Record<string, unknown> {
  return {
    kind: 'goal/change',
    version,
    operation,
    goal: {
      id: remote.id,
      revision: remote.revision,
      objective: remote.objective,
      phase: remote.phase,
      maxGoalRounds: remote.maxGoalRounds,
      ...remote.blockedReason === undefined ? {} : { blockedReason: remote.blockedReason },
    },
    roundsStarted: remote.roundsStarted,
    createdAt: remote.createdAt,
    updatedAt: remote.updatedAt,
  }
}

/**
 * Build the `clear` tombstone that empties this side's fold.
 *
 * The tombstone names the *next* revision and must not precede the current
 * goal's `updatedAt`, so both come from the local fold rather than the clock:
 * a tombstone stamped before the goal it clears is rejected, and a rejected
 * tombstone latches the fold.
 *
 * @param local - the goal this side folded.
 * @param version - the change version this log already speaks.
 */
function clearChange(local: GoalProjectionState, version: number): Record<string, unknown> {
  return {
    kind: 'goal/change',
    version,
    operation: 'clear',
    cleared: { id: local.goal.id, revision: local.goal.revision + 1 },
    clearedAt: Math.max(local.updatedAt, Date.now()),
  }
}
