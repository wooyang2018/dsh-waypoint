/**
 * Fail when a relative link, an in-page anchor, or a README entry has rotted.
 *
 * The documentation is four directories under `docs/`, and the split deliberately replaced
 * section numbers with cross-page links (`internals/sessions.md#8-归档重命名与-fork`).
 * Nothing type-checks a heading, so renaming one broke every link that named it and the first
 * reader to find out was a person following it. `CHANGELOG` and the design records are history and
 * are scanned too — a link inside an old entry still has to land somewhere.
 *
 * Two invariants ride along, because both are stated as facts elsewhere:
 *
 * - every file under `docs/` is linked from **both** READMEs (`AGENTS.md`: "`README.md` lists
 *   every document"), which is what keeps a new page from shipping unfindable;
 * - an anchor resolves against the target's own headings using GitHub's slug rules, so the check
 *   agrees with what a reader's browser does rather than with a looser guess.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { posix, repoRoot } from '../lib/paths.mjs'
import { isMain } from '../lib/entry.mjs'

/** Root documents scanned for links. `AGENTS.md` is here even though no README links to it. */
const ROOT_DOCUMENTS = [
  'README.md',
  'README.zh.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'RELEASING.md',
  'THIRD_PARTY_NOTICES.md',
  'CHANGELOG.md',
]

/**
 * Directories whose markdown is scanned in full.
 *
 * `.github` is here because a pull-request template is a document people read and
 * link to, and a heading renamed inside it rots exactly like any other anchor.
 */
const SCANNED_DIRECTORIES = ['docs', '.github']

/**
 * The files that must name every document under `docs/`.
 *
 * `docs/README.md` is here because it is the index an agent actually reads while
 * working in this repository, and it was the one nobody checked: `open-items.md`
 * went unlisted for a long time and the gate stayed green, because the two root
 * READMEs carried it. Naming a page in the shopfront and forgetting the directory's
 * own index is exactly the half that a reader inside `docs/` trips over.
 */
const INDEX_DOCUMENTS = ['README.md', 'README.zh.md', 'docs/README.md']

/**
 * The index that is optional in a fixture.
 *
 * A test builds a three-file repository to exercise one rule; requiring it to also
 * carry a full `docs/` index would fail every such fixture for a reason that is not
 * the rule under test. In this repository the file exists, so the check applies.
 */
const INDEX_SELF_INDEX = 'docs/README.md'

