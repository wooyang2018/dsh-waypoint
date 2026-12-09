/**
 * The clipboard write both copy actions share.
 *
 * Two menu entries copy a value — a mirrored Session's remote id, and a
 * workspace's remote path — and they had drifted: the first reported a refused
 * write through a toast, the second swallowed the rejection and said nothing, so
 * the same failure made one entry explain itself and the other look dead. The
 * two now call `copyText`, and these cases pin the contract the callers rely on:
 * a boolean, never a throw.
 *
 * The refusal is real on both hosts rather than a defensive branch: a browser
 * rejects `writeText` outside a secure context or after a denied permission, and
 * the DSH desktop shell grants every permission except `media`, so a locked
 * workstation or a policy can still produce one. What neither host does is
 * remove `navigator.clipboard` — hence the "absent" case below is about an
 * environment without a DOM at all, which the mirror adapters also run under.
 *
 * @module test/client/clipboard
 */
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { copyText } from '../../src/client/clipboard.ts'
import { installClipboardDouble } from '../support/host-double.ts'

const saved = { navigator: (globalThis as { navigator?: unknown }).navigator }

afterEach(() => {
  if (saved.navigator === undefined) delete (globalThis as { navigator?: unknown }).navigator
  else Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true })
})

describe('copying to the clipboard', () => {
  it('reports success and writes the exact text', async () => {
    const clipboard = installClipboardDouble()
    try {
      assert.equal(await copyText('/home/me/project'), true)
      assert.deepEqual(clipboard.written, ['/home/me/project'],
        'the value is copied verbatim, with no trimming or quoting')
    } finally { clipboard.restore() }
  })

  it('reports a refused write instead of throwing', async () => {
    // The caller's only signal is this boolean, and the menu entry has no other
    // way to distinguish "copied" from "refused". A rejection escaping here would
    // surface as an unhandled rejection in a click handler nobody awaits.
    const clipboard = installClipboardDouble({ refuse: true })
    try {
      assert.equal(await copyText('anything'), false)
      assert.deepEqual(clipboard.written, [], 'nothing was written')
    } finally { clipboard.restore() }
  })

  it('reports a page with no clipboard API at all', async () => {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
    assert.equal(await copyText('anything'), false,
      'an environment without a clipboard is a refusal, not a crash')
  })

  it('reports an environment with no navigator at all', async () => {
    delete (globalThis as { navigator?: unknown }).navigator
    assert.equal(await copyText('anything'), false,
      'the mirror adapters call this under `node --test`, where navigator is undefined')
  })
})
