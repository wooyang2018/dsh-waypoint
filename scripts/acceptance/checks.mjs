/**
 * Check collection, expectation matching, and verdict folding.
 *
 * The harness keeps two kinds of assertion apart on purpose:
 *
 * - **exact** checks are what the run can prove by itself — a status code, a
 *   version string, a process count. They must stay the overwhelming majority,
 *   because they are reproducible and diffable between runs.
 * - **judged** checks are the handful of questions only a reader of the evidence
 *   can answer (did the card render, does the wording name the consequence). A
 *   model answers those, so they need a bound: a fixed answer set and a citation.
 *   An uncited "met" is downgraded rather than trusted — the failure mode in the
 *   other direction (a confident model marking a broken build green) is the one
 *   that costs a release.
 *
 * @module scripts/acceptance/checks
 */

/**
 * How a check is decided.
 *
 * @typedef {'exact' | 'judged'} CheckKind
 */

/**
 * What happened.
 *
 * `skipped` exists for a check a scenario declares but the environment cannot
 * reach (a desktop-only step under a headless run). It is not a pass: it is
 * visible in the tally so a shrinking suite cannot look like a growing one.
 *
 * @typedef {'pass' | 'fail' | 'inconclusive' | 'skipped'} CheckStatus
 */

/**
 * One line of the verdict.
 *
 * @typedef {object} Check
 * @property {string} id Stable identifier, used by a judgement file.
 * @property {CheckKind} kind
 * @property {string} assert What was claimed, in words.
 * @property {CheckStatus} status
 * @property {string} [detail] Observed value, on failure or when it helps.
 * @property {string} [rubric] The question for a judged check.
 * @property {string[]} [evidence] Artifact paths or event pointers a judgement cites.
 */

/**
 * A model's answer to one judged check.
 *
 * @typedef {object} Judgement
 * @property {'met' | 'not met' | 'cannot tell'} answer
 * @property {string[]} evidence At least one artifact path or transcript pointer.
 */

/**
 * Values a scenario may refer to without hard-coding them.
 *
 * @typedef {object} Markers
 * @property {string} manifest Version from the local plugin manifest.
 * @property {string} build Version of the tarball under test, which is what the remote must match.
 * @property {string} buildBase `build` without its `-dev-…` suffix: the release line.
 * @property {string} dshTarget The DSH release this build targets.
 * @property {string} target The SSH destination under test, as the operator named it.
 * @property {string} repoRoot Absolute path of the local checkout, for a scenario
 *   that types a local `@` file reference.
 */

/**
 * Marker name to the field of {@link Markers} it expands to.
 *
 * Exported so `scenarios.test.mjs` can check a scenario's markers against this
 * table instead of a second, shorter list.
 *
 * @type {Readonly<Record<string, keyof Markers>>}
 */
export const MARKER_NAMES = { $manifest: 'manifest', $build: 'build', $buildBase: 'buildBase', $dshTarget: 'dshTarget', $target: 'target', $repoRoot: 'repoRoot' }

/**
 * Substitute markers inside a scenario's arguments.
 *
 * `expect` compares through {@link applyExpect}; `args` reach verbs, which may
 * need the host's own name — a sidebar control's accessible name contains it, and
 * a scenario that hard-coded one machine's alias would be wrong on the next.
 *
 * Substitution is by substring, longest marker first, so a marker may sit inside
 * a longer string (`^$buildBase` in a regex). That is why the test that checks a
 * scenario's markers looks inside strings rather than at whole values.
 *
 * @param {unknown} value Any JSON-shaped value.
 * @param {Markers} markers Values to substitute.
 * @returns {unknown} A copy with markers replaced.
 */
