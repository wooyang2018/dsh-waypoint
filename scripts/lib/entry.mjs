/**
 * Tell a script's own run apart from a test importing it.
 *
 * The scripts under `scripts/` used to spell this guard three different ways —
 * `pathToFileURL(process.argv[1]).href === import.meta.url`,
 * `import.meta.url === pathToFileURL(process.argv[1]).href`, and
 * `process.argv[1]?.endsWith('check-docs-links.mjs')`. The endsWith form also
 * fired for a test runner whose argv path merely ended with the script's name.
 * Comparing resolved file URLs is the one correct shape, and it lives here so a
 * new script imports a guard that already works on Windows.
 *
 * @module scripts/lib/entry
 */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Whether this module is the process's entry point.
 *
 * `process.argv[1]` may be relative (`node scripts/foo.mjs`) or absolute, and the
 * caller's `import.meta.url` is always a `file:` URL, so the entry path is
 * resolved before the two are compared.
 *
 * @param {string} metaUrl The caller's `import.meta.url`.
 * @returns {boolean} True when the caller is the entry point.
 */
export function isMain(metaUrl) {
  const entry = process.argv[1]
  if (entry === undefined) return false
  return pathToFileURL(resolve(entry)).href === metaUrl
}
