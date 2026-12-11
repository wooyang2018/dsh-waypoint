/**
 * The claim poll's three behaviours, driven without a browser.
 *
 * The effect body lived in `apply` and read `globalThis`, so nothing could drive
 * it and no suite asserted any of it. Three separate regressions were therefore
 * invisible:
 *
 * - The failure backoff. `backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)` was
 *   one line, and its comment records why it exists: a disconnected host "was
 *   polled twice a second forever, with the failure swallowed". Deleting the
 *   line restored exactly that, and every test stayed green.
 * - The notice filter. A notice belongs to the Session that caused it; showing
 *   it while another conversation is on screen points the user at the wrong
 *   transcript.
 * - The visibility interval. A hidden tab that polled at the steady rate kept a
 *   laptop awake and a host busy for a page nobody was looking at.
 *
 * `installPromotionPoll` takes its scheduler, its document and its Session
 * accessors as parameters, so each case is a plain value assertion about the
 * delay a timer was armed with. The vocabulary follows
 * `test/node/mirror-poll-backoff.test.ts`: the delay doubles per failure, it is
 * capped, and after `dispose` nothing is armed again.
 *
 * @module test/client/promotion-poll
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { HostsApi } from '../../src/client/api.ts'
import { zh } from '../../src/client/locale.ts'
import {
  HIDDEN_MS,
  MAX_BACKOFF_MS,
  STEADY_MS,
  installPromotionPoll,
} from '../../src/client/promotion-poll.ts'

/** One `claimOpenSession` answer, in the shape the poll reads. */
interface ClaimAnswer {
  readonly localSessionId?: string
  readonly sourceSessionId?: string
  readonly notices?: readonly Record<string, unknown>[]
}

/** One scheduled callback, and the delay it was armed with. */
interface Armed {
  readonly callback: () => void
  readonly ms: number
  cancelled: boolean
}

/**
 * A scheduler that records instead of waiting.
 *
 * A case reads the delay a timer was armed with, then fires it. Nothing here
 * touches wall-clock time, so the backoff assertions are exact numbers rather
 * than tolerance windows.
 */
function fakeScheduler() {
  const armed: Armed[] = []
  /** Let one async poll body run to its `await`-driven end. */
  const drain = async (): Promise<void> => {
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
  }
  return {
    armed,
    drain,
    /** The oldest timer still pending, if any. */
    pending(): Armed | undefined {
      return armed.find(entry => !entry.cancelled)
    },
    /** Fire the oldest pending timer, drain the poll, answer its delay. */
    async runNext(): Promise<number> {
      // A poll started by `installPromotionPoll` is in flight before any timer
      // exists, so let it land first.
      await drain()
      const next = armed.find(entry => !entry.cancelled)
      assert.ok(next, 'a timer must be armed before one can be fired')
      next.cancelled = true
      next.callback()
      await drain()
      return next.ms
    },
    cancel(handle: unknown): void {
      const entry = armed.find(candidate => candidate === handle)
      if (entry !== undefined) entry.cancelled = true
    },
    schedule(callback: () => void, ms: number): unknown {
      const entry: Armed = { callback, ms, cancelled: false }
      armed.push(entry)
      return entry
    },
  }
}

/** A fake `document` whose visibility a case can flip. */
function fakeDocument(initial: string = 'visible') {
  const listeners: (() => void)[] = []
  const doc = {
    visibilityState: initial,
    addEventListener(_type: 'visibilitychange', listener: () => void): void { listeners.push(listener) },
    removeEventListener(_type: 'visibilitychange', listener: () => void): void {
      const index = listeners.indexOf(listener)
      if (index !== -1) listeners.splice(index, 1)
    },
  }
  return {
    doc,
    listeners,
    set(state: string): void { doc.visibilityState = state },
    /** Dispatch `visibilitychange` to every registered listener. */
    dispatch(): void { for (const listener of [...listeners]) listener() },
  }
}

/**
 * A translator that resolves against the real dictionary.
 *
 * Echoing the key — the pattern most suites here use — would let a notice render
 * a key that has no copy, which is exactly the failure this poll is the last
 * line of defence against.
 */
function translate(key: string): string {
  return (zh as Record<string, string>)[key] ?? key
}

/** What one configured poll exposes to a case. */
interface Rig {
  readonly scheduler: ReturnType<typeof fakeScheduler>
  readonly view: ReturnType<typeof fakeDocument>
  /** The visible-Session argument of every claim made, in order. */
  readonly claimed: Array<string | undefined>
  readonly opened: string[]
  setSession(session: string | undefined): void
  drain(): Promise<void>
  dispose(): void
}

/**
 * Install one poll over fakes.
 *
 * `answers` is a list of thunks, so a case can fail one call and succeed the
 * next; the last entry repeats forever.
 *
 * @param options - the claim answers, the Session on screen, and the visibility.
 * @returns the rig a case drives.
 */
