/**
 * Keep `mirror/service.ts` from growing a new centre of gravity.
 *
 * The file has been "split" seven times. Each split moved a few hundred lines out
 * by *name* — `inbox`, `refusals`, `queue`, the Agent façades — and the file grew
 * back every time, because what actually holds it together is not the topic of a
 * method but the state it reaches for: most of its methods reach `#ctx`, `#hosts`
 * or `#state`. A method moved out by topic still needs that state, so the choice
 * was always between threading three dependencies through it (which buys nothing)
 * and letting it call back into the service (which changes nothing).
 *
 * Measured rather than assumed: this check parses the class and reports two
 * different numbers, because they answer two different questions.
 *
 * 1. **Per-method field reach.** Which private fields one method reaches,
 *    directly and through the methods it calls. One method that touches thirty
 *    fields is how a new hub starts.
 * 2. **Per-field holder count.** How many methods reach one particular field.
 *    This is the number the earlier splits could not see: a field held by 72
 *    methods is a hub, and moving methods around it does not reduce that.
 *
 * The second number is the one a refactor has to move. It is pinned per field, in
 * {@link DIRECT_HOLDERS}, so lowering one is a visible diff with a reason
 * attached rather than an accident.
 *
 * Both kinds of budget are fixed numbers, deliberately not "the current value plus
 * a bit": a check that ratchets itself up checks nothing.
 *
 * @module scripts/check/check-mirror-coupling
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { repoRoot } from '../lib/paths.mjs'

/** The file this check watches. */
const SERVICE = join('packages', 'local-plugin', 'src', 'mirror', 'service.ts')

/** The class this check watches, by the name its declaration must carry. */
const CLASS = 'export class RemoteMirrorService {'

/**
 * The most private *fields* one method may reach, counting calls transitively.
 *
 * 32 today, reached by `start`: 39 fields exist, so the orchestration entry point
 * genuinely touches most of the class's state. That is the shape the budget
 * accepts — a method that owns bringing the service up is allowed to be wide. What
 * the budget refuses is a *second* such method appearing: one method that calls
 * three siblings and touches twenty fields of its own is how a new hub starts.
 */
const MAX_FIELD_REACH = 35

/**
 * Members that exist only to answer a hub lookup.
 *
 * The distinction this list draws is the whole point of the refactor. A method
 * that says `this.#ctx.get('attachments')` is coupled to the composition root: it
 * names the root to reach one service, so it can never be moved out. A getter
 * whose body is that lookup exists *because* that is what it does — every other
 * method now names the getter instead. Counting the getter as a holder makes the
 * two look identical, and a metric that cannot tell them apart rewards doing
 * nothing: it read a flat 28 through the very commit that removed six couplings.
 *
 * The same holds for the three state-table accessors, which name `#state` so that
 * thirty-eight other methods no longer have to.
 *
 * So these are excluded from the holder count, and their own bodies are still
 * checked by every other rule here: the widest-reach and line budgets apply to
 * them like any other member.
 */
const ACCESSOR_MEMBERS = new Set([
  '#sessions',
  '#workspaceRegistry',
  '#agents',
  '#storageDomain',
  '#uploads',
  '#agentPresets',
  '#attachmentStore',
  '#titleService',
  '#defaultModelService',
  '#sessionRows',
  '#workspaceRows',
  '#hiddenRows',
  '#roster',
])

/**
 * How many methods may name one private field **directly**.
 *
 * `#ctx`, `#hosts` and `#state` are the three the seven failed splits all ran
 * into. Their budgets come down with the refactor that narrows them — each phase
 * lowers its own number to the measured value, so the ratchet only ever turns one
 * way and the diff that turns it says what was removed.
 *
 * Direct, not transitive, on purpose: a transitive count is dominated by the
 * orchestration entry points that call everything, so it says less about a field
 * than about the method graph. What a refactor changes is how many method bodies
 * have to be edited to stop naming `this.#ctx`, and that is this number.
 *
 * {@link ACCESSOR_MEMBERS} are not counted: see the reason there.
 *
 * `#runtimes` is listed because it is next in line: it is a real hub, and a
 * refactor that narrows the first three by pushing work into it has not reduced
 * anything. It is pinned at its current value so that cannot happen quietly.
 */
const DIRECT_HOLDERS = /** @type {const} */ ({
  '#ctx': 4,
  '#hosts': 32,
  '#state': 2,
  '#runtimes': 26,
})

