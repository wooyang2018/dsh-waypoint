/**
 * The queue surface one mirrored Agent exposes its Session's dock.
 *
 * A mirrored Session keeps no queue of its own. The queue is the remote Agent's
 * inbox — the input it holds between turns and steps — and it reaches this side
 * two ways, in this order of authority:
 *
 * 1. the owner's own answer, read through `forwardPending`
 *    (`/sessions/:id/pending`), which is the queue as it stands right now;
 * 2. the `agent/inbox/spliced` events the remote wrote, replayed into this log
 *    and folded by the `inbox` projection — the same fold the dock renders, and
 *    the only answer that survives a restart or a disconnected host.
 *
 * This module used to *write* the queue: every enqueue, edit and removal appended
 * a splice here, so the local log held a queue the remote had never accepted and
 * `updateQueue` could only answer from it. That is gone. The splices this side
 * reads are the remote's, and a mutation travels to the machine that owns the
 * item.
 *
 * @module dsh-waypoint/mirror/inbox
 */

import type { MirrorInbox, MirrorQueues } from './types.ts'

/**
 * Read the queue a mirrored Session currently has.
 *
 * Both readers answer `undefined` when they have nothing to say — a Session with
 * no materialized remote, a host that cannot be asked, a composition with no
 * `sessionProjections` — and that is not a failure: the next reader in line
 * answers instead.
 */
export type QueueReader = () => MirrorQueues | undefined

/**
 * Build the queue surface for one mirrored Session.
 *
 * @param readPending - the owning host's queue, when this mount has read it. It
 *   wins because it is the live answer: the projection is a replay of splices the
 *   host has already given up on delivering by other means.
 * @param readProjection - the Session's `inbox` projection. This is the offline
 *   answer, and the only one after a restart.
 */
export function createMirrorInbox(readPending: QueueReader, readProjection: QueueReader): MirrorInbox {
  const own: { 'next-turn': unknown[]; 'next-step': unknown[] } = { 'next-turn': [], 'next-step': [] }
  const queues = (): MirrorQueues => readPending() ?? readProjection() ?? own
  const list = (target: 'next-turn' | 'next-step'): readonly unknown[] => queues()[target]

  return {
    get 'next-turn'() { return list('next-turn') },
    get 'next-step'() { return list('next-step') },
    get nextTurn() { return list('next-turn') },
    get nextStep() { return list('next-step') },
    get hasPending() {
      const current = queues()
      return current['next-turn'].length > 0 || current['next-step'].length > 0
    },
    /**
     * Never true, and that is the point.
     *
     * A removal is the owning host's to make: it appends the splice that takes the
     * item out, and the replay is what makes this side agree. Answering `true`
     * here would report a removal that has not happened anywhere — the
     * local-queue illusion this inbox no longer keeps.
     * @param id - identity of the queued message.
     * @returns always false: nothing was changed here.
     */
    remove(id) {
      void id
      return false
    },
    /** Same rule as {@link remove}: the edit belongs to the owning host. */
    replace(id, message) {
      void id
      void message
      return false
    },
    /** Same rule as {@link remove}: the insertion belongs to the owning host. */
    splice(target, start, deleteCount, inserted) {
      void target
      void start
      void deleteCount
      void inserted
      return []
    },
    /**
     * A no-op, deliberately.
     *
     * DSH's own `agent.cancel` clears the inbox unless the caller keeps it, and
     * the remote's cancel already preserves the queue: the messages the user typed
     * are still waiting on the machine that will run them. Clearing here would
     * delete the only visible copy of input nobody has sent yet.
     */
    clear() {},
  }
}
