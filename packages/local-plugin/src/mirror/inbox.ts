/**
 * The queue surface one mirrored Agent shows its Session's dock.
 *
 * The Session log owns the queue whenever the `inbox` projection answers for it:
 * a splice this module cannot record must not be reported as done, or the dock
 * keeps a row the mirror no longer holds. When no projection answers — test
 * doubles — the arrays are this inbox's own. `migrateMirrorInbox` is the other
 * half: a draft and its materialized counterpart hold separate inboxes over one
 * Session, and the messages queued before the first prompt have to cross.
 *
 * Moved out of `service.ts` unchanged.
 *
 * @module dsh-waypoint/mirror/inbox
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { messageIdentity } from './events.ts'
import type { MirrorInbox, MirrorQueueTarget, MirrorQueues } from './types.ts'

/**
 * Move one mirror's queued messages onto another Agent's queue.
 *
 * A draft mirror and its materialized counterpart are different Agent objects with
 * separate `MirrorInbox` instances over the same Session, so a message queued
 * before the first prompt lives in the one the flush will never read. Moving the
 * items across — in order, oldest first, through the inbox API so the splice is
 * announced — is what keeps "edit a queued message" true across materialization.
 *
 * @param from - the draft Agent's inbox, drained.
 * @param to - the runtime Agent's inbox, which the flush reads.
 */
export function migrateMirrorInbox(from: MirrorInbox, to: MirrorInbox): void {
  const nextTurn = [...from.nextTurn]
  const nextStep = [...from.nextStep]
  if (nextTurn.length === 0 && nextStep.length === 0) return
  from.clear()
  if (nextTurn.length > 0) to.splice('next-turn', to.nextTurn.length, 0, nextTurn)
  if (nextStep.length > 0) to.splice('next-step', to.nextStep.length, 0, nextStep)
}

/**
 * Build the queue surface for one mirrored Session.
 *
 * @param session - local Session the splices are recorded in.
 * @param readQueues - the Session's `inbox` projection, or undefined when this
 *   composition has none (test doubles). The arrays handed back are then the
 *   inbox's own, exactly as before the projection became the owner.
 */
export function createMirrorInbox(session: Session, readQueues: () => MirrorQueues | undefined): MirrorInbox {
  const own: { 'next-turn': unknown[]; 'next-step': unknown[] } = { 'next-turn': [], 'next-step': [] }
  const queues = (): MirrorQueues => readQueues() ?? own
  /** Whether no projection answers for this Session, so this inbox owns the arrays. */
  const local = (): boolean => readQueues() === undefined
  const list = (target: MirrorQueueTarget): readonly unknown[] => queues()[target]
  const locate = (id: unknown): { target: MirrorQueueTarget; index: number } | undefined => {
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = list(target).findIndex(message => messageIdentity(message) === id)
      if (index >= 0) return { target, index }
    }
    return undefined
  }
  /**
   * Record one splice in the Session log.
   *
   * The log is the queue when a projection answers: a removal this call cannot
   * persist must not be reported as done, or the dock would keep a row the
   * mirror no longer holds — the "bad queued message" this owner exists to
   * prevent.
   * @returns whether the event was accepted.
   */
  const record = (target: MirrorQueueTarget, start: number, inserted: unknown[], removedCount = 0): boolean => {
    try {
      ;(session as unknown as { append(type: string, data: unknown): unknown }).append('agent/inbox/spliced', {
        target,
        start,
        ...removedCount === 0 ? {} : { removedCount },
        inserted,
      })
      return true
    } catch {
      // The local Session may be disposing; leave the projection untouched.
      return false
    }
  }
  const inbox: MirrorInbox = {
    get 'next-turn'() { return list('next-turn') },
    get 'next-step'() { return list('next-step') },
    get nextTurn() { return list('next-turn') },
    get nextStep() { return list('next-step') },
    get hasPending() {
      const current = queues()
      return current['next-turn'].length > 0 || current['next-step'].length > 0
    },
    remove(id) {
      const found = locate(id)
      if (found === undefined) return false
      if (!record(found.target, found.index, [], 1)) return false
      if (local()) own[found.target].splice(found.index, 1)
      return true
    },
    replace(id, message) {
      const found = locate(id)
      if (found === undefined) return false
      if (!record(found.target, found.index, [message], 1)) return false
      if (local()) own[found.target].splice(found.index, 1, message)
      return true
    },
    splice(target, start, deleteCount, inserted) {
      const name: MirrorQueueTarget = target === 'next-turn' ? 'next-turn' : 'next-step'
      const removed = [...list(name).slice(start, start + deleteCount)]
      if (!record(name, start, inserted, removed.length)) return []
      if (local()) own[name].splice(start, deleteCount, ...inserted)
      return removed
    },
    clear() {
      // next-step first, so a cancellation that empties both leaves the same
      // order in the log as the order this method clears them.
      for (const target of ['next-step', 'next-turn'] as const) {
        const count = list(target).length
        if (count === 0) continue
        if (!record(target, 0, [], count)) continue
        if (local()) own[target].length = 0
      }
    },
  }
  return inbox
}