export function expandMarkers(value, markers) {
  if (typeof value === 'string') {
    let result = value
    // Longest marker first: `$build` is a prefix of `$buildBase`, and replacing it
    // first would leave `…Base` in the pattern.
    const ordered = Object.entries(MARKER_NAMES).sort((left, right) => right[0].length - left[0].length)
    for (const [marker, name] of ordered) {
      if (result.includes(marker)) result = result.split(marker).join(markers[name])
    }
    return result
  }
  if (Array.isArray(value)) return value.map(entry => expandMarkers(entry, markers))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const copy = {}
    for (const [key, entry] of Object.entries(value)) copy[key] = expandMarkers(entry, markers)
    return copy
  }
  return value
}

/**
 * Create an empty check list.
 *
 * @returns {Check[]} A mutable list the verbs append to.
 */
export function createChecks() {
  return []
}

/**
 * Append one exact check.
 *
 * @param {Check[]} checks List to append to.
 * @param {string} id Identifier.
 * @param {string} assertion What is being claimed.
 * @param {boolean} ok Whether it held.
 * @param {string} [detail] Observed value.
 * @returns {void}
 */
export function exact(checks, id, assertion, ok, detail) {
  /** @type {Check} */
  const check = { id, kind: 'exact', assert: assertion, status: ok ? 'pass' : 'fail' }
  if (detail !== undefined) check.detail = detail
  checks.push(check)
}

/**
 * Append one judged check, unanswered.
 *
 * It lands as `inconclusive`; {@link applyJudgement} is what can turn it into a
 * pass, and only with a citation.
 *
 * @param {Check[]} checks List to append to.
 * @param {string} id Identifier.
 * @param {string} assertion What is being claimed.
 * @param {string} rubric The question a reader answers.
 * @returns {void}
 */
export function judged(checks, id, assertion, rubric) {
  checks.push({ id, kind: 'judged', assert: assertion, status: 'inconclusive', rubric, detail: 'awaiting judgement' })
}

/**
 * Append one skipped check.
 *
 * @param {Check[]} checks List to append to.
 * @param {string} id Identifier.
 * @param {string} assertion What could not be claimed.
 * @param {string} reason Why the environment could not reach it.
 * @returns {void}
 */
export function skipped(checks, id, assertion, reason) {
  checks.push({ id, kind: 'exact', assert: assertion, status: 'skipped', detail: reason })
}

/**
 * Compare one observed value against the scenario's expectation.
 *
 * Supported expectation forms, deliberately few:
 *
 * - a literal (string, number, boolean) — strict equality;
 * - a marker (`$manifest`, `$dshTarget`) — equality after substitution;
 * - `{ min: n }` — a number at least `n`;
 * - the reserved key `includes` — the observation is an array that must contain
 *   every listed entry.
 *
 * Anything richer belongs in a verb, not in a DSL: a scenario format that can
 * express arbitrary logic is one nobody reads.
 *
 * @param {Check[]} checks List to append to.
 * @param {string} stepId Step identifier, used as the check prefix.
 * @param {Record<string, unknown>} observations What the verb collected.
 * @param {Record<string, unknown>} expect The scenario's expectations.
 * @param {Markers} markers Values substituted for `$` names.
 * @returns {void}
 */
