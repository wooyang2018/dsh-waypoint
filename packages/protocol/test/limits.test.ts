/**
 * The two wire caps both ends of the tunnel read.
 *
 * Each used to be written once per side, so nothing made the copies agree: the
 * prompt body cap existed only in the agent and the local forwarding limit was a
 * hand-derived second literal, and the terminal buffer was stated in the agent's
 * history trim and again in the local controller's `maxBufferedBytes`. These
 * cases pin the values and the arithmetic the local side derives from them, so a
 * raise that forgets one side fails here instead of on a user's attachment.
 *
 * @module test/limits
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AGENT_PROMPT_BODY_BYTES, AGENT_TERMINAL_BUFFER_BYTES } from '../src/index.ts'

const MIB = 1024 * 1024

/** Exact base64 length for `bytes` input bytes: 4 characters per 3-byte group, padded. */
function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3)
}

describe('protocol wire limits', () => {
  it('caps a prompt body at 12 MiB', () => {
    assert.equal(AGENT_PROMPT_BODY_BYTES, 12 * MIB)
  })

  it('keeps the cap divisible by four, so deriving 3/4 of it stays exact', () => {
    // `MAX_FORWARDED_FILE_BYTES` in the local plugin is `cap * 3 / 4`. A cap that
    // is not a multiple of four would make that expression fractional even
    // though the constant in force is a whole number of bytes.
    assert.equal(AGENT_PROMPT_BODY_BYTES % 4, 0)
  })

  it('admits 9 MiB of payload once base64 expands it by 4/3', () => {
    const payload = 9 * MIB
    assert.ok(
      base64Length(payload) <= AGENT_PROMPT_BODY_BYTES,
      `${base64Length(payload)} encoded bytes must fit in ${AGENT_PROMPT_BODY_BYTES}`,
    )
    // And 10 MiB is the first whole megabyte that does not: 9 is the largest the
    // local plugin may forward, which is what makes its derived limit 9 MiB.
    assert.ok(base64Length(10 * MIB) > AGENT_PROMPT_BODY_BYTES)
  })

  it('caps a terminal attach buffer at 512 KiB', () => {
    assert.equal(AGENT_TERMINAL_BUFFER_BYTES, 512 * 1024)
  })
})