function rig(options: {
  readonly answers: ReadonlyArray<() => Promise<ClaimAnswer>>
  readonly session?: string
  readonly visibility?: string
}): Rig {
  const scheduler = fakeScheduler()
  const view = fakeDocument(options.visibility)
  const claimed: Array<string | undefined> = []
  const opened: string[] = []
  let session = options.session
  let index = 0
  const api = {
    claimOpenSession: async (visibleSessionId?: string): Promise<ClaimAnswer> => {
      claimed.push(visibleSessionId)
      const next = options.answers[Math.min(index, options.answers.length - 1)]
      index += 1
      return next === undefined ? {} : next()
    },
  } as unknown as Pick<HostsApi, 'claimOpenSession'>
  const dispose = installPromotionPoll(api, translate, {
    schedule: (callback, ms) => scheduler.schedule(callback, ms),
    cancel: handle => { scheduler.cancel(handle) },
    document: view.doc,
    currentSessionId: () => session,
    openSession: id => { opened.push(id) },
  })
  return {
    scheduler,
    view,
    claimed,
    opened,
    setSession: next => { session = next },
    drain: () => scheduler.drain(),
    dispose,
  }
}

/** The toasts `showToast` appended during one case. */
const toastSink: string[] = []
const original = {
  document: (globalThis as { document?: unknown }).document,
  window: (globalThis as { window?: unknown }).window,
}