export function applyExpect(checks, stepId, observations, expect, markers) {
  for (const [key, want] of Object.entries(expect)) {
    const observed = observations[key]
    const id = `${stepId}.${key}`

    if (key === 'includes') {
      // Retired form: kept as an explicit failure so a scenario written against
      // the earlier shape reports a mistake instead of silently passing.
      exact(checks, id, 'the expectation names an observation, not a comparison', false, 'use capabilities: { includes: [...] }')
      continue
    }

    if (observed === undefined) {
      exact(checks, id, `observation "${key}" exists`, false, 'the verb did not report it')
      continue
    }

    // Two comparison forms, both written against the observation's own name:
    // `port: { min: 1 }` and `capabilities: { includes: [...] }`. A reserved
    // *key* would have made the expectation describe the observation instead of
    // the comparison, which read wrong in the first scenario that used it.
    if (typeof want === 'object' && want !== null && !Array.isArray(want)) {
      if ('min' in want) {
        const floor = Number(/** @type {{ min: unknown }} */ (want).min)
        const value = Number(observed)
        exact(checks, id, `${key} >= ${String(floor)}`, Number.isFinite(value) && value >= floor, String(observed))
        continue
      }
      if ('matches' in want) {
        const pattern = expandMarkers(String(/** @type {{ matches: unknown }} */ (want).matches), markers)
        const ok = new RegExp(String(pattern), 'u').test(String(observed))
        exact(checks, id, `${key} matches ${String(pattern)}`, ok, JSON.stringify(observed))
        continue
      }
      if ('includes' in want) {
        const actual = Array.isArray(observed) ? observed.map(entry => String(entry)) : []
        const listed = /** @type {{ includes: unknown }} */ (want).includes
        const wanted = Array.isArray(listed) ? listed.map(entry => String(entry)) : []
        const missing = wanted.filter(entry => !actual.includes(entry))
        exact(
          checks,
          id,
          `${key} includes [${wanted.join(', ')}]`,
          missing.length === 0,
          missing.length === 0 ? `${String(actual.length)} entries` : `missing ${missing.join(', ')}`,
        )
        continue
      }
      exact(checks, id, `${key} matches a supported expectation`, false, `unsupported expectation ${JSON.stringify(want)}`)
      continue
    }

    const markerName = typeof want === 'string' && want in MARKER_NAMES ? MARKER_NAMES[want] : undefined
    const resolved = markerName === undefined ? want : markers[markerName]

    exact(
      checks,
      id,
      `${key} === ${JSON.stringify(resolved)}`,
      observed === resolved,
      JSON.stringify(observed),
    )
  }
}

/**
 * Shape one thrown error as an observation a scenario can assert on.
 *
 * A step that declares `expectError` did not *fail*: the refusal is the
 * behaviour under test. The facts worth comparing are the classification and
 * the sentence, so the observation is flat — the same reason `state.view`
 * flattens a host row rather than making a scenario express a nested
 * comparison.
 *
 * Two codes rather than one, because a refusal that crosses the tunnel is
 * classified twice and only the second one is evidence about the host:
 * `code` is this side's own taxonomy (the plugin answers `agent/error` for
 * nearly every remote failure), while `remoteCode` is the code the remote
 * agent put on the wire — `session/model-unavailable` is the refusal, and
 * `agent/error` alone would also match a transport fault. An error carrying
 * neither answers `''` for both, which is what a scenario asserting
 * `code: { matches: ".+" }` fails on: an unclassified `TypeError` from a driver
 * defect is not the refusal anyone declared.
 *
 * @param {unknown} error Whatever the verb threw.
 * @param {(message: string) => string} redact Scrubs the message, because a
 *   refusal sentence can quote a path or a token.
 * @returns {{ code: string, remoteCode: string, uiKey: string, message: string, name: string }} The observation.
 */
export function thrownError(error, redact) {
  /** @type {{ code?: unknown, name?: unknown, message?: unknown, details?: unknown, ui?: unknown }} */
  const shaped = error !== null && typeof error === 'object' ? error : {}
  const details = shaped.details !== null && typeof shaped.details === 'object'
    ? /** @type {{ remoteCode?: unknown }} */ (shaped.details)
    : {}
  // The message key the browser renders, when the failing layer supplied one. A
  // host's refusal sentence is written in whatever language that host runs in,
  // so the client never renders it; asserting the key is asserting the contract
  // the client actually consumes. Three shapes are read because three layers can
  // be the one that threw: a `LocalError` carries `ui.key`, the driver's
  // `HostApiError` carries the envelope's `ui.key` as `uiKey`, and a re-wrapped
  // failure keeps the original as its `cause`.
  /** @param {unknown} value @returns {string} */
  const uiKeyOf = (value) => {
    if (typeof value !== 'object' || value === null) return ''
    const shape = /** @type {{ ui?: unknown, uiKey?: unknown }} */ (value)
    if (typeof shape.uiKey === 'string') return shape.uiKey
    const ui = shape.ui
    if (typeof ui !== 'object' || ui === null) return ''
    const key = /** @type {{ key?: unknown }} */ (ui).key
    return typeof key === 'string' ? key : ''
  }
  const message = error instanceof Error
    ? error.message
    : typeof shaped.message === 'string' ? shaped.message : String(error)
  const uiKey = uiKeyOf(error)
    || uiKeyOf(error instanceof Error ? error.cause : undefined)
  return {
    code: typeof shaped.code === 'string' ? shaped.code : '',
    remoteCode: typeof details.remoteCode === 'string' ? details.remoteCode : '',
    uiKey,
    message: redact(message),
    name: typeof shaped.name === 'string' ? shaped.name : '',
  }
}

