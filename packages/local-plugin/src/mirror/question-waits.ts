/**
 * The table of question waits the bridge holds, and the tombstones it reads back.
 *
 * One remote question, one local card, one abort handle. The handle is otherwise
 * unreachable — the dispatch is blocked on it and nothing else knows which card a
 * question id belongs to — so an `expired` frame or a `snapshot` has to reach it
 * through here. That is the whole job: it is a second-keyed map plus the rule for
 * what a closed card leaves behind, and it needs nothing from the mirror beyond a
 * logger, which is why it is a module of its own.
 *
 * @module dsh-waypoint/mirror/question-waits
 */

import type { Context } from '@deepseek-ai/cordis'
import type { MirrorRuntime, QuestionWait } from './types.ts'

/** The waits one process holds, keyed by host and then by remote question id. */
export class QuestionWaits {
  readonly #ctx: Context
  /**
   * The local wait each in-flight question is holding, keyed by host and remote
   * question id.
   *
   * Kept so an expiry frame can abort exactly the card whose window closed. The
   * wait is otherwise unreachable: the dispatch blocks on it, and nothing else
   * knows which question a given card belongs to.
   *
   * The host is part of the key because a question id belongs to the *remote*
   * that minted it, not to this process. Keyed on the id alone, an expiry reported
   * by one host aborted another host's card for the same id, and that abort path
   * reports `cancelled` unless its own runtime carries a tombstone — so a question
   * still pending on the second host was answered with "the user did not answer".
   * The queue next door is already keyed by host and Session; this table has to be
   * at least as narrow.
   */
  #questionWaits = new Map<string, Map<string, QuestionWait>>()

  constructor(ctx: Context) {
    this.#ctx = ctx
  }

  /**
   * Record one question's local wait, so an expiry or a `snapshot` can reach it.
   *
   * A question id is unique within one agent process (`docs/internals/protocol.md`), which is
   * what makes one wait per id per host total. If that invariant is ever broken, a
   * second card silently takes the first one's place and neither frame can say
   * which Session an expiry meant — so the collision is named rather than left
   * invisible. Re-dispatching the *same* card (a reconnect replay) is not a
   * collision and stays silent.
   */
  open(hostId: string, questionId: string, wait: QuestionWait): void {
    const waits = this.#questionWaits.get(hostId)
    if (waits === undefined) {
      this.#questionWaits.set(hostId, new Map([[questionId, wait]]))
      return
    }
    const held = waits.get(questionId)
    if (held !== undefined && held.runtime !== wait.runtime) {
      this.#ctx.logger.warn(
        'dsh-waypoint: two Sessions on %s both hold question %s (%s, %s); a frame naming that id cannot tell them apart',
        hostId,
        questionId,
        held.runtime.record.remoteSessionId,
        wait.runtime.record.remoteSessionId,
      )
    }
    waits.set(questionId, wait)
  }

  /**
   * Remove one question's wait and hand it back.
   *
   * Both callers need the entry rather than only the removal: the expiry and the
   * `snapshot` each abort it themselves, with their own reason, so the card's
   * composer clears with the explanation that actually applies.
   */
  take(hostId: string, questionId: string): QuestionWait | undefined {
    const waits = this.#questionWaits.get(hostId)
    const wait = waits?.get(questionId)
    if (waits === undefined || wait === undefined) return undefined
    waits.delete(questionId)
    if (waits.size === 0) this.#questionWaits.delete(hostId)
    return wait
  }

  /**
   * The question ids one host currently has a card open for.
   *
   * The `snapshot` frame needs the whole set rather than one lookup: it is the
   * difference between "this card is still the remote's" and "this card is a
   * leftover from a stream that ended".
   */
  ids(hostId: string): ReadonlySet<string> {
    const waits = this.#questionWaits.get(hostId)
    return waits === undefined ? new Set<string>() : new Set(waits.keys())
  }

  /**
   * The open card for one tool call, across every host.
   *
   * A `tool/result` names the call, not the remote question id, so this is the
   * only route from a replayed answer to the card it closes. Tool call ids come
   * from the asking model and are unique per call, so scanning every host is
   * unambiguous in practice; the alternative — a second index — would have to be
   * kept in step with `open`/`take` for one caller.
   * @param callId - tool call the card was opened for.
   * @returns that card's wait, or `undefined` when nothing is showing it.
   */
  byCallId(callId: string): QuestionWait | undefined {
    for (const waits of this.#questionWaits.values()) {
      for (const wait of waits.values()) {
        if (wait.callId === callId) return wait
      }
    }
    return undefined
  }

  /**
   * Every open card, across every host.
   *
   * The counterpart of {@link byCallId} for a request whose wire shape carries no
   * call id at all: `plan review` and the legacy blocking `ask_user_question` both
   * arrive without one, so an answered browser can only be matched to "the card
   * open on that runtime".
   * @returns every wait currently held.
   */
  all(): readonly QuestionWait[] {
    return [...this.#questionWaits.values()].flatMap(waits => [...waits.values()])
  }

  /**
   * Record that the remote no longer holds this question.
   *
   * The abort path in the dispatch reports `cancelled` unless its runtime carries
   * this marker, and `cancelled` claims the user declined a question the remote
   * may still be waiting on. Two sources set it: an `expired` frame (the window
   * closed) and a `snapshot` that omits an open card (the remote forgot it, which
   * is what a restart does to its pending table).
   *
   * Only the card's own runtime is marked. The dispatch that will read the marker
   * is the one that opened the card, so marking its siblings would leave entries
   * no code ever removes.
   * @param runtime - the runtime whose card is being closed.
   * @param questionId - the question the remote dropped.
   */
  gone(runtime: MirrorRuntime, questionId: string): void {
    runtime.expiredQuestions.add(questionId)
  }
}
