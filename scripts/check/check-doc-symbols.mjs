/**
 * Keep the mechanism pages honest about the names they cite.
 *
 * A document that names a private member is telling the reader where to look.
 * Rename or delete that member and the sentence becomes a pointer at nothing —
 * and nothing catches it, because the compiler does not read Markdown and a link
 * checker only follows links. One audit found nine such citations across
 * `docs/`, all of them written confidently and none of them true any more.
 *
 * The rule is narrow on purpose: only `` `#name` `` or `` `#name()` `` — one
 * identifier with one leading `#`, optionally with an empty argument list, in
 * backticks — is treated as a citation, and it must exist as a declared member
 * somewhere under `packages/*\/src`. The `()` form is included because it was
 * the hole this check fell through: an audit found three citations of a
 * `#save()` that no longer existed, and every one of them was written with
 * parentheses, which the original pattern skipped. Four things that look
 * similar are deliberately not matched:
 *
 * - `Class#member` names somebody else's member; the part before the `#` is
 *   outside this check's vocabulary.
 * - A heading anchor (`[text](page.md#anchor)`) has no `#` inside backticks.
 * - A shell or code fragment in a fenced block is code, not prose, so fenced
 *   blocks are skipped entirely: `# \`dsh plugin add\`` is a comment marker, and
 *   `#!/usr/bin/env node` is a shebang.
 *
 * @module scripts/check/check-doc-symbols
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/**
 * Private members a document may cite: declared in a class body, anywhere in src.
 * @param {string} source TypeScript source text.
 * @returns {Set<string>} Declared private member names.
 */
export function declaredMembers(source) {
  const names = new Set()
  const accessor = /^\s*(?:(?:static|readonly|declare|private|public|protected|async|get|set)\s+)*#([A-Za-z][A-Za-z0-9]*)/gmu
  for (const match of source.matchAll(accessor)) names.add(match[1])
  return names
}

/**
 * Remove fenced code blocks, so a shebang or a shell comment is not a citation.
 * @param {string} markdown Document text.
 * @returns {string} The same text with fenced blocks blanked out.
 */
export function proseOf(markdown) {
  const lines = []
  let fenced = false
  for (const line of markdown.replace(/\r\n/gu, '\n').split('\n')) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      fenced = !fenced
      continue
    }
    lines.push(fenced ? '' : line)
  }
  // An inline code span is prose: `` `#member` `` is exactly what this check reads.
  return lines.join('\n')
}

/**
 * Every `` `#member` `` citation in one Markdown document.
 *
 * @param {string} markdown The document text.
 * @returns {Array<{ name: string, line: number }>} Citations, 1-based line numbers.
 */
export function citationsIn(markdown) {
  const found = []
  for (const [index, line] of proseOf(markdown).split('\n').entries()) {
    // A double-backtick span is how Markdown writes `` `#member` `` — prose
    // *about* the spelling rather than a citation of a member. Reading it as a
    // citation reported `#member` itself as undeclared, which is the one name
    // that can never exist; the sentence documenting this very rule tripped it.
    const prose = line.replace(/``[\s\S]*?``/gu, '')
    // `()` is part of the spelling, not part of the name: `#save()` cites `save`.
    for (const match of prose.matchAll(/`#([A-Za-z][A-Za-z0-9]*)(?:\(\))?`/gu)) {
      found.push({ name: /** @type {string} */ (match[1]), line: index + 1 })
    }
  }
  return found
}

/**
 * Comment citations that name something which is not a private member.
 *
 * A backticked `#word` is ambiguous in prose: it is usually a member, but a URL
 * fragment or a CSS id is spelled the same way. Only a human can tell, so the
 * few that are not members are listed here with the reason — the alternative is
 * a regex clever enough to be wrong in both directions.
 *
 * Each entry is `<repo-relative path>:<line>` at the time it was added. A line
 * number that drifts off the sentence makes the entry stale rather than harmless:
 * the citation it was excusing comes back as a failure, which is the direction
 * this should fail in.
 */
const NOT_A_MEMBER = new Map([
  [
    'packages/local-plugin/src/client/loopback-url.ts:14',
    'names an in-page URL fragment (`page.html#section`), which is not a member',
  ],
])

/**
 * Every `` `#member` `` citation in the comment lines of one TypeScript source.
 *
 * The same rule the documents are held to, applied one layer in: a comment that
 * names a member sends the reader looking for it, and a comment is not compiled,
 * so a rename leaves the sentence pointing at nothing. This was `danglingCitations`
 * in `check-mirror-coupling.mjs` until that file's budget was deleted for being
 * unmeasurable — the citation half was the one part of it that could be checked.
 *
 * Only comment lines are read. Code legitimately mentions members of other
 * objects, and `#private` cannot be spelled in a string anyway, so restricting to
 * comments is what keeps a legitimate mention out of the report.
 *
 * @param {string} source TypeScript source text.
 * @returns {Array<{ name: string, line: number }>} Citations, 1-based line numbers.
 */
