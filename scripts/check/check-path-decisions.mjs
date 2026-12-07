/**
 * Fail when a raw `/`-prefix test decides a path's namespace.
 *
 * A mirrored workspace has two namespaces — the local anchor and the host's POSIX
 * root — and on a POSIX client both are spelled with a leading slash. Every spot
 * that tested the string itself was therefore one edit away from getting the order
 * wrong, and the copy that did (a forwarded subagent start, 1.4.0) sent a client
 * directory to the host. The decision lives in `mirror/anchor-path.ts` now
 * (`classifyDirectory`, `isRemoteAbsolute`); this check makes the next copy a build
 * failure instead of a release note.
 *
 * The permission is a file, not a pattern: a second allowlisted file would be the
 * second implementation this check exists to prevent. An entry that no longer
 * contains a raw test is reported too, so the permission cannot outlive its reason.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/** Directories whose files decide a path's namespace, relative to the repository. */
const WATCHED = [
  join('packages', 'local-plugin', 'src', 'mirror'),
  join('packages', 'local-plugin', 'src', 'remote'),
]

/** The files allowed to test a leading slash directly, and why. */
const ALLOWED = new Map([
  [
    'packages/local-plugin/src/mirror/anchor-path.ts',
    'the one place a path is classified (classifyDirectory, isRemoteAbsolute)',
  ],
  [
    'packages/local-plugin/src/remote/catalog.ts',
    'reads a `/command` line from a transcript, which is not a path',
  ],
])

/** A `startsWith('/')` call, in either quote style. */
const RAW_SLASH = /startsWith\(\s*(['"])\/\1\s*\)/u

/** Prefixes that make a line prose rather than code. */
const COMMENT_PREFIXES = ['*', '//', '/*']

/**
 * The lines of one source file that test a leading slash directly.
 *
 * Comment-only lines are skipped: several modules explain the ordering this check
 * protects, and a scan that treated their prose as a call would fail on its own
 * documentation.
 *
 * @param {string} source File contents.
 * @returns {number[]} 1-based line numbers.
 */
export function rawSlashLines(source) {
  /** @type {number[]} */
  const found = []
  const lines = source.split('\n')
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (COMMENT_PREFIXES.some(prefix => trimmed.startsWith(prefix))) continue
    if (RAW_SLASH.test(line)) found.push(index + 1)
  }
  return found
}

/**
 * Every `*.ts` file under one directory, as repository-relative slash paths.
 *
 * @param {string} directory Absolute directory.
 * @param {string} root Absolute repository root, for `relative`.
 * @returns {string[]} Repository-relative paths.
 */
function sourceFiles(directory, root) {
  /** @type {string[]} */
  const found = []
  /** @type {string[]} */
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      // A fixture tree does not have to carry every watched directory.
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.ts')) found.push(relative(root, full).split(sep).join('/'))
    }
  }
  return found
}

/**
 * The problems this check reports, as sentences.
 *
 * @param {string} [root] Repository root; defaults to this checkout.
 * @param {Map<string, string>} [allowed] Override for the tests.
 * @returns {string[]} One sentence per problem; empty when the tree is clean.
 */
export function pathDecisionProblems(root = repoRoot, allowed = ALLOWED) {
  /** @type {string[]} */
  const problems = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const directory of WATCHED) {
    for (const file of sourceFiles(join(root, directory), root)) {
      seen.add(file)
      const lines = rawSlashLines(readFileSync(join(root, file), 'utf8'))
      if (lines.length === 0 || allowed.has(file)) continue
      for (const line of lines) {
        problems.push(
          `${file}:${line}: a raw "/" prefix test decides a path's namespace; `
            + 'call classifyDirectory() or isRemoteAbsolute() from mirror/anchor-path.ts',
        )
      }
    }
  }
  for (const [file, reason] of allowed) {
    if (!seen.has(file)) {
      problems.push(`${file} is allowlisted (${reason}) but does not sit in the watched tree`)
      continue
    }
    if (rawSlashLines(readFileSync(join(root, file), 'utf8')).length === 0) {
      problems.push(`${file} is allowlisted (${reason}) but no longer contains such a test; remove the entry`)
    }
  }
  return problems
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const problems = pathDecisionProblems()
  if (problems.length > 0) {
    console.error('A path\'s namespace is decided in one place (mirror/anchor-path.ts):')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  }
}
