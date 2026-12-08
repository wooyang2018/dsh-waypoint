/**
 * Keep `mirror/service.ts` from growing a new centre of gravity.
 *
 * The file has been "split" seven times. Each split moved a few hundred lines out
 * by *name* — `inbox`, `refusals`, `queue`, the Agent façades — and the file grew
 * back every time, because what actually holds it together is not the topic of a
 * method but the state it reaches for: 72 of its methods read `#ctx`, 43 read
 * `#hosts`, 38 read `#state`. A method moved out by topic still needs that state,
 * so the choice was always between threading three dependencies through it (which
 * buys nothing) and letting it call back into the service (which changes nothing).
 *
 * Measured rather than assumed: this check parses the class and reports, for every
 * method, which private fields it reaches — directly and through the methods it
 * calls. That number is the one the earlier splits could not see, and the reason
 * each of them looked finished and was not.
 *
 * Two assertions, both about drift rather than about a target:
 *
 * 1. The set of fields any single method reaches must not exceed the budget. One
 *    new method that touches twenty fields is how a new hub starts.
 * 2. The file must not grow past its budget. A split that is followed by 600 new
 *    lines has not split anything.
 *
 * Both budgets are fixed numbers, deliberately not "the current value plus a bit":
 * a check that ratchets itself up checks nothing.
 *
 * @module scripts/check/check-mirror-coupling
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/** The file this check watches. */
const SERVICE = join('packages', 'local-plugin', 'src', 'mirror', 'service.ts')

/**
 * The most private fields one method may reach, counting calls transitively.
 *
 * The largest legitimate factory method today (`start`, `sync`, `syncHostNow`)
 * reaches the high sixties because it is the orchestration entry point; anything
 * past that is a method that has become its own hub. Set one above the current
 * maximum so a new hub is caught, and so raising this number is a visible diff
 * with a reason attached rather than an accident.
 */
const MAX_FIELD_REACH = 72

/**
 * The most lines the file may have.
 *
 * 7029 today. The number matters because every previous split was followed by
 * enough new work that the file ended larger than before; this makes the "it grew
 * back" outcome a failing check instead of something noticed a month later.
 */
const MAX_LINES = 7100

/**
 * Declared private fields, with the line they are declared on.
 *
 * @param {readonly string[]} lines The class source, split.
 * @returns {Array<{ name: string, line: number }>} One entry per `#field`.
 */
function declaredFields(lines) {
  const found = []
  for (const [index, line] of lines.entries()) {
    const match = /^ {2}#([A-Za-z][A-Za-z0-9]*)\s*[:=(]/u.exec(line)
    if (match) found.push({ name: `#${match[1]}`, line: index + 1 })
  }
  return found
}

/**
 * Method bodies, with the fields and sibling methods each one uses.
 *
 * @param {readonly string[]} lines The class source, split.
 * @param {ReadonlyArray<{ name: string, line: number }>} fields The declared fields.
 * @returns {Array<{ name: string, line: number, uses: Set<string>, calls: Set<string> }>} Methods.
 */
function methods(lines, fields) {
  const found = []
  for (const [index, line] of lines.entries()) {
    const match = /^ {2}(?:async\s+)?(?:get\s+|set\s+)?(#?[A-Za-z][A-Za-z0-9]*)\s*\(/u.exec(line)
    if (match === null) continue
    const name = /** @type {string} */ (match[1])
    // Statement keywords parse like a call and are not methods.
    if (['if', 'for', 'while', 'switch', 'catch', 'return'].includes(name)) continue
    let end = index + 1
    for (let scan = index + 1; scan < lines.length; scan += 1) {
      const candidate = lines[scan]
      if (candidate !== undefined && /^ {2}\}$/u.test(candidate)) { end = scan; break }
    }
    const body = lines.slice(index, end + 1).join('\n')
    const uses = new Set(fields.filter(field => body.includes(`this.${field.name}`)).map(field => field.name))
    const calls = new Set()
    for (const call of body.matchAll(/this\.(#[A-Za-z][A-Za-z0-9]*)\(/gu)) {
      const called = /** @type {string} */ (call[1])
      if (called !== name) calls.add(called)
    }
    found.push({ name, line: index + 1, uses, calls })
  }
  return found
}

/**
 * The fields one method reaches, following its calls to a fixed point.
 *
 * A cycle cannot inflate the answer: names already visited are skipped, so two
 * methods that call each other report the union of what they touch and nothing
 * more.
 *
 * @param {string} name The method to measure.
 * @param {ReadonlyMap<string, { uses: Set<string>, calls: Set<string> }>} byName Every method.
 * @param {Set<string>} [seen] Names already counted, for cycle breaking.
 * @returns {Set<string>} Field names.
 */
export function fieldReach(name, byName, seen = new Set()) {
  if (seen.has(name)) return new Set()
  seen.add(name)
  const self = byName.get(name)
  if (self === undefined) return new Set()
  const out = new Set(self.uses)
  for (const call of self.calls) {
    if (!byName.has(call)) continue
    for (const field of fieldReach(call, byName, seen)) out.add(field)
  }
  return out
}

/**
 * Everything wrong with the file.
 *
 * @param {string} [source] The file's text, for a test to drive.
 * @returns {{ problems: string[], reach: Array<{ name: string, count: number }> }} Problems
 *   worth failing on, and the measured reach per method regardless of verdict.
 */
export function couplingProblems(source) {
  const raw = source ?? readFileSync(join(repoRoot, SERVICE), 'utf8')
  // Normalise first. A checkout on Windows can carry CRLF even though the
  // repository stores LF, and every anchor here is a `^...$` regex: without this
  // `^ {2}\}$` never matches, every method body measures zero fields, and the
  // check reports a perfectly coupled class as perfectly decoupled.
  const text = raw.replace(/\r\n/gu, '\n')
  const lines = text.split('\n')
  const fields = declaredFields(lines)
  const found = methods(lines, fields)
  const byName = new Map(found.map(method => [method.name, method]))
  const reach = found
    .map(method => ({ name: method.name, count: fieldReach(method.name, byName).size }))
    .sort((left, right) => right.count - left.count)

  const problems = []
  for (const method of reach) {
    if (method.count <= MAX_FIELD_REACH) continue
    problems.push(
      `${method.name} reaches ${String(method.count)} private fields; the budget is `
        + `${String(MAX_FIELD_REACH)}. A method that reaches this much state has become a hub, `
        + 'and the next split will cut around it rather than through it',
    )
  }
  // A trailing newline is not a line of content, and counting it would make the
  // budget depend on whether an editor stripped it.
  const lineCount = lines.length - (lines.at(-1) === '' ? 1 : 0)
  if (lineCount > MAX_LINES) {
    problems.push(
      `the file is ${String(lineCount)} lines; the budget is ${String(MAX_LINES)}. `
        + 'Adding work here without removing any is how the last seven splits undid themselves',
    )
  }
  return { problems, reach }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { problems, reach } = couplingProblems()
  const worst = reach.slice(0, 5)
  process.stdout.write(
    `mirror coupling: ${String(reach.length)} methods, worst field reach `
      + `${worst.map(entry => `${entry.name}=${String(entry.count)}`).join(', ')}\n`,
  )
  if (problems.length > 0) {
    console.error(`service.ts has ${String(problems.length)} coupling problem(s):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write('mirror coupling: within budget\n')
  }
}
