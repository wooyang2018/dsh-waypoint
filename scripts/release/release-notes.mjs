/**
 * Read one version's section out of CHANGELOG.md.
 *
 * The Release workflow prints it as the GitHub Release body, so every tag carries
 * the same user-facing summary as the file. The section walk lives here once:
 * `release-preflight.mjs` had two more copies of the heading pattern and the
 * "where does the section stop" loop, so a heading-format change had to be made
 * in three places or a green preflight could still fail the workflow.
 *
 * Importable now, because the work happens in the functions below; the CLI at the
 * bottom is guarded and only runs when this file is the entry point.
 *
 * @module scripts/release/release-notes
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readManifest, repoRoot } from '../lib/paths.mjs'

const CHANGELOG = join(repoRoot, 'CHANGELOG.md')

/** A line that opens or closes a fenced block. */
const FENCE = /^\s*(?:```|~~~)/u

/**
 * Where one version's section sits in the CHANGELOG, and what it says.
 *
 * The heading is matched as `^## <version>$` with an optional bracket pair around
 * the version, which is the one format `release-notes.mjs` accepts as a release
 * body. A dated heading (`## 1.1.0 — 2026-11-21`) does not match, on purpose: the
 * Release workflow would publish an empty body rather than fail loudly.
 *
 * @param {string} version - exact version, dots and dashes as written.
 * @param {string} [text] - CHANGELOG contents; defaults to reading the file.
 * @returns {{ start: number, end: number, body: string } | undefined} Bounds and
 *   body, or `undefined` when the file has no such heading.
 */
export function changelogBounds(version, text = readFileSync(CHANGELOG, 'utf8')) {
  const lines = text.split(/\r?\n/u)
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const heading = new RegExp(`^##\\s+\\[?${escaped}\\]?\\s*$`, 'u')
  const start = lines.findIndex(line => heading.test(line))
  if (start === -1) return undefined
  let end = lines.length
  // A fenced example in the section can contain a line that looks like a heading —
  // the migration note in this CHANGELOG has one — and stopping there cut the
  // release body at that line: every entry after the example silently did not
  // reach the release page.
  let fenced = false
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (!fenced && line.startsWith('## ')) {
      end = index
      break
    }
  }
  return { start, end, body: lines.slice(start + 1, end).join('\n').trim() }
}

/**
 * The release body for one version.
 *
 * @param {string} version - exact version.
 * @param {string} [text] - CHANGELOG contents; defaults to reading the file.
 * @returns {{ ok: true, body: string } | { ok: false, reason: string }}
 */
export function changelogSection(version, text) {
  const bounds = changelogBounds(version, text)
  if (bounds === undefined) return { ok: false, reason: `CHANGELOG.md has no "## ${version}" section` }
  if (bounds.body === '') return { ok: false, reason: `CHANGELOG.md section for ${version} is empty` }
  return { ok: true, body: bounds.body }
}

// CLI: print the section for the manifest version, or fail loudly. Guarded so
// `release-preflight.mjs` can import the functions without exiting.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = readManifest(join(repoRoot, 'packages', 'local-plugin'))
  const result = changelogSection(version)
  if (!result.ok) {
    console.error(`release-notes: ${result.reason}`)
    process.exit(1)
  }
  process.stdout.write(`${result.body}\n`)
}
