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
      // A badge is an image inside a link; both halves have to exist in this
      // repository, so both are reported. The outer target used to be invisible:
      // `INLINE_LINK` started at the inner `[`, reported the image, and consumed
      // the outer `](…)` as part of the same match.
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
      // Gathered by a second pass, so it lands after the first pass's matches.
      ['https://example.com', 3],
    ])
  })

  it('reads an angle-bracketed destination, which markdown uses for spaces', () => {
    // `[a](<b c.md>)` is the standard way to point at a path with a space, and
    // the old pattern did not match it at all — not even to report it. A link
    // that is never seen is worse than one that fails: the gate says the file is
    // clean, and the dead target is found by a reader.
    assert.deepEqual(
      relativeLinksOf('[a](<docs/a page.md>)').map(link => link.target),
      ['docs/a page.md'],
    )
    assert.deepEqual(
      relativeLinksOf('![shot](<screenshots/one two.png>)').map(link => link.target),
      ['screenshots/one two.png'],
    )
    // And the bracket form still has to parse the same file a bare target does.
    assert.deepEqual(
      relativeLinksOf('[bare](docs/a.md)\n[spaced](<docs/a page.md>)').map(link => link.target),
      ['docs/a.md', 'docs/a page.md'],
    )
  })

  it('reports the outer target of a thumbnail link', () => {
    // The shape a maintainer reaches for when a small image should open the big
    // one: both files have to exist, and before this only the thumbnail was
    // checked.
    assert.deepEqual(
      relativeLinksOf('[![thumb](img/small.png)](img/large.png)').map(link => link.target),
      ['img/small.png', 'img/large.png'],
    )
    // A badge row, which is what README.md actually has: the badge target is
    // external and the wrapper is external, so neither fails — but neither is
    // silently dropped either, which is what `EXTERNAL` filters on.
    assert.deepEqual(
      relativeLinksOf('[![build](https://ci.test/b.svg)](https://ci.test/run)').map(link => link.target),
      ['https://ci.test/b.svg', 'https://ci.test/run'],
    )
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

describe('line-number citations', () => {
  /**
   * A page set that satisfies the two index invariants.
   *
   * The citation cases are about one rule, so the fixture carries the minimum a
   * document set needs to reach them: both READMEs naming the one page.
   *
   * @param {Record<string, string>} pages Extra files under `docs/`.
   * @returns {Record<string, string>} The whole tree.
   */
  const withPage = pages => ({
    // Every index names every scanned page, and `docs/README.md` is a scanned page
    // as well as an index — so the two root files have to link to it too.
    'README.md': '- [Docs](docs/README.md)\n- [Guide](docs/guide.md)\n',
    'README.zh.md': '- [文档](docs/README.md)\n- [指南](docs/guide.md)\n',
    // `docs/README.md` is an index too, so a fixture that omits it is not a
    // repository this gate accepts — the page it links must be the one under test.
    'docs/README.md': '- [Guide](guide.md)\n',
    'docs/guide.md': '# Guide\n\nProse.\n',
    ...pages,
  })

  it('fails on a citation that names a line, in both spellings', () => {
    // The number is what goes stale: every refactor moves the code and leaves the
    // offset pointing at whatever took its place. 38 of 57 citations in
    // `docs/internals/` had become wrong before this became a gate.
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\nSee `packages/local-plugin/src/mirror/service.ts:123`'
        + ' and the range `service.ts:4-9`.\n',
    }))
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem)
      assert.deepEqual(messages, [
        'docs/guide.md:3 → packages/local-plugin/src/mirror/service.ts:123 '
          + '(cites a line number; name the symbol instead)',
        'docs/guide.md:3 → service.ts:4-9 (cites a line number; name the symbol instead)',
      ])
    } finally {
      cleanup()
    }
  })

  it('accepts a path with no line, and an anchor or port that is not a line', () => {
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\nSee `packages/local-plugin/src/mirror/service.ts`, '
        + '`docs/guide.md#4-two-parts`, `127.0.0.1:6948`, `12:30`, and `https://example.com/a:12`.\n',
    }))
    try {
      assert.deepEqual(checkDocumentation({ root }).problems.map(describeProblem), [])
    } finally {
      cleanup()
    }
  })

  it('fails on a bare :123 citation inside an inline code span, including a range', () => {
    // `development.md` promises both spellings are rejected; the old pattern only
    // matched the `file.ts:123` form, so `:123` sitting on its own in backticks
    // reached the docs gate unchallenged.
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\nSee `:123` and `:4-9`.\n',
    }))
    try {
      const messages = checkDocumentation({ root }).problems.map(describeProblem)
      assert.deepEqual(messages, [
        'docs/guide.md:3 → `:123` (cites a line number; name the symbol instead)',
        'docs/guide.md:3 → `:4-9` (cites a line number; name the symbol instead)',
      ])
    } finally {
      cleanup()
    }
  })

  it('does not mistake a port, a clock time, or a with-ext path for a bare line citation', () => {
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\nBind `127.0.0.1:6948` at `12:30`, open `https://example.com/a:12`, '
        + 'and use `pnpm test:unit` or `foo:123` (a name, not a citation).\n',
    }))
    try {
      assert.deepEqual(checkDocumentation({ root }).problems.map(describeProblem), [])
    } finally {
      cleanup()
    }
  })

  it('ignores a fenced block, so the rule can show what it rejects', () => {
    // `development.md` has to be able to print the spelling this rule forbids, and
    // a fenced block is how the rest of the gate already marks an example.
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\n```text\nservice.ts:123\n```\n',
    }))
    try {
      assert.deepEqual(checkDocumentation({ root }).problems.map(describeProblem), [])
    } finally {
      cleanup()
    }
  })

  it('leaves the changelog alone', () => {
    // An entry saying which line a bug lived on describes the tree at that
    // release. Rewriting it would be editing history to match a file that has
    // since moved.
    const { root, cleanup } = fixture(withPage({
      'CHANGELOG.md': '## 1.0.0\n\n- Fixed `packages/local-plugin/src/mirror/service.ts:123`, which returned early.\n',
    }))
    try {
      assert.deepEqual(checkDocumentation({ root }).problems.map(describeProblem), [])
    } finally {
      cleanup()
    }
  })

  it('ignores a bare citation inside a fenced block too', () => {
    const { root, cleanup } = fixture(withPage({
      'docs/guide.md': '# Guide\n\n```text\n`:123`\n```\n',
    }))
    try {
      assert.deepEqual(checkDocumentation({ root }).problems.map(describeProblem), [])
    } finally {
      cleanup()
    }
  })
})

describe('this repository', () => {
  it('has no broken reference, and every index names every page', () => {
    const { files, problems } = checkDocumentation()
    assert.deepEqual(problems.map(describeProblem), [])
    assert.ok(files >= 20, `expected the whole documentation set, saw ${String(files)} files`)
  })
})
