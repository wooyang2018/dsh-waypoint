/**
 * One door to the local `sessionProjections` service, for the keys the mirror reads.
 *
 * `ctx.get('sessionProjections')` is untyped in the pinned DSH release — the
 * service is not declared in any package the plugin depends on — so every reader
 * used to restate the same structural cast and then narrow the answer by hand.
 * Seven of those copies is seven places a release could change the shape and only
 * one would be fixed.
 *
 * This module keeps the cast in exactly one function and gives each key a guard
 * that decides what a usable answer looks like. A missing service, a missing
 * `stateOf`, or a projection that answers with a shape this release does not
 * describe all end at `undefined`, which every caller already treats as "no
 * answer" — the same fallback the test doubles rely on.
 *
 * @module dsh-waypoint/mirror/projections
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { MirrorQueues } from './types.ts'

/** The projection keys the mirror reads, spelled as the service spells them. */
export const PROJECTION_KEYS = {
  inbox: 'inbox',
  turnBoundary: 'turnBoundary',
  agentPreset: 'agentPreset',
  modelSelection: 'modelSelection',
  sandboxMode: 'sandboxMode',
  goal: 'goal',
} as const

/** One of {@link PROJECTION_KEYS}. */
export type ProjectionKey = (typeof PROJECTION_KEYS)[keyof typeof PROJECTION_KEYS]

/** The local `modelSelection` projection, as far as the mirror reads it. */
export interface ModelSelectionState {
  readonly pending?: unknown
  readonly lastUsed?: unknown
}

/** The local `sandboxMode` projection, as far as the mirror reads it. */
export type ProjectedSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/**
 * What this module needs from a composition: one service, by name.
 *
 * Deliberately not `Context`. Every reader here wanted `sessionProjections` and
 * nothing else, but taking the whole composition meant each caller had to hold a
 * `Context` to ask — so a method that only reads a projection still could not
 * leave `service.ts`. This is the smallest shape that answers the question, and
 * both a real `Context` and a test double satisfy it.
 */
export interface ProjectionSource {
  get(name: 'sessionProjections'): unknown
}

/**
 * What the projection service answers for one Session and one key.
 *
 * `unknown` on purpose: this is the only place the untyped lookup is declared,
 * and the answer is not usable until one of the guards below accepts it.
 *
 * @param source - composition holding the service, when it holds one.
 * @param session - local Session the projection folds.
 * @param key - projection to read.
 * @returns the raw projection state, or undefined when nothing answers.
 */
export function readProjection(source: ProjectionSource, session: Session, key: ProjectionKey): unknown {
  const projections = source.get('sessionProjections') as {
    stateOf?: (session: Session, key: string) => unknown
  } | undefined
  return projections?.stateOf?.(session, key)
}

/** Whether a projection answer is a record this module can read fields off. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * The pending input one Session holds, or undefined when the answer is not a queue.
 *
 * The projection's state is the two lists themselves in the pinned release. A
 * later release that nests them beside other bookkeeping must change this
 * function; the release-adaptation checklist is where that belongs, not a second
 * shape guessed at each caller. A host that answers with a different shape is not
 * a queue the mirror can act on: the caller keeps its own arrays rather than
 * editing the wrong list.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session whose queue is wanted.
 * @returns the two queues, or undefined when no usable projection answers.
 */
export function inboxState(source: ProjectionSource, session: Session): MirrorQueues | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.inbox)
  if (!isRecord(state)) return undefined
  const nextTurn = state['next-turn']
  const nextStep = state['next-step']
  if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return undefined
  return { 'next-turn': nextTurn, 'next-step': nextStep }
}

/**
 * What the local `turnBoundary` projection answers, as far as the mirror reads it.
 *
 * `openTurnStartSeq` is the seq of the `turn/start` that opened a turn, and is
 * explicitly `null` once that turn ends — so a caller asking whether a turn is
 * open reads "no projection" and "says closed" the same way, and neither is ever
 * a reason to write anything.
 */
export interface TurnBoundaryState {
  readonly openTurnStartSeq?: unknown
}

