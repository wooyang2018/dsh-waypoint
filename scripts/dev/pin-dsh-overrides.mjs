/**
 * Pin every installed DSH dependency and peer to one CI compatibility target.
 *
 * This rewrites `overrides` **only**, and it rebuilds that list from the installed
 * tree — so running it can add or drop entries compared to the committed baseline
 * (see `docs/contributing/adapting-to-dsh-releases.md`). The difference is reported *before* the
 * write: a silently enlarged or shrunk override list is the trap, and a summary
 * printed after `pnpm config set` reports a decision that is already on disk.
 *
 * One entry is deliberately not the argument: `@deepseek-ai/cordis` is pinned to
 * `4.1.0`, the line the supported DSH releases use. Cordis is not versioned with
 * DSH, so pinning it to the target would be wrong for every target.
 *
 * Bump versions in place when moving the committed baseline; use this script to
 * try a target.
 */
import { execFileSync } from 'node:child_process'
import { pnpmInvocation } from '../lib/package-manager.mjs'
import { repoRoot } from '../lib/paths.mjs'

const version = process.argv[2]
if (version === undefined || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) {
  throw new Error('Usage: node scripts/dev/pin-dsh-overrides.mjs <exact-dsh-version>')
}

const pnpm = pnpmInvocation()

/**
 * Run one read-only pnpm command and capture its stdout.
 *
 * Read-only by naming, not by convention: the write goes through
 * {@link writeOverrides}, so a reader can tell which calls change this checkout.
 *
 * @param {string[]} args Arguments after the pnpm entry point.
 * @returns {string} Captured stdout.
 */
function readPnpm(args) {
  return execFileSync(pnpm.command, [...pnpm.prefixArgs, ...args], { cwd: repoRoot, encoding: 'utf8' })
}

/**
 * Write the project's `overrides` to `pnpm-workspace.yaml` through pnpm.
 *
 * @param {Record<string, string>} overrides Name to pinned version.
 * @returns {void}
 */
function writeOverrides(overrides) {
  readPnpm(['config', 'set', '--location=project', '--json', 'overrides', JSON.stringify(overrides)])
}

const installed = JSON.parse(readPnpm(['list', '--recursive', '--depth', 'Infinity', '--json']))

/** Collect every installed DSH package name, including nested ones. */
const names = new Set()
/** @param {unknown} value Any node of the `pnpm list --json` tree. */
function visit(value) {
  if (value === null || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value)) {
    if (/^@deepseek-ai\/dsh-[a-z0-9-]+$/.test(key)) names.add(key)
    visit(entry)
  }
}
visit(installed)
if (names.size === 0) throw new Error('Install the frozen workspace before selecting a compatibility target')

const overrides = Object.fromEntries([...names].sort().map(name => [name, version]))
overrides['@deepseek-ai/cordis'] = '4.1.0'

/**
 * The overrides currently committed, so the rewrite can be reported.
 *
 * `pnpm config get` prints an empty string when nothing is set, and a JSON string
 * when something is; anything unparsable is treated as absent rather than aborting
 * the re-pin.
 *
 * @returns {Record<string, string>} Current override map.
 */
function currentOverrides() {
  try {
    const raw = readPnpm(['config', 'get', 'overrides']).trim()
    if (raw === '' || raw === 'undefined') return {}
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

const before = currentOverrides()
const added = Object.keys(overrides).filter(name => !(name in before))
const dropped = Object.keys(before).filter(name => !(name in overrides))

// Report before writing: these two lines are the review, and a reviewer cannot
// stop a write that already happened. stderr keeps stdout a one-line summary for a
// human or a log grep.
if (added.length > 0 || dropped.length > 0) {
  process.stderr.write(
    'pin-dsh-overrides: this rewrite changes override membership, not just versions.\n'
    + 'Bump the committed baseline in place instead of letting it change membership.\n',
  )
  if (added.length > 0) process.stderr.write(`  added (${added.length}): ${added.join(', ')}\n`)
  if (dropped.length > 0) process.stderr.write(`  dropped (${dropped.length}): ${dropped.join(', ')}\n`)
}

writeOverrides(overrides)
console.log(`Pinned ${names.size} DSH packages and peers to ${version}`)
