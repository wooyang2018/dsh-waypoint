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
    // `()` is part of the spelling, not part of the name: `#save()` cites `save`.
    for (const match of line.matchAll(/`#([A-Za-z][A-Za-z0-9]*)(?:\(\))?`/gu)) {
      found.push({ name: /** @type {string} */ (match[1]), line: index + 1 })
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
 * Resolve every citation in `docs/` against the members the packages declare.
 *
 * @param {string} [root] Repository root, for a test to drive.
 * @param {ReadonlyMap<string, string>} [documents] Document text by path, for a test.
 * @param {ReadonlySet<string>} [declared] Declared members, for a test.
 * @returns {string[]} One message per unresolvable citation.
 */
export function docSymbolProblems(root = repoRoot, documents = undefined, declared = undefined) {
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
  return problems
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
    console.error(`docs/ has ${String(problems.length)} citation(s) of a member no package declares:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write(`doc symbols: ${String(documentsOf(repoRoot).size)} documents cite declared members only\n`)
  }
}