/**
 * Merge a model's answers into the judged checks.
 *
 * The two rules that make this safe to accept:
 *
 * - an answer outside the fixed set is ignored (a parse failure must not look
 *   like a verdict), and
 * - `met` without at least one evidence reference is downgraded to
 *   `inconclusive`, because an uncited claim is exactly the shape of a
 *   plausible-looking hallucination.
 *
 * A judgement file is written by hand or by a model, so `evidence` is read as
 * "absent or an array" rather than assumed: an answer of `not met` with no
 * `evidence` key at all is a legitimate thing to write, and it used to throw a
 * `TypeError` out of the fold — which loses the whole verdict instead of the one
 * answer (`--resume` then reports a crashed run and no checks).
 *
 * @param {Check[]} checks List to update in place.
 * @param {Record<string, Judgement>} judgements Answers by check id.
 * @returns {string[]} Ids that were answered but rejected, for the report.
 */
export function applyJudgement(checks, judgements) {
  /** @type {string[]} */
  const rejected = []
  for (const check of checks) {
    if (check.kind !== 'judged') continue
    const judgement = judgements[check.id]
    if (judgement === undefined) continue
    const evidence = Array.isArray(judgement.evidence) ? judgement.evidence : []

    if (judgement.answer === 'not met') {
      check.status = 'fail'
      check.detail = 'judged not met'
      if (evidence.length > 0) check.evidence = evidence
      continue
    }
    if (judgement.answer === 'cannot tell') {
      check.status = 'inconclusive'
      check.detail = 'judged cannot tell'
      if (evidence.length > 0) check.evidence = evidence
      continue
    }
    if (judgement.answer !== 'met') {
      rejected.push(check.id)
      continue
    }
    if (evidence.length === 0) {
      check.status = 'inconclusive'
      check.detail = 'answered "met" with no evidence — not accepted'
      rejected.push(check.id)
      continue
    }
    check.status = 'pass'
    check.detail = 'judged met'
    check.evidence = evidence
  }
  return rejected
}

/**
 * Count the checks by status.
 *
 * @param {readonly Check[]} checks Checks to count.
 * @returns {{ total: number, pass: number, fail: number, inconclusive: number, skipped: number }} Counts.
 */
export function tally(checks) {
  /** @type {{ total: number, pass: number, fail: number, inconclusive: number, skipped: number }} */
  const counts = { total: checks.length, pass: 0, fail: 0, inconclusive: 0, skipped: 0 }
  for (const check of checks) counts[check.status] += 1
  return counts
}

/**
 * Fold checks into one verdict.
 *
 * A failure outranks an open question: if something provably broke, the run
 * failed even when other checks are still awaiting a reader. Skipped checks do
 * not hold a run open — they are reported in the tally instead.
 *
 * @param {readonly Check[]} checks Checks to fold.
 * @returns {'pass' | 'fail' | 'inconclusive'} The verdict.
 */
export function fold(checks) {
  if (checks.some(check => check.status === 'fail')) return 'fail'
  if (checks.some(check => check.status === 'inconclusive')) return 'inconclusive'
  return 'pass'
}
