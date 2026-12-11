/**
 * Fail when a limit enforced at both ends is written down twice.
 *
 * Two copies that agree today are two copies that can disagree after one is
 * raised, and the failure that causes is never a loud one: a directory that looks
 * complete in one panel and short in the other, or a token the agent rejects at
 * every request while the form that accepted it reports success. Both cases had
 * already happened here.
 *
 * The rule is narrow on purpose, in two ways:
 *
 * - **By name, not by value.** Two constants holding the same number are not a
 *   duplicate — `STEADY_MS = 500` (a poll interval) and `MAX_DIRECTORY_ENTRIES =
 *   500` (a listing cap) describe unrelated rules, and raising one says nothing
 *   about the other. Comparing values reported six such coincidences and would
 *   have forced six pointless shared constants. What can drift is one *rule* with
 *   two copies, and the rule is named.
 * - **Only names declared on both sides.** A cap only one module reads is fine as
 *   a literal, and demanding a named constant for every number would be noise
 *   nobody reads.
 *
 * Detection: collect `NAME = <integer>` declarations per side. A name declared in
 * **both** the local plugin and the remote agent must be exported from
 * `@dsh-waypoint/protocol` and imported by both. Strings are not compared: a
 * drifted string fails the test that exercises it, loudly.
 *
 * @module scripts/check/check-limit-duplication
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/** The two sides of the wire this check compares. */
const SIDES = {
  local: join(repoRoot, 'packages', 'local-plugin', 'src'),
  agent: join(repoRoot, 'packages', 'remote-agent', 'src'),
}

/** The package both sides are expected to read a shared limit from. */
const SHARED_PACKAGE = '@dsh-waypoint/protocol'

/**
 * Numbers that legitimately appear on both sides without being shared state.
 *
 * Empty today. An entry here needs a reason that survives the question "what
 * happens when one of them is raised" — and if the answer is "nothing, they mean
 * different things", the two constants should be named differently rather than
 * listed here, so a reader stops assuming they describe one rule.
 *
 * @type {ReadonlySet<string>}
 */
const DELIBERATE_DUPLICATES = new Set()

/**
 * Every `.ts` file under one directory, recursively.
 *
 * @param {string} dir absolute directory.
 * @returns {string[]} absolute file paths.
 */
function typescriptFiles(dir) {
  const found = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      found.push(...typescriptFiles(path))
      continue
    }
    if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) found.push(path)
  }
  return found
}

/**
 * One numeric constant declaration.
 *
 * Matches `const NAME = 123`, `const NAME = 1_024`, `const NAME = 32 * 1024`, and
 * `export const NAME = 2_000` — the shapes this repository uses. The value is
 * evaluated only when the right-hand side is arithmetic over integer literals;
 * anything else is recorded with an `undefined` value and skipped by the
 * comparison, because guessing what an expression evaluates to would make the
 * check report shadows that do not exist.
 *
 * @param {string} expression the source between `=` and end of line.
 * @returns {number | undefined} the value, when it is a plain integer expression.
 */
export function evaluateInteger(expression) {
  const trimmed = expression.trim().replace(/[;,]$/u, '')
  if (!/^[\d\s*_+()-]+$/u.test(trimmed)) return undefined
  if (/^[\d_]+$/u.test(trimmed)) return Number(trimmed.replaceAll('_', ''))
  try {
    // The character class above already refused anything but digits, spaces and
    // the four operators, so this cannot reach a name or a call.
    const value = Function(`"use strict"; return (${trimmed.replaceAll('_', '')})`)()
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Collect every numeric constant one side declares, keyed by name.
 *
 * A name declared twice on one side is a redefinition the compiler already
 * refuses, so last-wins here cannot hide anything.
 *
 * @param {string} root absolute source directory.
 * @returns {Map<string, { file: string, value: number, importsShared: boolean }>} by name.
 */
export function numericConstantsByName(root) {
  const byName = new Map()
  for (const file of typescriptFiles(root)) {
    const text = readFileSync(file, 'utf8').replace(/\r\n/gu, '\n')
    const importsShared = text.includes(`from '${SHARED_PACKAGE}'`)
    for (const match of text.matchAll(/^(?:export )?const ([A-Z][A-Z0-9_]*)\s*=\s*([^\n]+)$/gmu)) {
      const name = /** @type {string} */ (match[1])
      const value = evaluateInteger(/** @type {string} */ (match[2]))
      if (value === undefined) continue
      byName.set(name, { file: relative(repoRoot, file).replaceAll('\\', '/'), value, importsShared })
    }
  }
  return byName
}

/**
 * Names declared on both sides without a shared definition.
 *
 * @param {ReturnType<typeof numericConstantsByName>} [local] injected for a test.
 * @param {ReturnType<typeof numericConstantsByName>} [agent] injected for a test.
 * @returns {string[]} one message per duplicated name.
 */
export function duplications(local = undefined, agent = undefined) {
  const left = local ?? numericConstantsByName(SIDES.local)
  const right = agent ?? numericConstantsByName(SIDES.agent)
  const problems = []
  for (const [name, entry] of left) {
    const other = right.get(name)
    if (other === undefined) continue
    if (DELIBERATE_DUPLICATES.has(name)) continue
    const agree = entry.value === other.value ? '' : ' — and they disagree'
    problems.push(
      `\`${name}\` is declared on both sides of the wire (${entry.file} = ${String(entry.value)}, `
        + `${other.file} = ${String(other.value)}${agree}). `
        + `Move it to ${SHARED_PACKAGE} and import it from both, or give the two different names `
        + 'if they describe different rules',
    )
  }
  return problems
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const problems = duplications()
  if (problems.length > 0) {
    console.error(`limit duplication: ${String(problems.length)} value(s) declared twice:`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write('limit duplication: every shared bound is declared once\n')
  }
}
