/**
 * Fail when a place that must track the tested DSH release still names another.
 *
 * `docs/contributing/adapting-to-dsh-releases.md` §5 lists the places an exact DSH version is
 * written, and this check enforces them. The current tree supports the 0.3 line only: the exact
 * target is CI's `DSH_TARGET`, while every support statement and every installation default must
 * agree with it.
 *
 * ## Why an explicit site table rather than "grep for the old version"
 *
 * Historical release notes and tests that deliberately exercise a rejected version contain a
 * version other than the current target; a rule that failed on every occurrence would be red
 * permanently and would be switched off within a week. So each site is declared with the shape it
 * takes, and the check enforces that shape: a site whose pattern no longer matches is a failure,
 * because that is how a site silently stops being checked.
 *
 * The site table lives in `scripts/lib/dsh-version.mjs` so the adaptation tool can
 * move exactly the same places this gate checks. This file keeps the CLI and
 * re-exports the API existing tests and callers import.
 *
 * @module scripts/check/check-dsh-version
 */
import { pathToFileURL } from 'node:url'

import {
  CI_WORKFLOW,
  EXEMPT,
  LITERAL_SITES,
  MENTION_SITES,
  TARGET_LINE,
  VERSION,
  checkVersions,
  describeProblem,
  fileReader,
  posix,
  readTarget,
} from '../lib/dsh-version.mjs'

export {
  CI_WORKFLOW,
  EXEMPT,
  LITERAL_SITES,
  MENTION_SITES,
  TARGET_LINE,
  VERSION,
  checkVersions,
  describeProblem,
  fileReader,
  posix,
  readTarget,
}

/** The reasons recorded for the exemptions, for the CLI's own verbose output and its tests. */
export const EXEMPT_REASONS = EXEMPT

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { target, checked, problems } = checkVersions()
  if (problems.length > 0) {
    console.error(`DSH version is ${target ?? '<unknown>'} but ${String(problems.length)} place(s) disagree:`)
    for (const problem of problems) console.error(`  ${describeProblem(problem)}`)
    process.exitCode = 1
  } else {
    process.stdout.write(`dsh version: ${String(target)} across ${String(checked)} sites\n`)
  }
}