/** A line that opens or closes a fenced block. */
const FENCE = /^\s*(?:```|~~~)/u

/**
 * A source citation that names a line: `path/to/file.ts:123`, or a range.
 *
 * The pages used to point at code by line number, and every refactor moved the code
 * while leaving the number behind. By the time this became a gate, 38 of the 57
 * citations under `docs/internals/` named a line that had become something else —
 * one of them pointed at a bare `}`. A symbol name survives a move, so a page names
 * the symbol and this pattern stops a number coming back.
 */
const LINE_CITATION = /[A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|json):(\d+)(?:-\d+)?/gu

/**
 * A bare line citation in an inline code span: `:123` or `:4-9`.
 *
 * `development.md` states that both spellings — the full `file.ts:123` form and a
 * bare `:123` that points back at the previous file — are rejected, but the
 * pattern above only ever matched the first. Inside backticks, a colon followed
 * by digits and nothing else is that second spelling: an IP address with a port,
 * a clock time, or a URL path never starts the span with `:` or continues after
 * the digits with more path characters, so those forms stay accepted.
 */
const BARE_LINE_CITATION = /`(?::\d+(?:-\d+)?)`/gu

/**
 * Documents whose citations are a record rather than an instruction.
 *
 * `CHANGELOG.md` narrates released versions, and an entry saying which line a bug
 * lived on describes the tree at that release. It is the one place a reader does
 * not follow the pointer into today's checkout, so rewriting its numbers would be
 * editing history instead of fixing a page.
 */
const HISTORY_DOCUMENTS = new Set(['CHANGELOG.md'])

/**
 * An inline markdown link or image, with an optional title.
 *
 * The target may be wrapped in angle brackets (`[a](<b c.md>)`), which markdown
 * uses for a destination containing spaces. That form did not match the older
 * pattern at all, so such a link was not skipped-with-a-warning — it was never
 * seen, and the gate reported the file clean.
 */
const INLINE_LINK = /!?\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/gu

/**
 * The outer target of an image wrapped in a link: `[![alt](img)](target)`.
 *
 * `INLINE_LINK` starts at the `[` of the inner image, so on that shape it reports
 * `img` and stops; the outer `](target)` is consumed as part of the same match
 * and never looked at. README.md is full of these (five badge rows at the top and
 * the screenshots list), so a "thumbnail links to the larger image" entry would
 * have had its target unchecked while the gate stayed green.
 */
const NESTED_LINK = /\[!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))[^)]*\)\s*\]\(\s*(?:<([^>]+)>|([^)\s]+))/gu

/** A target that names no file in this repository, except an in-page anchor. */
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu

/**
 * One reference that does not resolve.
 *
 * @typedef {object} DocsLinkProblem
 * @property {string} file File the reference sits in, relative to the root.
 * @property {number} line Line number, 1-based.
 * @property {string} target The reference as written.
 * @property {string} reason What a reader would meet instead.
 */

/**
 * GitHub's heading slug.
 *
 * Lowercase, backticks removed, anything that is not a letter, digit, space, `_` or `-` dropped,
 * then each remaining space turned into a hyphen. Letters rather than ASCII (`\p{L}`) on purpose:
 * the design records and the Chinese README have Chinese headings, and GitHub keeps them. One space
 * becomes one hyphen, not a run collapsed into one: removing punctuation between two words leaves
 * two spaces, and GitHub's slugger leaves `--` in exactly that case.
 *
 * @param {string} heading Heading text without the leading `#`s.
 * @returns {string} The anchor a browser would navigate to.
 */
