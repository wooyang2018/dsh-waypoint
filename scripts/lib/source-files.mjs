/**
 * Walk a source tree for files one check watches.
 *
 * `check-path-decisions.mjs` and `check-type-assertions.mjs` carried the same
 * recursive walker verbatim, differing only in what they did with each file. A
 * third consumer is free to read them; the walker itself is not where a rule
 * lives.
 *
 * @module scripts/lib/source-files
 */
import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/**
 * Every matching file under one directory, as repository-relative slash paths.
 *
 * A directory that cannot be read is skipped: a fixture tree does not have to
 * carry every watched directory. Directories are walked in readdir order; a check
 * that needs a stable report sorts its problems.
 *
 * @param {string} directory Absolute directory.
 * @param {string} root Absolute repository root, for `relative`.
 * @param {readonly string[]} extensions File name suffixes to include, e.g. `['.ts']`.
 * @returns {string[]} Repository-relative POSIX paths.
 */
export function sourceFiles(directory, root, extensions = ['.ts']) {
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
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (extensions.some(extension => entry.name.endsWith(extension))) {
        found.push(relative(root, full).split(sep).join('/'))
      }
    }
  }
  return found
}
