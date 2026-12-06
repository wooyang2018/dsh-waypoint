/**
 * The release body has to be the whole section, and only the section.
 *
 * `release-notes.mjs` decides where one version's entries end by looking for the
 * next `## ` heading. A fenced code block inside the section can contain a line
 * that looks exactly like one — a changelog entry that shows the heading format
 * it is warning about is the natural way to write that warning — and the scan
 * stopped there. The GitHub release body was then cut in half with nothing
 * failing: the extractor printed a non-empty body, so the preflight's "the
 * release notes render" check was green.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { changelogBounds, changelogSection } from './release-notes.mjs'

/**
 * A CHANGELOG whose newer section carries a fenced example with a heading in it.
 *
 * @returns {string} The document text.
 */
function changelogWithFencedHeading() {
  return [
    '# Changelog',
    '',
    '## 1.3.0',
    '',
    '- the first entry',
    '',
    'Do not date the heading:',
    '',
    '```md',
    '## 1.2.2 — 2026-11-21',
    '```',
    '',
    '- the second entry, after the example',
    '',
    '## 1.2.1',
    '',
    '- the previous release',
    '',
  ].join('\n')
}

describe('changelogBounds', () => {
  it('runs a section to the next real heading, not to one inside a fenced example', () => {
    const bounds = changelogBounds('1.3.0', changelogWithFencedHeading())
    assert.ok(bounds !== undefined)
    assert.match(bounds.body, /the first entry/u)
    assert.match(bounds.body, /the second entry, after the example/u, 'the body was cut at the fenced heading')
    assert.equal(
      bounds.body.includes('the previous release'),
      false,
      'the body must not run into the next section',
    )
  })

  it('still stops at a heading that follows a closed fence', () => {
    const text = [
      '## 1.3.0',
      '',
      '```sh',
      'pnpm build',
      '```',
      '',
      '- the entry',
      '',
      '## 1.2.1',
      '',
      '- older',
      '',
    ].join('\n')
    const body = changelogBounds('1.3.0', text)?.body ?? ''
    // The section keeps its own fenced example; what it must not keep is the next
    // section's first line.
    assert.equal(body.endsWith('- the entry'), true, body)
    assert.equal(body.includes('older'), false)
  })

  it('starts at the real heading, not at one inside a fenced example above it', () => {
    // The same walk, asked at the other end. An example that shows the heading
    // shape sat above the section, and the fence-blind start read the example as
    // the section: the body it produced was example text plus everything after the
    // closing fence, which is what a release would have published.
    const text = [
      '# Changelog',
      '',
      'Shown for reference:',
      '',
      '```md',
      '## 1.3.0',
      '- an example entry',
      '```',
      '',
      '## 1.3.0',
      '',
      '- the release',
      '',
    ].join('\n')
    const bounds = changelogBounds('1.3.0', text)
    assert.ok(bounds !== undefined)
    assert.equal(bounds.start, 9, 'the section starts at the real heading')
    assert.equal(bounds.body, '- the release', 'the example is not part of the body')
  })

  it('carries an unterminated fence to the end of the file, as a reader would', () => {
    // Nothing closes the block, so every later line is example text; a `## `
    // inside it is not a heading and must not end the section.
    const text = ['## 1.3.0', '', '```md', '## not a heading', '- still the body', ''].join('\n')
    assert.match(changelogBounds('1.3.0', text)?.body ?? '', /still the body/u)
  })

  it('answers with the section, and refuses an empty one', () => {
    assert.equal(changelogSection('1.3.0', changelogWithFencedHeading()).ok, true)
    const empty = changelogSection('1.3.0', '## 1.3.0\n\n## 1.2.1\n\n- older\n')
    assert.equal(empty.ok, false)
  })
})