export function slugOf(heading) {
  return heading
    .toLowerCase()
    .replace(/`/gu, '')
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .trim()
    .replace(/ /gu, '-')
}

/**
 * Every anchor one markdown file defines.
 *
 * Fenced blocks are skipped: a `# comment` in a shell example is not a heading, and accepting it
 * would let a link to a nonexistent section pass. Repeated headings get GitHub's `-1`, `-2` suffix.
 *
 * @param {string} markdown File contents.
 * @returns {Set<string>} Anchors, without the leading `#`.
 */
export function anchorsOf(markdown) {
  /** @type {Set<string>} */
  const anchors = new Set()
  /** @type {Map<string, number>} */
  const occurrences = new Map()
  for (const line of blankFences(markdown).split('\n')) {
    const match = /^#{1,6} +(.*)$/u.exec(line)
    if (match === null) continue
    // A closing sequence (`## Title ##`) is not part of the text.
    const text = (match[1] ?? '').replace(/ +#+ *$/u, '')
    const base = slugOf(text)
    const seen = occurrences.get(base) ?? 0
    occurrences.set(base, seen + 1)
    anchors.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return anchors
}

/**
 * Replace every fenced block with spaces, keeping newlines.
 *
 * Links and headings inside a fence are examples, not references, so they must not count — and
 * blanking rather than deleting keeps every line number in the result equal to the file's.
 *
 * @param {string} markdown File contents.
 * @returns {string} The same text with fenced regions blanked.
 */
export function blankFences(markdown) {
  const lines = markdown.split(/\r?\n/u)
  let fenced = false
  const blanked = lines.map(line => {
    if (FENCE.test(line)) {
      fenced = !fenced
      return ' '.repeat(line.length)
    }
    return fenced ? ' '.repeat(line.length) : line
  })
  return blanked.join('\n')
}

/**
 * Every link a markdown file carries, with the line it starts on.
 *
 * Matching runs over the whole (fence-blanked) text rather than line by line, because markdown
 * allows the text of a link to wrap: a README list entry whose label ends one line and whose
 * target starts the next is one link, and a per-line scan silently dropped it.
 *
 * @param {string} markdown File contents.
 * @returns {{ target: string, line: number }[]} Targets exactly as written.
 */
export function relativeLinksOf(markdown) {
  /** @type {{ target: string, line: number }[]} */
  const links = []
  const text = blankFences(markdown)
  /** @param {number} index - where in `text` the match starts. */
  const lineAt = index => text.slice(0, index).split('\n').length
  for (const match of text.matchAll(INLINE_LINK)) {
    // A destination is either `<…>` or a bare run; exactly one of the two groups
    // in each alternation is set.
    const target = match[1] ?? match[2]
    if (target === undefined) continue
    links.push({ target, line: lineAt(match.index ?? 0) })
  }
  // The outer half of `[![a](b)](c)`. `INLINE_LINK` reports `b` and swallows the
  // rest of the match, so `c` is only visible to a second pass.
  for (const match of text.matchAll(NESTED_LINK)) {
    const target = match[3] ?? match[4]
    if (target === undefined) continue
    links.push({ target, line: lineAt(match.index ?? 0) })
  }
  return links
}

/**
 * Every `*.md` under one directory, recursively.
 *
 * @param {string} directory Directory to scan.
 * @returns {string[]} Absolute paths.
 */
export function markdownUnder(directory) {
  /** @type {string[]} */
  const found = []
  /** @type {string[]} */
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || !existsSync(current)) continue
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.md')) found.push(full)
    }
  }
  return found
}

/**
 * Every markdown file the documentation pass owns.
 *
 * @param {string} root Repository root.
 * @returns {string[]} Absolute paths, sorted for stable output.
 */
export function documentFiles(root) {
  /** @type {string[]} */
  const files = []
  for (const name of ROOT_DOCUMENTS) {
    const file = join(root, name)
    if (existsSync(file)) files.push(file)
  }
  for (const directory of SCANNED_DIRECTORIES) files.push(...markdownUnder(join(root, directory)))
  const packages = join(root, 'packages')
  if (existsSync(packages)) {
    for (const entry of readdirSync(packages, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const readme = join(packages, entry.name, 'README.md')
      if (existsSync(readme)) files.push(readme)
    }
  }
  return files.sort()
}

/**
 * Resolve one reference against the file that wrote it.
 *
 * @param {string} file Absolute path of the document holding the reference.
 * @param {string} target The reference as written.
 * @returns {{ resolved: string, anchor: string }} The target path and the anchor, if any.
 */
function resolveReference(file, target) {
  const [rawPath = '', anchor = ''] = target.split('#')
  return { resolved: rawPath === '' ? resolve(file) : resolve(dirname(file), rawPath), anchor }
}

/**
 * Check every document, and the two invariants that ride along.
 *
 * @param {{ root?: string }} [options] Repository root; defaults to this checkout.
 * @returns {{ files: number, references: number, problems: DocsLinkProblem[] }} The result.
 */
export function checkDocumentation(options = {}) {
  const root = options.root ?? repoRoot
  const files = documentFiles(root)
  /** @type {Map<string, Set<string>>} */
  const anchors = new Map()
  for (const file of files) anchors.set(resolve(file), anchorsOf(readFileSync(file, 'utf8')))
  /** @type {DocsLinkProblem[]} */
  const problems = []
  let references = 0

  /**
   * Record one problem.
   *
   * @param {string} file Absolute path of the document.
   * @param {number} line Line number.
   * @param {string} target The reference as written.
   * @param {string} reason What a reader would meet.
   * @returns {void}
   */
  const report = (file, line, target, reason) => {
    problems.push({ file: posix(relative(root, file)), line, target, reason })
  }

  // A page names a symbol, not an offset. The number goes stale on the next
  // refactor and the gate that checks links cannot see it, so this is the only
  // thing standing between the pages and a return of citations that point at
  // whatever moved into the space.
  for (const file of files) {
    if (HISTORY_DOCUMENTS.has(posix(relative(root, file)))) continue
    // Fenced blocks are examples — including the one in `development.md` that
    // shows a reader the spelling this rule rejects. Blanking rather than
    // deleting keeps the reported line equal to the file's own.
    const lines = blankFences(readFileSync(file, 'utf8')).split(/\r?\n/u)
    for (const [index, text] of lines.entries()) {
      for (const match of text.matchAll(LINE_CITATION)) {
        report(file, index + 1, match[0], 'cites a line number; name the symbol instead')
      }
      for (const match of text.matchAll(BARE_LINE_CITATION)) {
        report(file, index + 1, match[0], 'cites a line number; name the symbol instead')
      }
    }
  }

  for (const file of files) {
    for (const { target, line } of relativeLinksOf(readFileSync(file, 'utf8'))) {
      if (EXTERNAL.test(target)) continue
      const { resolved, anchor } = resolveReference(file, target)
      if (!existsSync(resolved)) {
        report(file, line, target, 'no such file or directory')
        continue
      }
      references += 1
      if (anchor === '') continue
      if (!resolved.endsWith('.md')) {
        report(file, line, target, 'an anchor on a non-markdown target cannot be checked')
        continue
      }
      const known = anchors.get(resolved)
      if (known === undefined) {
        // A markdown target no scan reads has no anchor table, so the anchor is
        // unverified — and skipping it meant a renamed heading in such a document
        // passed in silence. Say so: the fix is to bring the file into the scan.
        report(file, line, target, 'that document is not scanned, so its anchors cannot be checked')
        continue
      }
      if (!known.has(anchor)) report(file, line, target, 'no heading in that file has this anchor')
    }
  }

  // `AGENTS.md` states that the README lists every document; this is what proves it, in both
  // languages, because the Chinese page carries the same list — and in `docs/README.md`,
  // which is the index a reader inside `docs/` follows. Every index must name every scanned
  // page; an index is not required to link to itself.
  //
  // `docs/README.md` is checked only when it exists: a fixture that builds a three-file
  // repository is not one of those, and demanding an index there would say a test's
  // miniature repository is invalid rather than what the test is about.
  const docs = markdownUnder(join(root, 'docs')).map(file => resolve(file))
  for (const name of INDEX_DOCUMENTS) {
    const file = join(root, name)
    if (!existsSync(file)) {
      if (name !== INDEX_SELF_INDEX) {
        problems.push({ file: name, line: 1, target: name, reason: 'the index page is missing' })
      }
      continue
    }
    /** @type {Set<string>} */
    const linked = new Set()
    for (const { target } of relativeLinksOf(readFileSync(file, 'utf8'))) {
      if (EXTERNAL.test(target) || target.startsWith('#')) continue
      linked.add(resolveReference(file, target).resolved)
    }
    for (const document of docs) {
      if (document === resolve(file)) continue
      if (linked.has(document)) continue
      problems.push({
        file: name,
        line: 1,
        target: posix(relative(root, document)),
        reason: 'this page does not link to it',
      })
    }
  }

  return { files: files.length, references, problems }
}

/**
 * Render one problem the way a reader can act on it.
 *
 * @param {DocsLinkProblem} problem The problem.
 * @returns {string} One line.
 */
export function describeProblem(problem) {
  return `${problem.file}:${String(problem.line)} → ${problem.target} (${problem.reason})`
}

if (isMain(import.meta.url)) {
  const { files, references, problems } = checkDocumentation()
  if (problems.length > 0) {
    console.error(`Documentation has ${String(problems.length)} broken reference(s):`)
    for (const problem of problems) console.error(`  ${describeProblem(problem)}`)
    process.exitCode = 1
  } else {
    process.stdout.write(
      `docs links: ${String(files)} documents, ${String(references)} links and anchors resolve\n`,
    )
  }
}