export function commentCitationsOf(source) {
  /** @type {Array<{ name: string, line: number }>} */
  const found = []
  for (const [index, line] of source.replace(/\r\n/gu, '\n').split('\n').entries()) {
    // A comment line only: `*` (block body), `//`, or the block opener.
    if (!/^\s*(?:\/\/|\/\*|\*)/u.test(line)) continue
    // A double-backtick span quotes the spelling instead of citing a member —
    // see `citationsIn`. Without this, a comment naming the form `markdown` uses
    // to write it reports the form itself as undeclared.
    const prose = line.replace(/``[\s\S]*?``/gu, '')
    for (const match of prose.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)?(#?[A-Za-z][A-Za-z0-9]*)(?:\(\))?`/gu)) {
      // `Class#member` names somebody else's member on purpose.
      const owner = match[1]
      if (owner !== undefined) continue
      const cited = /** @type {string} */ (match[2])
      if (!cited.startsWith('#')) continue
      found.push({ name: cited.slice(1), line: index + 1 })
    }
  }
  return found
}

/**
 * The one document that is allowed to name members which no longer exist.
 *
 * `pitfalls.md` is the repository's history page: it records fixed bugs, numbers
 * that were measured and overturned, and rejected alternatives. A member that
 * was renamed or deleted is exactly what such an entry is about, so holding this
 * page to the current vocabulary would delete the record instead of fixing it.
 */
export const HISTORY_PAGE = 'docs/contributing/pitfalls.md'

/**
 * Resolve every citation in `docs/` — and in comment lines under `packages/*\/src` —
 * against the members the packages declare.
 *
 * One `declared` set feeds both halves, which is the point of scanning them here
 * rather than in two scripts: a rename has to be caught in the same run whether it
 * left the stale name in a document or in a comment beside the code.
 *
 * @param {string} [root] Repository root, for a test to drive.
 * @param {ReadonlyMap<string, string>} [documents] Document text by path, for a test.
 * @param {ReadonlySet<string>} [declared] Declared members, for a test.
 * @param {ReadonlyMap<string, string>} [sources] Source text by path, for a test.
 * @returns {string[]} One message per unresolvable citation.
 */
export function docSymbolProblems(root = repoRoot, documents = undefined, declared = undefined, sources = undefined) {
  const members = declared ?? declaredMembersOf(root)
  const texts = documents ?? documentsOf(root)
  const problems = []
  for (const [file, text] of texts) {
    if (file.split(sep).join('/') === HISTORY_PAGE) continue
    for (const citation of citationsIn(text)) {
      if (members.has(citation.name)) continue
      problems.push(`${file}:${String(citation.line)}: cites \`#${citation.name}\`, which no package declares`)
    }
  }
  const code = sources ?? sourcesWithPaths(root)
  for (const [file, text] of code) {
    for (const citation of commentCitationsOf(text)) {
      if (members.has(citation.name)) continue
      if (NOT_A_MEMBER.has(`${file}:${String(citation.line)}`)) continue
      problems.push(`${file}:${String(citation.line)}: cites \`#${citation.name}\`, which no package declares`)
    }
  }
  return problems
}

/**
 * Every `.ts` under `packages/*\/src`, keyed by its repo-relative slash path.
 * @param {string} root Repository root.
 * @returns {Map<string, string>} Source text by path.
 */
function sourcesWithPaths(root) {
  const texts = new Map()
  for (const [path, text] of sourcesUnder(join(root, 'packages'))) {
    texts.set(relative(root, path).split(sep).join('/'), text)
  }
  return texts
}

/**
 * Every `.md` under `docs/`, keyed by its repo-relative path.
 * @param {string} root Repository root.
 * @returns {Map<string, string>} Document text by path.
 */
function documentsOf(root) {
  const texts = new Map()
  for (const [path, text] of markdownFiles(join(root, 'docs'))) texts.set(relative(root, path), text)
  return texts
}

/**
 * @param {string} directory Directory to walk.
 * @returns {Array<[string, string]>} `[absolute path, text]` for each Markdown file.
 */
function markdownFiles(directory) {
  /** @type {Array<[string, string]>} */
  const found = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) found.push(...markdownFiles(path))
    else if (entry.name.endsWith('.md')) found.push([path, readFileSync(path, 'utf8')])
  }
  return found
}

/**
 * Members declared by every `packages/*\/src` file.
 * @param {string} root Repository root.
 * @returns {Set<string>} Declared private member names.
 */
function declaredMembersOf(root) {
  const members = new Set()
  for (const [, text] of sourcesUnder(join(root, 'packages'))) {
    for (const name of declaredMembers(text)) members.add(name)
  }
  return members
}

/**
 * @param {string} directory Directory to walk.
 * @returns {Array<[string, string]>} `[absolute path, text]` for each `.ts` file under it.
 */
function sourcesUnder(directory) {
  /** @type {Array<[string, string]>} */
  const found = []
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'test') continue
      found.push(...sourcesUnder(path))
    } else if (entry.name.endsWith('.ts')) {
      found.push([path, readFileSync(path, 'utf8')])
    }
  }
  return found
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const problems = docSymbolProblems()
  if (problems.length > 0) {
    console.error(`docs/ and package sources have ${String(problems.length)} citation(s) of a member no package declares:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write(
      `doc symbols: ${String(documentsOf(repoRoot).size)} documents and `
        + `${String(sourcesWithPaths(repoRoot).size)} sources cite declared members only\n`,
    )
  }
}
