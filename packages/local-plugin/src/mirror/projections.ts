/**
 * One door to the local `sessionProjections` service, for the five keys the mirror reads.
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
import type { AbandonedTurnBoundary } from './recovery.ts'
import type { MirrorQueues } from './types.ts'

/** The projection keys the mirror reads, spelled as the service spells them. */
export const PROJECTION_KEYS = {
  inbox: 'inbox',
  turnBoundary: 'turnBoundary',
  agentPreset: 'agentPreset',
  modelSelection: 'modelSelection',
  sandboxMode: 'sandboxMode',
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
 * Whether a turn is open locally, and where it started.
 *
 * @param source - composition holding the projection service.
 * @param session - local Session to inspect.
 * @returns the boundary, or undefined when the projection does not describe one.
 */
export function turnBoundaryState(source: ProjectionSource, session: Session): AbandonedTurnBoundary | undefined {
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
