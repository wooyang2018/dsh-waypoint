/**
 * The remote Session id offered beside the native copy action.
 *
 * The menu's own **Copy Session ID** is DSH's, and it copies the id the row is
 * stored under here — the local projection. The id a remote-side tool or the
 * Session that runs on the host answers to is a different value, and only this
 * plugin knows the mapping. These cases drive the contribution at the seam the
 * menu plugin uses: registration shape, when it declines, what it copies, and
 * that it reports a failed write instead of rejecting.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { installSessionIdCopy } from '../../src/client/session-id-copy.ts'
import { zh } from '../../src/client/locale.ts'

const toasts: string[] = []
/**
 * The attributes of each toast, in the order they were shown.
 *
 * A toast is the only report several actions have (`session-id-copy`'s failure
 * path is one), so whether assistive technology announces it is part of the
 * behaviour rather than of the styling. This records what `showToast` set so the
 * case can assert it.
 */
const toastAttributes: Array<Record<string, string>> = []
const written: string[] = []
let clipboardFails = false
const original = {
  document: (globalThis as { document?: unknown }).document,
  window: (globalThis as { window?: unknown }).window,
  navigator: (globalThis as { navigator?: unknown }).navigator,
}

beforeEach(() => {
  toasts.length = 0
  toastAttributes.length = 0
  written.length = 0
  clipboardFails = false
  Object.defineProperty(globalThis, 'document', {
    value: {
      createElement: () => {
        const attributes: Record<string, string> = {}
        toastAttributes.push(attributes)
        return {
          style: {} as Record<string, string>,
          textContent: '',
          setAttribute: (name: string, value: string) => { attributes[name] = value },
          remove() {},
        }
      },
      body: { append: (node: { textContent: string }) => { toasts.push(node.textContent) } },
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', { value: { setTimeout: () => 0 }, configurable: true })
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: async (text: string) => {
          written.push(text)
          if (clipboardFails) throw new Error('clipboard denied')
        },
      },
    },
    configurable: true,
  })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'document', { value: original.document, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: original.window, configurable: true })
  Object.defineProperty(globalThis, 'navigator', { value: original.navigator, configurable: true })
})

/** Let the action's lookup and `.then` settle before asserting. */
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

/** One resolved menu action, as the overlay would present it. */
interface Action {
  readonly id: string
  readonly label: string
  readonly run: () => void
}

/** The contribution the installer registers, narrowed to what these cases read. */
interface Contribution {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly resolve: (
    target: { sessionId: string; displayTitle: string },
  ) => readonly Action[] | Promise<readonly Action[]>
}

/**
 * Install over recording fakes.
 *
 * @param mirror - what `sessionMirror` answers: a live mirror, a draft (host but
 *   no remote Session), an ordinary local Session, or an unreachable Host.
 * @param options.menuService - false mounts the scope without `contextMenus`,
 *   which is what a composition lacking the menu plugin looks like.
 * @returns the registered contributions, the first one, and the row resolver.
 */
function harness(
  mirror: 'live' | 'draft' | 'none' | 'error',
  options: { menuService?: boolean } = {},
): {
  contributions: Contribution[]
  only: () => Contribution
  resolveRow: (sessionId: string) => Promise<readonly Action[]>
} {
  const contributions: Contribution[] = []
  const ctx = {
    inject(keys: string[], callback: (scope: unknown) => void) {
      void keys
      callback({
        effect: (fn: () => unknown) => fn(),
        ...options.menuService === false ? {} : {
          contextMenus: {
            register(contribution: Contribution) {
              contributions.push(contribution)
              return () => {}
            },
          },
        },
      })
    },
  }
  const api = {
    sessionMirror: async (id: string) => {
      void id
      if (mirror === 'none') return null
      if (mirror === 'error') throw new Error('host unreachable')
      return {
        hostId: 'host-1',
        hostLabel: 'server-a',
        remoteSessionId: mirror === 'draft' ? '' : 'remote-1',
      }
    },
  }
  installSessionIdCopy(ctx as never, api as never, ((key: keyof typeof zh) => zh[key]) as never)
  const only = (): Contribution => {
    const [contribution] = contributions
    if (contribution === undefined) throw new Error('no contribution was registered')
    return contribution
  }
  const resolveRow = async (sessionId: string): Promise<readonly Action[]> =>
    await only().resolve({ sessionId, displayTitle: 'a session' })
  return { contributions, only, resolveRow }
}

