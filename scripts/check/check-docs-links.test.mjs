/**
 * The documentation link check must fail on the mistakes it exists for.
 *
 * `check-docs-links.mjs` runs from `pretypecheck`, so a false negative here is invisible: the gate
 * goes green while a reader follows a dead link. Each case below is one way a reference rots —
 * a renamed file, a renamed heading, a page nobody indexed — plus the two parser details that
 * decide whether a real reference is seen at all (a wrapped link label, and a `#` line inside a
 * fenced example).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  anchorsOf,
  checkDocumentation,
  describeProblem,
  relativeLinksOf,
  slugOf,
} from './check-docs-links.mjs'

/**
 * Write one fixture tree and remove it when the body finishes.
 *
 * @param {Record<string, string>} files Path to contents, relative to a fresh temporary root.
 * @returns {{ root: string, cleanup: () => void }} The root and its teardown.
 */
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-docs-'))
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

describe('heading slugs', () => {
  it('matches what GitHub does to the text', () => {
    assert.equal(slugOf('The mirrored Session'), 'the-mirrored-session')
    assert.equal(slugOf('9. Compaction: how the card is rebuilt'), '9-compaction-how-the-card-is-rebuilt')
    assert.equal(slugOf('The `@` menu'), 'the--menu')
    assert.equal(slugOf('`sessions.create(seed)`'), 'sessionscreateseed')
    assert.equal(slugOf('重启远端 DSH'), '重启远端-dsh')
  })
})

describe('anchors one file defines', () => {
  it('skips fenced examples and numbers repeated headings', () => {
    const anchors = anchorsOf([
      '# Title',
      '',
      '```sh',
      '# not a heading',
      '```',
      '',
      '## Section',
      '## Section',
      '### Closing sequence ###',
    ].join('\n'))
    assert.deepEqual([...anchors], ['title', 'section', 'section-1', 'closing-sequence'])
  })
})

describe('links one file carries', () => {
  it('reads a wrapped label as one link, and ignores examples in fences', () => {
    const links = relativeLinksOf([
      '- [a label that ends the',
      '  line](docs/target.md) — a description',
      // A badge is an image inside a link; the parser reports the image's own target, which is
      // the one that has to exist in this repository.
      '- [![badge](x.svg)](https://example.com)',
      '- [titled](docs/other.md "Title")',
      '',
      '```md',
      '[ignored](docs/nowhere.md)',
      '```',
      '[anchor](#a-heading)',
    ].join('\n'))
    assert.deepEqual(links.map(link => [link.target, link.line]), [
      ['docs/target.md', 1],
      ['x.svg', 3],
      ['docs/other.md', 4],
      ['#a-heading', 9],
    ])
  })
})

describe('the check itself', () => {
  it('passes a tree whose links and anchors resolve', () => {
    const { root, cleanup } = fixture({
      'README.md': '- [Guide](docs/guide.md#the-rule)\n- [Record](docs/specs/record.md)\n',
      'README.zh.md': '- [指南](docs/guide.md)\n- [记录](docs/specs/record.md)\n',
      'docs/guide.md': '# Guide\n\n## The rule\n\nSee [the record](specs/record.md).\n',
      'docs/specs/record.md': '# Record\n',
    })
    try {
      const result = checkDocumentation({ root })
      assert.deepEqual(result.problems, [])
      assert.equal(result.files, 4)
    } finally {
      cleanup()
    }
  })

  it('reports a missing file, a missing anchor, and a page nobody indexed', () => {
    const { root, cleanup } = fixture({
      'README.md': '- [Guide](docs/guide.md#renamed)\n- [Gone](docs/missing.md)\n',
      'README.zh.md': '- [指南](docs/guide.md)\n',
      'docs/guide.md': '# Guide\n',
      'docs/orphan.md': '# Orphan\n',
    })
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem).sort()
      assert.deepEqual(messages, [
        'README.md:1 → docs/guide.md#renamed (no heading in that file has this anchor)',
        'README.md:1 → docs/orphan.md (this page does not link to it)',
        'README.md:2 → docs/missing.md (no such file or directory)',
        'README.zh.md:1 → docs/orphan.md (this page does not link to it)',
      ])
    } finally {
      cleanup()
    }
  })

  it('checks an in-page anchor against the same file', () => {
    // The most common link in a long page points at one of its own headings, which is also the
    // one a renamed section breaks without touching another file.
    const { root, cleanup } = fixture({
      'README.md': '- [Page](docs/page.md)\n',
      'README.zh.md': '- [页面](docs/page.md)\n',
      'docs/page.md': '# Page\n\nSee [the rule](#the-rule) and [the other](#gone).\n\n## The rule\n',
    })
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem)
      assert.deepEqual(messages, [
        'docs/page.md:3 → #gone (no heading in that file has this anchor)',
      ])
    } finally {
      cleanup()
    }
  })

  it('fails when an index page is missing', () => {
    const { root, cleanup } = fixture({ 'README.md': '# dsh-waypoint\n', 'docs/a.md': '# A\n' })
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem).sort()
      assert.deepEqual(messages, [
        'README.md:1 → docs/a.md (this page does not link to it)',
        'README.zh.md:1 → README.zh.md (the index page is missing)',
      ])
    } finally {
      cleanup()
    }
  })

  it('reads markdown under .github, and checks the anchors a link makes into it', () => {
    // A pull-request template is a document with headings; a link to one of them
    // rots the same way any other anchor does. Both directions have to hold: the
    // template is scanned for anchors, and its own links are checked.
    const { root, cleanup } = fixture({
      'README.md': '- [Guide](docs/guide.md)\n',
      'README.zh.md': '- [指南](docs/guide.md)\n',
      'docs/guide.md': [
        '# Guide',
        '',
        'See [the checklist](../.github/pull_request_template.md#checklist)',
        'and [the missing one](../.github/pull_request_template.md#renamed).',
        '',
      ].join('\n'),
      '.github/pull_request_template.md': '# Template\n\n## Checklist\n',
    })
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem)
      assert.deepEqual(messages, [
        'docs/guide.md:4 → ../.github/pull_request_template.md#renamed (no heading in that file has this anchor)',
      ])
    } finally {
      cleanup()
    }
  })

  it('reports an anchor on a markdown file no scan reads', () => {
    // `examples/` is not part of the documentation set, so nothing indexes its
    // headings. That used to be silent: the anchor was skipped, and a renamed
    // heading in a page readers are pointed at could not break the gate.
    const { root, cleanup } = fixture({
      'README.md': '- [Guide](docs/guide.md)\n',
      'README.zh.md': '- [指南](docs/guide.md)\n',
      'docs/guide.md': '# Guide\n\nSee [the example](../examples/notes.md#the-rule).\n',
      'examples/notes.md': '# Notes\n\n## Something else\n',
    })
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem)
      assert.deepEqual(messages, [
        'docs/guide.md:3 → ../examples/notes.md#the-rule '
          + '(that document is not scanned, so its anchors cannot be checked)',
      ])
    } finally {
      cleanup()
    }
  })
})

describe('this repository', () => {
  it('has no broken reference, and both READMEs name every page', () => {
    const { files, problems } = checkDocumentation()
    assert.deepEqual(problems.map(describeProblem), [])
    assert.ok(files >= 20, `expected the whole documentation set, saw ${String(files)} files`)
  })
})