/**
 * The most lines the file may have.
 *
 * The number matters because every previous split was followed by enough new work
 * that the file ended larger than before; this makes the "it grew back" outcome a
 * failing check instead of something noticed a month later.
 *
 * Raised three times now, and the third is a different reason from the first two.
 *
 * 7100 -> 7150 -> 7200 paid for seams: the logger, nine service accessors, the
 * event bus, three state tables — declarations that cost lines and remove none.
 *
 * 7200 -> 7250 -> 7275 pays for named steps. Pulling a decision sequence out of a
 * long method makes that method readable and makes the file longer, because each
 * step costs a signature, a doc comment and the blank lines around it. That is a
 * trade a reader is better off for, and it cannot be won by shortening the
 * comments: the comments are the explanation the step's name replaced.
 *
 * The four steps so far cost 72 lines net and removed 79 lines of *code* from the
 * methods they came out of (`#poll` 78 -> 63, `#sendPrompt` 100 -> 58,
 * `#mountRuntime` 107 -> 90, `#syncHost` 83 -> 68). Measured, not estimated: the
 * net is dominated by prose, and the number that matters to a reader is the second
 * one.
 *
 * What forbids a real regression is not this number. It is the per-field budgets
 * above, which no seam or step boilerplate can satisfy (this refactor moved
 * 72/43/38/27 -> 4/34/2/27), plus MAX_METHOD_CODE_LINES below, which stops one
 * unnamed branch at a time from rebuilding the methods these steps broke up.
 */
const MAX_LINES = 7275

/**
 * The most code lines one method may have, comment lines excluded.
 *
 * 93 today, in `start`, which is the one method whose job really is "bring all of
 * this up" and which reads as a list of steps already. The four methods this
 * refactor broke up are now 90, 68, 63, 58; `#buildSeedWindow` is 40 code lines
 * behind 50 of comment, and `#sendPrompt` is 58 behind 28.
 *
 * The point is not 95. It is that the next person who needs one more branch in
 * `#poll` has to name what they are adding instead of nesting it — because a
 * budget crossed by one branch is cheap to reset by extracting, and one crossed by
 * fifty is what started this whole line of work.
 */
const MAX_METHOD_CODE_LINES = 95

/**
 * The class body, split into lines.
 *
 * Everything here keys off the two-space indent that means "a member of the
 * class", so the slice has to be the class and not the file: a helper function at
 * column zero whose body happens to start with a private name would otherwise be
 * read as a member.
 *
 * @param {readonly string[]} lines The whole source, split.
 * @returns {readonly string[]} The lines between the class declaration and its
 *   closing brace, inclusive of the declaration.
 */
function classBody(lines) {
  const start = lines.findIndex(line => line.startsWith(CLASS))
  if (start === -1) return []
  let end = lines.length - 1
  for (let scan = start + 1; scan < lines.length; scan += 1) {
    if (lines[scan] === '}') { end = scan; break }
  }
  return lines.slice(start, end + 1)
}

/**
 * Declared private fields.
 *
 * A field is `#name: Type` or `#name = value`, optionally `readonly`, optionally
 * with a definite-assignment `!`. It is **not** `#name(...)`, which is a method —
 * the distinction this check got wrong first, and the reason it could not see the
 * thing it was built to measure.
 *
 * `readonly` matters too: eight of this class's fields are readonly collaborators
 * (`#approvals`, `#claims`, `#questions`, …) and an earlier version of this
 * function skipped every one of them, so the denominator it compared against was
 * wrong in both directions at once.
 *
 * @param {readonly string[]} body The class body, split.
 * @returns {Array<{ name: string, line: number }>} One entry per private field.
 */