/** The one action a resolving row must answer with. */
function onlyAction(actions: readonly Action[]): Action {
  const [action] = actions
  if (action === undefined) throw new Error('no action was offered')
  return action
}

describe('the remote-id copy action', () => {
  it('registers one contribution beside the native copy item', () => {
    const h = harness('live')
    assert.equal(h.contributions.length, 1)
    const contribution = h.only()
    assert.equal(contribution.target, 'session')
    assert.equal(contribution.id, 'waypoint.remoteSessionId')
    // The native Copy Session ID is 450 and archive is 600; this sits between
    // them so it reads as a sibling of the copy it complements.
    assert.ok(contribution.order > 450 && contribution.order < 600, 'order must sit beside the native item')
  })

  it('offers the remote id and copies it', async () => {
    const h = harness('live')
    const action = onlyAction(await h.resolveRow('session-mirror'))
    assert.equal(action.id, 'copy-remote')
    assert.equal(action.label, zh['menu.copyRemoteSessionId'])
    // The label names no host: a removed host record comes back as an id in the
    // label field, and a name that is really an id is worse than no name.
    assert.ok(!action.label.includes('server-a'), 'the label must not name the host')
    action.run()
    await settle()
    assert.deepEqual(written, ['remote-1'])
    assert.deepEqual(toasts, [zh['toast.remoteSessionIdCopied']])
  })

  it('offers nothing for a draft, which has no remote Session yet', async () => {
    assert.deepEqual(await harness('draft').resolveRow('session-draft'), [])
  })

  it('offers nothing for an ordinary local Session', async () => {
    assert.deepEqual(await harness('none').resolveRow('session-local'), [])
  })

  it('offers nothing when the Host cannot answer, and never rejects', async () => {
    // A rejected provider becomes a persistent error card in the overlay, so an
    // unreachable Host must read as "this action does not apply".
    assert.deepEqual(await harness('error').resolveRow('session-unknown'), [])
  })

  it('reports a failed clipboard write instead of throwing', async () => {
    const h = harness('live')
    const action = onlyAction(await h.resolveRow('session-mirror'))
    clipboardFails = true
    action.run()
    await settle()
    assert.deepEqual(written, ['remote-1'], 'the write must be attempted')
    assert.deepEqual(toasts, [zh['toast.sessionIdCopyFailed']])
  })

  it('announces its toast to assistive technology', async () => {
    // The toast is the *only* report either path of this action has: a successful
    // copy and a refused clipboard write both end in one line that disappears
    // after six seconds. A bare `<div>` is invisible to a screen reader, so a
    // blind user pressed the entry and got no confirmation at all — the action
    // read as a no-op. `role="status"` + `aria-live="polite"` is what makes the
    // line audible, and `aria-atomic` is what makes it read as one sentence
    // rather than as a fragment when the text is set after insertion.
    const h = harness('live')
    onlyAction(await h.resolveRow('session-mirror')).run()
    await settle()
    assert.deepEqual(toasts, [zh['toast.remoteSessionIdCopied']])
    assert.equal(toastAttributes.length, 1, 'one toast was built')
    const attributes = toastAttributes[0]!
    assert.equal(attributes.role, 'status', 'a status region is announced')
    assert.equal(attributes['aria-live'], 'polite',
      'polite, so a confirmation does not interrupt a sentence being read')
    assert.equal(attributes['aria-atomic'], 'true',
      'atomic, so the whole message is read once instead of as a changed fragment')
  })

  it('registers nothing when the composition has no context-menu service', () => {
    assert.deepEqual(harness('live', { menuService: false }).contributions, [])
  })
})
