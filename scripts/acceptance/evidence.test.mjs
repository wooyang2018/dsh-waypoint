/**
 * The alarm for {@link validateCitation}.
 *
 * The judgement path is where a model's answer becomes a verdict, and its failure
 * mode is specific: an answer that sounds right and cites something that does not
 * exist. Each case below is a shape that would otherwise pass — a screenshot name
 * off by one, a sequence number from a different run, a path that walks out of the
 * run directory — because "the file name looked plausible" is exactly what a
 * language model is good at producing.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateCitation } from './evidence.mjs'

/** A run directory with one screenshot and one transcript-shaped artifact. */
function runDir() {
  const dir = mkdtempSync(join(tmpdir(), 'wp-evidence-'))
  mkdirSync(join(dir, 'shots'), { recursive: true })
  writeFileSync(join(dir, 'shots', '001.png'), 'png')
  writeFileSync(join(dir, 'step7-session-await.json'), JSON.stringify({ events: [{ seq: 4 }, { seq: 41 }] }))
  return dir
}

test('a screenshot inside the run holds', () => {
  const dir = runDir()
  assert.equal(validateCitation('shots/001.png', dir).ok, true)
})

test('a screenshot the run never took is refused', () => {
  const dir = runDir()
  const result = validateCitation('shots/002.png', dir)
  assert.equal(result.ok, false)
  assert.match(String(result.reason), /no such artifact/u)
})

test('a sequence pointer resolves only when the log reached it', () => {
  const dir = runDir()
  assert.equal(validateCitation('step7-session-await.json#seq=41', dir).ok, true)
  const missing = validateCitation('step7-session-await.json#seq=999', dir)
  assert.equal(missing.ok, false)
  assert.match(String(missing.reason), /no event with seq=999/u)
})

test('a pointer into a file that is not JSON is refused', () => {
  const result = validateCitation('shots/001.png#seq=1', runDir())
  assert.equal(result.ok, false)
  assert.match(String(result.reason), /not JSON/u)
})

test('an unsupported pointer is refused rather than guessed', () => {
  const result = validateCitation('shots/001.png#line=3', runDir())
  assert.equal(result.ok, false)
  assert.match(String(result.reason), /only #seq/u)
})

test('a path that walks out of the run is refused', () => {
  const dir = runDir()
  const outside = validateCitation('../README.md', dir)
  assert.equal(outside.ok, false)
  assert.match(String(outside.reason), /outside the run/u)
})

test('an absolute path or a URL is refused', () => {
  const dir = runDir()
  assert.equal(validateCitation('/etc/passwd', dir).ok, false)
  assert.equal(validateCitation('https://example.com/shot.png', dir).ok, false)
  assert.equal(validateCitation('~/shot.png', dir).ok, false)
})

test('an empty citation is refused', () => {
  assert.equal(validateCitation('   ', runDir()).ok, false)
})
