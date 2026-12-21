/**
 * The lock file that makes an expectation change visible in review.
 *
 * A scenario states what "pass" means. That makes it the one file worth
 * protecting from quiet edits — and the edit is not hypothetical: the cheapest way
 * to turn a red run green is to change the expectation, and an agent asked to make
 * tests pass will find it. A hash per file turns that edit into a diff in
 * `scenarios.lock.json`, which a reviewer sees, and into a failing test if it is
 * forgotten.
 *
 * Usage:
 *   node scripts/acceptance/scenarios.lock.mjs           # print the drift
 *   node scripts/acceptance/scenarios.lock.mjs --update   # rewrite the lock
 *
 * @module scripts/acceptance/scenarios.lock
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from '../lib/paths.mjs'
import { isMain } from '../lib/entry.mjs'

/** Where the scenarios live and where their hashes are recorded. */
const SCENARIO_DIR = join(repoRoot, 'scripts', 'acceptance', 'scenarios')
const LOCK_PATH = join(repoRoot, 'scripts', 'acceptance', 'scenarios.lock.json')

/**
 * The digest of one scenario's text, independent of checkout line endings.
 *
 * The lock is written on Windows and checked on Linux CI. A working tree edited
 * with CRLF and a blob checked out with LF are the same scenario; hashing the
 * raw text made the lock agree only with the machine that wrote it.
 *
 * @param {string} text - scenario file contents.
 * @returns {string} sha256 hex digest.
 */
export function scenarioDigest(text) {
  return createHash('sha256').update(text.replace(/\r\n/gu, '\n')).digest('hex')
}

/**
 * One hash per scenario file, keyed by file name.
 *
 * @returns {Record<string, string>} File name to sha256.
 */
export function scenarioHashes() {
  /** @type {Record<string, string>} */
  const hashes = {}
  for (const name of readdirSync(SCENARIO_DIR).filter(entry => entry.endsWith('.scenario.json')).sort()) {
    const text = readFileSync(join(SCENARIO_DIR, name), 'utf8')
    hashes[name] = scenarioDigest(text)
  }
  return hashes
}

/**
 * Compare the committed lock with the files on disk.
 *
 * @returns {{ changed: string[], added: string[], removed: string[] }} Drift by kind.
 */
export function scenarioDrift() {
  /** @type {Record<string, string>} */
  let locked = {}
  try {
    locked = JSON.parse(readFileSync(LOCK_PATH, 'utf8')).files ?? {}
  } catch {
    locked = {}
  }
  const current = scenarioHashes()
  const changed = Object.keys(current).filter(name => locked[name] !== undefined && locked[name] !== current[name])
  const added = Object.keys(current).filter(name => locked[name] === undefined)
  const removed = Object.keys(locked).filter(name => current[name] === undefined)
  return { changed, added, removed }
}

/**
 * Write the lock for the current tree.
 *
 * @returns {Record<string, string>} The hashes written.
 */
export function writeLock() {
  const files = scenarioHashes()
  writeFileSync(LOCK_PATH, `${JSON.stringify({
    note: 'Hashes of scripts/acceptance/scenarios. A change here means a scenario changed what it asserts; review it with the scenario.',
    files,
  }, null, 2)}\n`)
  return files
}

if (isMain(import.meta.url)) {
  if (process.argv.includes('--update')) {
    const files = writeLock()
    process.stdout.write(`scenarios.lock: wrote ${String(Object.keys(files).length)} hash(es)\n`)
  } else {
    const drift = scenarioDrift()
    const total = drift.changed.length + drift.added.length + drift.removed.length
    if (total === 0) {
      process.stdout.write('scenarios.lock: up to date\n')
    } else {
      for (const name of drift.changed) process.stdout.write(`  changed  ${name}\n`)
      for (const name of drift.added) process.stdout.write(`  added    ${name}\n`)
      for (const name of drift.removed) process.stdout.write(`  removed  ${name}\n`)
      process.stdout.write('scenarios.lock: run with --update if the change is intended\n')
      process.exitCode = 1
    }
  }
}