function declaredFields(body) {
  const found = []
  for (const [index, line] of body.entries()) {
    const match = /^ {2}(?:readonly\s+)?(#[A-Za-z][A-Za-z0-9]*)[!?]?\s*[:=]/u.exec(line)
    if (match) found.push({ name: /** @type {string} */ (match[1]), line: index + 1 })
  }
  return found
}

/**
 * Method bodies, with the fields and sibling methods each one uses.
 *
 * @param {readonly string[]} body The class body, split.
 * @param {ReadonlyArray<{ name: string, line: number }>} fields The declared fields.
 * @returns {Array<{ name: string, line: number, uses: Set<string>, calls: Set<string>, code: number }>} Methods.
 */
function methods(body, fields) {
  const found = []
  for (const [index, line] of body.entries()) {
    const match = /^ {2}(?:async\s+)?(?:get\s+|set\s+)?(#?[A-Za-z][A-Za-z0-9]*)\s*\(/u.exec(line)
    if (match === null) continue
    const name = /** @type {string} */ (match[1])
    // Statement keywords parse like a call and are not methods.
    if (['if', 'for', 'while', 'switch', 'catch', 'return'].includes(name)) continue
    // A constructor parameter list wrapped across lines still opens with `(` on
    // the declaration line, so the body starts on it. Where it ends needs brace
    // counting rather than "the next two-space closing line", because a member
    // written on one line — `get #x(): T { return this.#y }` — closes on its own
    // line, and scanning from the line after it walked straight past the member and
    // swallowed the next one.
    let depth = 0
    let sawBrace = false
    let end = index
    for (let scan = index; scan < body.length; scan += 1) {
      const scanned = body[scan]
      if (scanned === undefined) break
      for (const ch of scanned) {
        if (ch === '{') { depth += 1; sawBrace = true }
        else if (ch === '}') depth -= 1
      }
      if (sawBrace && depth <= 0) { end = scan; break }
    }
    const text = body.slice(index, end + 1).join('\n')
    const uses = new Set(fields.filter(field => text.includes(`this.${field.name}`)).map(field => field.name))
    const calls = new Set()
    for (const call of text.matchAll(/this\.(#[A-Za-z][A-Za-z0-9]*)\(/gu)) {
      const called = /** @type {string} */ (call[1])
      if (called !== name) calls.add(called)
    }
    // A getter is reached by *reading* it — `this.#sessionRows` with no parens — and
    // that is a call in every way that matters here: the reader gets whatever that
    // getter reaches. Only `this.#x(` was collected, so every getter looked like a
    // leaf and the members above it under-reported what they depend on.
    for (const read of text.matchAll(/this\.(#[A-Za-z][A-Za-z0-9]*)(?![\w(])/gu)) {
      const called = /** @type {string} */ (read[1])
      if (called !== name) calls.add(called)
    }
    // Code lines: neither a comment line nor a blank one. `declaredFields` above
    // sees methods too, so a name can appear twice; the measurement keeps every one
    // and the caller compares each against the budget.
    const memberLines = body.slice(index, end + 1)
    const code = memberLines.filter(line => line.trim() !== '' && !/^\s*(\/\/|\/\*|\*)/u.test(line)).length
    // A getter and a setter share a name. They are separate members and must stay
    // separate: keying them by name alone let one silently overwrite the other in
    // the call graph, so half of `#sessionRows`'s fields vanished from the
    // measurement. Nothing could catch it — an undercount satisfies "no problems".
    const accessor = /^ {2}(?:get|set)\s+/u.test(line) ? (line.trim().startsWith('get ') ? 'get' : 'set') : 'method'
    found.push({ name, line: index + 1, uses, calls, code, accessor })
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
 * Everything worth measuring about one source text.
 *
 * Split out from the verdict so a test can assert on the *measurement* — how many
 * fields, how many methods, who holds what — and not only on whether the file
 * passed. A check whose only test is "the real file is fine" is green while it
 * measures nothing, which is exactly how this check's first version shipped.
 *
 * @param {string} [source] The file's text, for a test to drive.
 * @returns {{
 *   problems: string[],
 *   reach: Array<{ name: string, count: number }>,
 *   fields: Array<{ name: string, line: number }>,
 *   methodCount: number,
 *   holders: Map<string, number>,
 *   transitive: Map<string, number>,
 *   lineCount: number,
 * }} The problems, plus what was measured on the way to them.
 */
export function couplingProblems(source) {
  const raw = source ?? readFileSync(join(repoRoot, SERVICE), 'utf8')
  // Normalise first. A checkout on Windows can carry CRLF even though the
  // repository stores LF, and every anchor here is a `^...$` regex: without this
  // `^ {2}\}$` never matches, every method body measures zero fields, and the
  // check reports a perfectly coupled class as perfectly decoupled.
  const text = raw.replace(/\r\n/gu, '\n')
  const lines = text.split('\n')
  const body = classBody(lines)
  const fields = declaredFields(body)
  const found = methods(body, fields)
  /**
   * One node per *name*, with every overload merged into it.
   *
   * A getter and its setter are one name and one behaviour from a caller's point of
   * view, so reach has to be their union — but they must be merged explicitly.
   * Keying a plain `Map` by name kept whichever came last and dropped the other's
   * fields, which went unnoticed because the only assertion on the real file is
   * "no problems", and an undercount always satisfies it.
   */
  const byName = new Map()
  for (const method of found) {
    const existing = byName.get(method.name)
    if (existing === undefined) {
      byName.set(method.name, { uses: new Set(method.uses), calls: new Set(method.calls) })
      continue
    }
    for (const field of method.uses) existing.uses.add(field)
    for (const call of method.calls) existing.calls.add(call)
  }
  // Every method member's code size, for MAX_METHOD_CODE_LINES. Kept separate from
  // `reach` because that one is sorted by field reach and a reader of a budget
  // failure wants the offender by name.
  const methodCodeLines = found.map(method => ({ name: method.name, code: method.code }))
  const reaches = found.map(method => ({ name: method.name, reached: fieldReach(method.name, byName) }))
  const reach = reaches
    .map(method => ({ name: method.name, count: method.reached.size }))
    .sort((left, right) => right.count - left.count)

  // How many methods name each field directly, and how many reach it at all.
  // Both are reported: the direct count is what a refactor moves (see
  // DIRECT_HOLDERS), and the transitive one is what it means.
  const holders = new Map()
  const transitive = new Map()
  // The accessor members are not holders — see {@link ACCESSOR_MEMBERS}. Their
  // own bodies still count under every other rule, and they are still measured as
  // methods; what they are excluded from is the tally of who is coupled to a hub.
  const coupled = found.filter(method => !ACCESSOR_MEMBERS.has(method.name))
  const coupledReach = reaches.filter(method => !ACCESSOR_MEMBERS.has(method.name))
  for (const field of fields) {
    holders.set(field.name, coupled.filter(method => method.uses.has(field.name)).length)
    transitive.set(field.name, coupledReach.filter(method => method.reached.has(field.name)).length)
  }

  const problems = []
  for (const method of reach) {
    if (method.count <= MAX_FIELD_REACH) continue
    problems.push(
      `${method.name} reaches ${String(method.count)} private fields; the budget is `
        + `${String(MAX_FIELD_REACH)}. A method that reaches this much state has become a hub, `
        + 'and the next split will cut around it rather than through it',
    )
  }
  // Code lines per method. Comments are excluded on purpose: this file's are dense
  // (up to 55% of a member) and they were written to be read, so counting them as
  // size pushes an editor to delete the explanation rather than shrink the logic.
  for (const entry of methodCodeLines) {
    if (entry.code <= MAX_METHOD_CODE_LINES) continue
    problems.push(
      `${entry.name} is ${String(entry.code)} lines of code; the budget is `
        + `${String(MAX_METHOD_CODE_LINES)}. A method this long is a decision sequence that has not `
        + 'been named yet — add a step (see the four `#settleColdRemote`-style methods) rather than '
        + 'another branch',
    )
  }
  for (const [field, budget] of Object.entries(DIRECT_HOLDERS)) {
    const actual = holders.get(field)
    if (actual === undefined) continue
    if (actual <= budget) continue
    problems.push(
      `${String(actual)} methods reach ${field}; the budget is ${String(budget)}. Raising it instead of `
        + 'narrowing the field is how the last seven splits undid themselves '
        + '(docs/internals/architecture.md explains what each accessor is for)',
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
  return { problems, reach, fields, methodCount: found.length, holders, transitive, lineCount }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { problems, reach, fields, methodCount, holders } = couplingProblems()
  const worst = reach.slice(0, 3)
  process.stdout.write(
    `mirror coupling: ${String(methodCount)} methods over ${String(fields.length)} private fields; worst reach `
      + `${worst.map(entry => `${entry.name}=${String(entry.count)}`).join(', ')}\n`,
  )
  const hubs = Object.keys(DIRECT_HOLDERS)
    .map(field => `${field}=${String(holders.get(field) ?? 0)}`)
    .join(', ')
  process.stdout.write(`mirror coupling: field holders ${hubs}\n`)
  if (problems.length > 0) {
    console.error(`service.ts has ${String(problems.length)} coupling problem(s):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write('mirror coupling: within budget\n')
  }
}
