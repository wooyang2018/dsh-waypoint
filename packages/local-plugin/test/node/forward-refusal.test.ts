/**
 * Which ssh failures may be retried on another local port.
 *
 * `planLocalPort` binds the port to ask whether it is free and then releases it;
 * `ssh -L` binds it later, with `ExitOnForwardFailure=yes`. Losing that gap is
 * ordinary on a busy machine, and the caller's fix — pick again — is only
 * correct for that one refusal. These cases pin the boundary, because the failure
 * mode of getting it wrong is a retry loop over a problem no port can solve: a
 * refused key, an unreachable host, or a remote-side bind all read as "could not
 * forward" and none of them improve on a second attempt.
 *
 * @module test/forward-refusal
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isLocalBindRefusal, localPortWasTaken } from '../../src/ssh/forward.ts'
import { LocalError } from '../../src/errors.ts'

describe('recognising a lost local port', () => {
  it('matches the two phrasings that mean the local port was taken', () => {
    // Measured against the OpenSSH builds on Linux and macOS: the first is the
    // common one, the second appears when the bind reaches the socket layer
    // instead of the forward layer (a port already held by a listener with
    // SO_REUSEADDR off).
    assert.equal(isLocalBindRefusal('bind [127.0.0.1]:5173: Address already in use'), true)
    assert.equal(isLocalBindRefusal('cannot listen to port: 5173'), true)
  })

  it('does not claim a remote-side refusal is a local one', () => {
    // `Could not request local forwarding` is deliberately not matched: it also
    // covers the remote end refusing, and a remote problem does not move by
    // choosing another local port. Retrying it would hide the cause.
    for (const stderr of [
      'Could not request local forwarding.',
      'channel 0: open failed: administratively prohibited',
      'Permission denied (publickey).',
      'connect_to 127.0.0.1 port 22: failed.',
      '',
    ]) {
      assert.equal(isLocalBindRefusal(stderr), false, `${stderr || '(empty)'} must not be retryable`)
    }
  })

  it('reads the mark off the failure, not off its message', () => {
    // The caller must not re-implement the phrase matching: that is how the two
    // copies drift, and a drifted copy either retries a refused key or refuses to
    // retry a lost port.
    const marked = new LocalError('port/forward-failed', 'anything at all', {
      details: { localPort: 5_173, localPortInUse: true },
    })
    const unmarked = new LocalError('port/forward-failed', 'Address already in use')
    assert.equal(localPortWasTaken(marked), true, 'the detail is the signal')
    assert.equal(localPortWasTaken(unmarked), false, 'a matching sentence alone is not')
    assert.equal(localPortWasTaken(new Error('Address already in use')), false, 'nor is a plain Error')
    assert.equal(localPortWasTaken(undefined), false)
  })
})
