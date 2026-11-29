/**
 * The client's fallback copy for a failure that crossed the RPC boundary.
 *
 * The regression this pins: the browser kept its own subset of the host's error
 * codes, so `port/invalid`, `port/forward-failed` and `mirror/unsupported` —
 * codes the host can localize — rendered as "operation failed" in the panel.
 *
 * @module test/error-copy
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RemoteUiError } from '../../src/client/api.ts'
import { localizedError } from '../../src/client/errors.ts'
import type { CopyKey } from '../../src/client/locale.ts'

/** A translator that echoes the key, so each assertion names the copy it used. */
function t(key: CopyKey): string {
  return key
}

describe('localizedError', () => {
  it('prefers the host ui key over the code table', () => {
    const failure = new RemoteUiError('internal', 'boom', {}, { key: 'error.modelKeyMissing' })
    assert.equal(localizedError(t, failure, 'fallback'), 'error.modelKeyMissing')
  })

  it('maps a code the client used to drop', () => {
    assert.equal(localizedError(t, new RemoteUiError('port/invalid', 'bad port'), 'fallback'), 'error.portInvalid')
    assert.equal(localizedError(t, new RemoteUiError('mirror/unsupported', 'nope'), 'fallback'), 'error.mirrorUnsupported')
  })

  it('keeps the caller fallback for a code it does not know', () => {
    assert.equal(
      localizedError(t, new RemoteUiError('nope/nope', 'x'), 'the operation failed'),
      'the operation failed',
      'error.internal would be less specific than the caller\'s own sentence',
    )
  })
})