/**
 * Whether a turn is open locally, and where it started.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the boundary, or undefined when the projection does not describe one.
 */
export function turnBoundaryState(source: ProjectionSource, session: Session): TurnBoundaryState | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.turnBoundary)
  return isRecord(state) ? state : undefined
}

/**
 * The Agent preset a draft is bound to.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the preset id, or undefined when the projection names none.
 */
export function agentPresetState(source: ProjectionSource, session: Session): string | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.agentPreset)
  return typeof state === 'string' && state !== '' ? state : undefined
}

/**
 * The selection the user asked for, as the projection records it.
 *
 * Both candidates stay `unknown`: one is the selection queued for the next request
 * and the other the last one used, and this release carries no declaration for
 * either. The caller is what decides whether a candidate is a selection.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the two candidates, or undefined when the projection does not describe them.
 */
export function modelSelectionState(source: ProjectionSource, session: Session): ModelSelectionState | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.modelSelection)
  return isRecord(state) ? state : undefined
}

/**
 * The sandbox mode the Session runs under.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the mode, or undefined when the projection names another one.
 */
export function sandboxModeState(source: ProjectionSource, session: Session): ProjectedSandboxMode | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.sandboxMode)
  return state === 'read-only' || state === 'workspace-write' || state === 'danger-full-access'
    ? state
    : undefined
}

/** The goal a Session currently holds, as its durable projection folds it. */
export interface GoalProjectionState {
  readonly goal: {
    readonly id: string
    readonly revision: number
    readonly objective: string
    readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
    readonly maxGoalRounds: number
    readonly blockedReason?: { readonly code: string; readonly message: string }
  }
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * What the local `goal` projection holds, including the freeze it may have hit.
 *
 * The fold is strict: `@deepseek-ai/dsh-goal` latches the first event it cannot
 * place into `failure` and then answers every later event with the *same* state,
 * so this side's goal stops following the host for the rest of the Session's
 * life — silently, because the frozen value is a perfectly valid-looking goal.
 * Reading `failure` is how a caller learns the difference between "the host has
 * no goal" and "this side stopped listening", which are the same `current: null`
 * otherwise.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the projection state, or undefined when the projection is not readable.
 */
export function goalProjectionState(source: ProjectionSource, session: Session): {
  readonly current: GoalProjectionState | null
  readonly failure: string | null
} | undefined {
  const state = readProjection(source, session, PROJECTION_KEYS.goal)
  if (!isRecord(state)) return undefined
  const failure = state['failure']
  if (failure !== null && typeof failure !== 'string') return undefined
  const current = goalProjectionCurrent(state['current'])
  // A shape this module cannot read is "no answer", exactly like a missing
  // service: the caller treats it as `undefined` rather than as an empty goal.
  if (current === undefined) return undefined
  return { current, failure }
}

/** Narrow one projected `current` value, or undefined when it is not that shape. */
function goalProjectionCurrent(value: unknown): GoalProjectionState | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const goal = value['goal']
  if (!isRecord(goal)) return undefined
  const { id, revision, objective, phase, maxGoalRounds, blockedReason } = goal
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
  if (typeof objective !== 'string' || objective === '') return undefined
  if (phase !== 'active' && phase !== 'paused' && phase !== 'blocked' && phase !== 'complete') return undefined
  if (typeof maxGoalRounds !== 'number' || !Number.isSafeInteger(maxGoalRounds) || maxGoalRounds < 1) return undefined
  const roundsStarted = value['roundsStarted']
  const createdAt = value['createdAt']
  const updatedAt = value['updatedAt']
  if (typeof roundsStarted !== 'number' || !Number.isSafeInteger(roundsStarted) || roundsStarted < 0) return undefined
  if (typeof createdAt !== 'number' || typeof updatedAt !== 'number') return undefined
  return {
    goal: {
      id,
      revision,
      objective,
      phase,
      maxGoalRounds,
      ...blockedReason === undefined
        ? {}
        : { blockedReason: blockedReason as { code: string; message: string } },
    },
    roundsStarted,
    createdAt,
    updatedAt,
  }
}
