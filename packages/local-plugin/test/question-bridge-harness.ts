/**
 * A local question card, as DSH's UI opens one, for the question-bridge suites.
 *
 * The mirror never sees the card itself: it awaits the `user-questions/request`
 * waterfall and reads whatever the listener resolves. These helpers make that
 * listener behave like the real one where it matters to these suites — the card
 * rejects when the request's signal aborts, so "closed" is distinguishable from
 * "still waiting".
 *
 * @module test/question-bridge-harness
 */

import assert from 'node:assert/strict'

/** One local card a fake `user-questions/request` listener opened. */
export interface Card {
  /** Answer with one option label, the way a click would. */
  readonly answer: (selected: string[]) => void
  /** Whether this card has already been closed. */
  readonly aborted: () => boolean
}

/**
 * Install a local card per question.
 *
 * The card rejects when the request's signal aborts, because that is what the real
 * one does — and it is the only way a test can tell "this card was closed" from
 * "this card is still waiting".
 *
 * @param ctx - fixture context whose waterfall this listener joins.
 * @param opened - receives every card, in the order the questions arrived.
 * @returns a disposer for the listener.
 */
export function openCards(
  ctx: { on: (name: never, listener: never, options: never) => () => void },
  opened: Card[],
): () => void {
  return ctx.on('user-questions/request' as never, ((request: { signal: AbortSignal }) => {
    let stopped = false
    return new Promise((resolve, reject) => {
      opened.push({
        answer: selected => { resolve({ answers: [{ id: 'q1', selected }] }) },
        aborted: () => stopped,
      })
      // A closed card rejects, which is what makes `#dispatchQuestion` record
      // `cancelled` instead of waiting forever.
      request.signal.addEventListener('abort', () => {
        stopped = true
        reject(new Error('the card was closed'))
      }, { once: true })
    })
  }) as never, { global: true } as never)
}

/** Wait for a condition the mirror satisfies on its own turn queue. */
export async function waitFor(check: () => boolean, message: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}
