/**
 * Refusing `/export` on a mirrored Session, and leaving feedback to the host.
 *
 * `/export` reaches the browser through the export download controller, which
 * does not pass through the Host's command executor: without a client-side
 * refusal the header menu would download from a projection the remote never
 * keeps. Feedback used to be refused here too; its writes now travel to the
 * host, so the dialog opens for a materialized mirror as it does for a local
 * Session, and the Host-side forwarding decides where the record lands.
 *
 * These cases drive the patched services at the seam the patch works at: a
 * known materialized mirror must be refused for export with a toast, anything
 * the lookup cannot prove mirrored must fall through to the stock behaviour.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { installMirrorCommandRefusals } from '../../src/client/mirror-command-refusals.ts'

const toasts: string[] = []
const original = {
  document: (globalThis as { document?: unknown }).document,
  window: (globalThis as { window?: unknown }).window,
}

beforeEach(() => {
  toasts.length = 0
  Object.defineProperty(globalThis, 'document', {
    value: {
      // `showToast` marks its node as a live region, so the double must accept
      // attributes; a toast nothing announces is not a report.
      createElement: () => ({
        style: {} as Record<string, string>,
        textContent: '',
        setAttribute() {},
        remove() {},
      }),
      body: { append: (node: { textContent: string }) => { toasts.push(node.textContent) } },
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', { value: { setTimeout: () => 0 }, configurable: true })
})

afterEach(() => {
  Object.defineProperty(globalThis, 'document', { value: original.document, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: original.window, configurable: true })
})

/** Let the refusal's lookup and `.then` settle before asserting. */
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

/**
 * Install the refusals over recording fake services.
 *
 * @param mirror - what `sessionMirror` answers: a live mirror, a draft (host but
 *   no remote Session), an ordinary local Session, or an unreachable Host.
 * @returns the recorded calls and the two services the patch replaced.
 */
function harness(mirror: 'live' | 'draft' | 'none' | 'error') {
  const calls: string[] = []
  const feedbackUi = { openSession: (id: string) => { calls.push(`feedback:${id}`) } }
  const download = { async download(id: string) { calls.push(`download:${id}`) } }
  const ctx = {
    inject(keys: string[], callback: (scope: unknown) => void) {
      void keys
      callback({
        effect: (fn: () => unknown) => fn(),
        feedbackUi,
        sessionLogDownload: download,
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
  installMirrorCommandRefusals(ctx as never, api as never, ((key: string) => key) as never)
  return { calls, feedbackUi, download }
}

describe('session feedback on a mirrored Session', () => {
  it('opens the dialog for a materialized mirror now that feedback is forwarded', async () => {
    const h = harness('live')
    h.feedbackUi.openSession('session-mirror')
    await settle()
    assert.deepEqual(toasts, [])
    assert.deepEqual(h.calls, ['feedback:session-mirror'])
  })

  it('opens the dialog for an ordinary local Session', async () => {
    const h = harness('none')
    h.feedbackUi.openSession('session-local')
    await settle()
    assert.deepEqual(toasts, [])
    assert.deepEqual(h.calls, ['feedback:session-local'])
  })

  it('opens the dialog for a draft, which is still this machine\'s Session', async () => {
    const h = harness('draft')
    h.feedbackUi.openSession('session-draft')
    await settle()
    assert.deepEqual(toasts, [])
    assert.deepEqual(h.calls, ['feedback:session-draft'])
  })

  it('falls through when the Host cannot answer', async () => {
    // An unreachable Host proves nothing about ownership. The dialog opens and
    // the Host-side refusal still stops a materialized mirror from recording.
    const h = harness('error')
    h.feedbackUi.openSession('session-unknown')
    await settle()
    assert.deepEqual(toasts, [])
    assert.deepEqual(h.calls, ['feedback:session-unknown'])
  })
})

describe('export on a mirrored Session', () => {
  it('refuses the download with a toast naming the remote UI', async () => {
    const h = harness('live')
    await h.download.download('session-mirror')
    await settle()
    assert.deepEqual(toasts, ['error.mirrorExportUnsupported'])
    assert.deepEqual(h.calls, [], 'no download may start')
  })

  it('starts the download for an ordinary local Session', async () => {
    const h = harness('none')
    await h.download.download('session-local')
    await settle()
    assert.deepEqual(toasts, [])
    assert.deepEqual(h.calls, ['download:session-local'])
  })

  it('starts the download for a draft', async () => {
    const h = harness('draft')
    await h.download.download('session-draft')
    await settle()
    assert.deepEqual(h.calls, ['download:session-draft'])
  })
})