beforeEach(() => {
  toastSink.length = 0
  Object.defineProperty(globalThis, 'document', {
    value: {
      createElement: () => ({
        style: {} as Record<string, string>,
        textContent: '',
        setAttribute() {},
        remove() {},
      }),
      body: { append: (node: { textContent: string }) => { toastSink.push(node.textContent) } },
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', { value: { setTimeout: () => 0 }, configurable: true })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'document', { value: original.document, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: original.window, configurable: true })
})

describe('the promotion claim poll', () => {
  it('opens the Session the host just promoted', async () => {
    const test = rig({ answers: [async () => ({ localSessionId: 'local-new' })] })
    try {
      // `installPromotionPoll` starts the first poll itself; that is the one the
      // user's page needs before the first interval elapses.
      await test.drain()
      assert.deepEqual(test.opened, ['local-new'])
      assert.ok(test.scheduler.pending(), 'and it arms the next poll')
    } finally { test.dispose() }
  })

  it('polls at the steady interval while the host answers', async () => {
    const test = rig({ answers: [async () => ({})] })
    try {
      assert.equal(await test.scheduler.runNext(), STEADY_MS)
      assert.equal(await test.scheduler.runNext(), STEADY_MS, 'a healthy host keeps the steady interval')
    } finally { test.dispose() }
  })

  it('doubles the wait per failure and caps it, so a dead host is not a request storm', async () => {
    const test = rig({
      answers: [async (): Promise<ClaimAnswer> => { throw new Error('host not connected') }],
    })
    try {
      const delays: number[] = []
      for (let index = 0; index < 8; index += 1) delays.push(await test.scheduler.runNext())
      // The install-time poll already failed once, so the first armed delay is
      // the doubled one, not the steady interval.
      assert.deepEqual(delays, [
        STEADY_MS * 2,
        STEADY_MS * 4,
        STEADY_MS * 8,
        MAX_BACKOFF_MS,
        MAX_BACKOFF_MS,
        MAX_BACKOFF_MS,
        MAX_BACKOFF_MS,
        MAX_BACKOFF_MS,
      ], 'each failure doubles the wait until the ceiling, then holds')
      assert.equal(MAX_BACKOFF_MS, 8_000, 'the ceiling is the documented one')
      assert.ok(MAX_BACKOFF_MS > HIDDEN_MS, 'the ceiling outlasts the hidden interval, or it could not raise it')
    } finally { test.dispose() }
  })

  it('resets the backoff once the host answers again', async () => {
    let fail = true
    const test = rig({
      answers: [async () => {
        if (fail) throw new Error('host not connected')
        return {}
      }],
    })
    try {
      // Three failures: the poll arms 1000, then 2000, then 4000.
      assert.equal(await test.scheduler.runNext(), STEADY_MS * 2)
      assert.equal(await test.scheduler.runNext(), STEADY_MS * 4)
      assert.equal(await test.scheduler.runNext(), STEADY_MS * 8)
      fail = false
      await test.scheduler.runNext()
      assert.equal(test.scheduler.pending()?.ms, STEADY_MS,
        'one answer returns the poll to the steady interval')
    } finally { test.dispose() }
  })

  it('waits the long interval while the page is hidden', async () => {
    const test = rig({ answers: [async () => ({})], visibility: 'hidden' })
    try {
      assert.equal(await test.scheduler.runNext(), HIDDEN_MS, 'a hidden page skips the steady rate')
      assert.notEqual(HIDDEN_MS, STEADY_MS, 'the two intervals must differ or this assertion proves nothing')
    } finally { test.dispose() }
  })

  it('catches up at once when the page becomes visible again', async () => {
    const test = rig({ answers: [async () => ({})], visibility: 'hidden' })
    try {
      await test.drain()
      const before = test.scheduler.armed.length
      test.view.set('visible')
      test.view.dispatch()
      await test.drain()
      const added = test.scheduler.armed.slice(before)
      assert.equal(added.length, 1, 'becoming visible arms exactly one catch-up timer')
      assert.equal(added[0]?.ms, 0, 'and it fires immediately rather than waiting out an interval')
      const hidden = test.scheduler.armed.filter(entry => entry.ms === HIDDEN_MS)
      assert.ok(hidden.every(entry => entry.cancelled), 'the hidden-interval timer it replaced is cancelled')
    } finally { test.dispose() }
  })

  it('does not arm a catch-up timer on becoming hidden', async () => {
    const test = rig({ answers: [async () => ({})] })
    try {
      await test.drain()
      const before = test.scheduler.armed.length
      test.view.set('hidden')
      test.view.dispatch()
      await test.drain()
      assert.equal(test.scheduler.armed.length, before, 'going hidden is not a reason to poll sooner')
    } finally { test.dispose() }
  })

  it('shows a notice only for the Session it belongs to', async () => {
    const test = rig({
      session: 'local-a',
      answers: [async () => ({
        notices: [
          { kind: 'remoteArchiveFailed', localSessionId: 'local-a', ui: { key: 'error.remoteArchiveFailed' } },
          { kind: 'remoteArchiveFailed', localSessionId: 'local-b', ui: { key: 'error.remoteArchiveFailed' } },
        ],
      })],
    })
    try {
      await test.drain()
      // Every notice carries its own localized reference now — a failed archive no
      // longer has a sentence of its own, because it no longer means "hidden here,
      // live there".
      assert.deepEqual(toastSink, [translate('error.remoteArchiveFailed')],
        'the notice for the Session on screen is shown, and only that one')
      assert.equal(test.claimed[0], 'local-a', 'the heartbeat names the visible Session')
    } finally { test.dispose() }
  })

  it('shows nothing when no Session is on screen', async () => {
    const test = rig({
      answers: [async () => ({
        notices: [{ kind: 'remoteArchiveFailed', localSessionId: 'local-a', ui: { key: 'error.remoteArchiveFailed' } }],
      })],
    })
    try {
      await test.drain()
      assert.deepEqual(toastSink, [],
        'a notice with no Session on screen would be reported against whatever is shown next')
    } finally { test.dispose() }
  })

  it('renders a notice through its localized reference, not the host prose', async () => {
    const test = rig({
      session: 'local-a',
      answers: [async () => ({
        notices: [{
          kind: 'promptFailed',
          localSessionId: 'local-a',
          ui: { key: 'error.mirrorPromptFailed' },
        }],
      })],
    })
    try {
      await test.drain()
      assert.deepEqual(toastSink, [zh['error.mirrorPromptFailed']])
      assert.ok(zh['error.mirrorPromptFailed'].length > 0, 'the key must have copy in this locale')
    } finally { test.dispose() }
  })

  it('does not steal focus when the user moved to another Session meanwhile', async () => {
    // A promoted draft names the Session it was created from. If the visible
    // Session is neither that one nor absent, the user navigated away and the
    // new Session must not pull the screen over.
    const test = rig({
      session: 'local-elsewhere',
      answers: [async () => ({ localSessionId: 'local-new', sourceSessionId: 'local-source' })],
    })
    try {
      await test.drain()
      assert.deepEqual(test.opened, [], 'the Session the user is reading must not be replaced')
      // The other direction: back on the source Session, the promotion lands.
      test.setSession('local-source')
      await test.scheduler.runNext()
      assert.deepEqual(test.opened, ['local-new'])
    } finally { test.dispose() }
  })

  it('opens a Session that names no source', async () => {
    // A Session the host created outside a draft has no source, which means
    // "this is the one the user asked for" rather than "leave it alone".
    const test = rig({ session: 'local-elsewhere', answers: [async () => ({ localSessionId: 'local-new' })] })
    try {
      await test.drain()
      assert.deepEqual(test.opened, ['local-new'])
    } finally { test.dispose() }
  })

  it('arms nothing after dispose', async () => {
    const test = rig({ answers: [async () => ({})] })
    await test.drain()
    const armed = test.scheduler.armed.length
    const last = test.scheduler.armed[armed - 1]
    test.dispose()
    assert.equal(test.scheduler.pending(), undefined, 'dispose cancels the timer it armed')
    assert.equal(test.view.listeners.length, 0, 'and removes the visibility listener')
    assert.ok(last !== undefined)
    // A poll that was already due still runs; `active` is what keeps it quiet.
    last.callback()
    await test.drain()
    assert.equal(test.scheduler.pending(), undefined, 'a poll that runs after dispose arms nothing')
  })
})
