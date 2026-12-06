/**
 * The local forwarding limit is derived from the agent's body cap.
 *
 * It used to be a second literal, reasoned about by hand against a number in
 * another package. Nothing compared them, so the pair could be raised out of
 * step and the visible result was a file the prompt path accepted and the
 * command path refused. These cases hold the derivation in place: encoding the
 * largest forwarded file must fit the agent's own cap, and the advertised
 * megabyte figure must stay a whole number the copy can print.
 *
 * @module test/limits
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AGENT_PROMPT_BODY_BYTES } from '@dsh-waypoint/protocol'
import { MAX_FORWARDED_FILE_BYTES, MAX_FORWARDED_FILE_MB } from '../../src/limits.ts'

const MIB = 1024 * 1024

/** Exact base64 length for `bytes` input bytes: 4 characters per 3-byte group, padded. */
function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3)
}

describe('forwarded file limit', () => {
  it('fits inside the agent prompt body cap after base64 expansion', () => {
    assert.ok(
      MAX_FORWARDED_FILE_BYTES * 4 / 3 <= AGENT_PROMPT_BODY_BYTES,
      `${MAX_FORWARDED_FILE_BYTES} payload bytes exceed the ${AGENT_PROMPT_BODY_BYTES}-byte body cap once encoded`,
    )
  })

  it('stays the largest whole megabyte the cap admits', () => {
    assert.equal(MAX_FORWARDED_FILE_MB, 9)
    assert.equal(MAX_FORWARDED_FILE_BYTES, 9 * MIB)
    // One more whole megabyte would not fit, so the derived number is a ceiling
    // rather than a copy of whatever the cap happened to allow.
    assert.ok(base64Length(MAX_FORWARDED_FILE_BYTES + MIB) > AGENT_PROMPT_BODY_BYTES)
  })

  it('pins the derivation itself, not just its current value', () => {
    assert.equal(MAX_FORWARDED_FILE_BYTES, Math.floor(AGENT_PROMPT_BODY_BYTES * 3 / 4))
    assert.equal(MAX_FORWARDED_FILE_MB, MAX_FORWARDED_FILE_BYTES / MIB)
  })
})
