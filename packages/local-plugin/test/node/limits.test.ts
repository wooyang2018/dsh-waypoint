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
import {
  MAX_FORWARDED_FILE_BYTES,
  MAX_FORWARDED_FILE_MB,
  MAX_FORWARDED_PROMPT_BYTES,
  MAX_FORWARDED_PROMPT_MB,
  assertForwardedPromptBudget,
  measureForwardedPrompt,
} from '../../src/limits.ts'
import { LocalError } from '../../src/errors.ts'
import { UI_TEXT_KEYS } from '../../src/messages.ts'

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

describe('forwarded prompt budget', () => {
  it('uses the remote agent prompt body cap itself, not a second literal', () => {
    assert.equal(MAX_FORWARDED_PROMPT_BYTES, AGENT_PROMPT_BODY_BYTES)
    assert.equal(MAX_FORWARDED_PROMPT_MB, 12)
    assert.equal(MAX_FORWARDED_PROMPT_MB, MAX_FORWARDED_PROMPT_BYTES / MIB)
  })

  it('counts images and files together by their encoded base64 payload', () => {
    const image = Buffer.alloc(MIB, 7).toString('base64')
    const file = Buffer.alloc(2 * MIB, 9).toString('base64')
    const budget = measureForwardedPrompt([
      { type: 'text' },
      { type: 'image', data: image, name: 'one.png' },
      { type: 'file', data: file, name: 'two.bin' },
    ])
    assert.equal(budget.encodedBytes, image.length + file.length)
    assert.equal(budget.limitBytes, MAX_FORWARDED_PROMPT_BYTES)
    assert.equal(budget.exceeded, false)
    assert.deepEqual(budget.names, ['one.png', 'two.bin'])
  })

  it('accepts the exact cap but refuses one base64 character more', () => {
    const exact = { type: 'image', data: 'A'.repeat(MAX_FORWARDED_PROMPT_BYTES), name: 'exact.png' }
    assert.equal(measureForwardedPrompt([exact]).exceeded, false, 'equal to the cap is still admissible')
    const over = measureForwardedPrompt([
      exact,
      { type: 'file', data: 'B', name: 'trigger.txt' },
    ])
    assert.equal(over.exceeded, true)
    assert.equal(over.encodedBytes, MAX_FORWARDED_PROMPT_BYTES + 1)
    assert.deepEqual(over.names, ['exact.png', 'trigger.txt'])
  })

  it('accounts multiple images without per-image limits and names unnamed parts', () => {
    // rc5 admits up to 20 images, none individually capped here. Sixteen 1 MiB
    // images are already over 12 MiB once base64-encoded.
    const each = Buffer.alloc(MIB, 3).toString('base64')
    const images = Array.from({ length: 16 }, () => ({
      type: 'image' as const,
      data: each,
    }))
    const budget = measureForwardedPrompt(images)
    assert.equal(budget.encodedBytes, 16 * each.length)
    assert.equal(budget.exceeded, true, 'images share the prompt cap with files')
    assert.equal(budget.names[0], 'image 1', 'an unnamed image is still named in the report')
    assert.equal(budget.names[15], 'image 16')
  })

  it('assertForwardedPromptBudget accepts a fitting list and throws the named localized refusal otherwise', () => {
    // Fitting: silent and returns nothing.
    assert.equal(assertForwardedPromptBudget([
      { type: 'text' },
      { type: 'image', data: 'AAA', name: 'small.png' },
    ]), undefined)
    // Over: LocalError with the stable ui key and params the locale copy consumes.
    assert.throws(
      () => assertForwardedPromptBudget([
        { type: 'image', data: 'A'.repeat(MAX_FORWARDED_PROMPT_BYTES), name: 'a.png' },
        { type: 'file', data: 'B', name: 'b.txt' },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'request/invalid')
        assert.equal(error.retryable, false)
        assert.equal(error.ui?.key, 'error.mirrorPromptTooLarge')
        assert.ok((UI_TEXT_KEYS as readonly string[]).includes('error.mirrorPromptTooLarge'), 'the ui key is registered')
        assert.deepEqual(error.ui?.params, { limit: 12, names: 'a.png, b.txt' })
        assert.equal(error.details.encodedBytes, MAX_FORWARDED_PROMPT_BYTES + 1)
        assert.match(error.message, /12 MB forward prompt limit.*a\.png, b\.txt/u)
        return true
      },
    )
  })
})
