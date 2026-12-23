/**
 * What the npm registry answered, in three states rather than two.
 *
 * Every release-side question here — "is this version published?", "can the
 * tarball be served?" — was written as a `try`/`catch` whose `catch` meant "no".
 * That is only correct for one of the answers `npm view` can give: it exits
 * non-zero both for *this version does not exist* (`E404`) and for *I could not
 * ask* (a refused proxy, an expired token, `EAI_AGAIN`, a timeout). Collapsing
 * the second into the first made a network blip read as "the version is absent",
 * and the release script's response to an absent version is to publish it — on a
 * registry that refuses to overwrite one.
 *
 * So the two states become three, and `unknown` is never treated as a green
 * light. The distinction is central enough that it lives here rather than being
 * re-derived at each call site: `release-preflight.mjs` and `publish-local.mjs`
 * must not disagree about what a failed lookup meant.
 *
 * @module scripts/lib/registry
 */

/**
 * The exit status for "the registry could not be read, so nothing was done".
 *
 * Distinct from 1, which is an ordinary failure an operator retries: this one
 * means the state of the release is *unknown*, and the safe action is to look at
 * the registry by hand rather than to re-run. A script, a CI wrapper or a shell
 * `set -e` handler can tell the two apart and refuse to retry the second.
 */
export const UNVERIFIED_EXIT = 3

/**
 * What one failed `npm view` means.
 *
 * Only "the registry answered that this version is absent" is a green light. `npm
 * view` exits non-zero for that (E404) and, just as loudly, for a proxy that
 * refused, an expired token, or a DNS failure — and the checks that used this
 * once treated every non-zero exit as "not published", so a release could start
 * on a machine that never reached the registry at all. The E404 line is the one
 * signal that separates the two.
 *
 * @param {string} stderr What the failed command wrote to stderr.
 * @returns {{ published: boolean, failure?: string }} The reading, and the reason
 *   when the command did not answer.
 */
export function classifyViewFailure(stderr) {
  if (/(?:E404|404 Not Found)/iu.test(stderr)) return { published: false }
  const lines = stderr
    .split(/\r?\n/u)
    .map(line => line.trim())
    // npm closes every failure with where its log went, which says nothing about
    // the cause; the interesting lines are the first ones (code, syscall, reason).
    // Its own `warn`/`notice` lines are project configuration chatter that appears
    // on every command, so they are skipped too.
    .filter(line => line !== ''
      && !/^npm (?:warn|notice)\b/iu.test(line)
      && !/A complete log of this run/iu.test(line))
  // An empty stderr is *not* evidence of absence: the command failed and said
  // nothing, which is exactly a question that went unanswered. It lands here
  // rather than in the E404 branch above, so it reads as `unknown`.
  return { published: false, failure: lines.slice(0, 2).join(' / ') || 'no output from npm' }
}

/**
 * The stderr of a failed child process, as text.
 *
 * `execFileSync` throws an error whose `stderr` is a Buffer, an error carrying no
 * output throws something else entirely, and a spawn failure has neither. All
 * three are "the answer is not in hand", so all three must reach
 * {@link classifyViewFailure} as uninformative text rather than as an empty
 * success.
 *
 * @param {unknown} error The thrown value.
 * @returns {string}
 */
export function failureText(error) {
  if (typeof error === 'object' && error !== null && 'stderr' in error) {
    const stderr = /** @type {{ stderr: unknown }} */ (error).stderr
    if (stderr !== undefined && stderr !== null) return String(stderr)
  }
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * One registry question, answered in three states.
 *
 * `published` carries what came back; `absent` means the registry answered that
 * it does not have it, which is the only reading that licenses a publish;
 * `unknown` means the question was never answered, and the caller must stop
 * rather than act on it.
 *
 * The two published shapes are named after what they carry rather than sharing
 * one field name, because a version and a URL are not interchangeable and a
 * caller reading the wrong one should not typecheck.
 *
 * @typedef {{ state: 'published', version: string } | { state: 'absent' }
 *   | { state: 'unknown', failure: string }} RegistryVersionAnswer
 */

/**
 * @typedef {{ state: 'published', url: string } | { state: 'absent' }
 *   | { state: 'unknown', failure: string }} RegistryTarballAnswer
 */

/**
 * Run one `npm view` and classify its outcome.
 *
 * Generic in the published shape so each caller keeps its own: a version and a
 * URL are not interchangeable, and a shared union would let either be read where
 * the other belongs.
 *
 * @template {RegistryVersionAnswer | RegistryTarballAnswer} Answer
 * @param {(args: readonly string[]) => string} query Captured npm; throws on a
 *   non-zero exit, exactly as `execFileSync` does.
 * @param {readonly string[]} args The `npm view …` arguments.
 * @param {(stdout: string) => Answer} onAnswer How to read a successful answer; a
 *   success whose output is empty is the caller's call, because "the registry
 *   printed nothing" is not the same question for a version as for a URL.
 * @returns {Answer}
 */
function ask(query, args, onAnswer) {
  let stdout
  try {
    stdout = query(args)
  } catch (error) {
    const reading = classifyViewFailure(failureText(error))
    // `published: false` without a failure is the E404 reading — the only one
    // that licenses "this does not exist". An empty stderr lands the other way
    // (`failure` is set), so it cannot be mistaken for absence.
    return /** @type {Answer} */ (reading.published || reading.failure === undefined
      ? { state: 'absent' }
      : { state: 'unknown', failure: reading.failure })
  }
  return onAnswer(stdout)
}

/**
 * Is this exact version on the registry?
 *
 * Three answers, because the caller's response differs for each: `published`
 * skips an idempotent re-run, `absent` publishes, and `unknown` must stop the
 * release rather than repeat a publish the registry will refuse.
 *
 * @param {(args: readonly string[]) => string} query Captured npm.
 * @param {string} spec `name@version`.
 * @returns {RegistryVersionAnswer}
 */
export function readRegistryVersion(query, spec) {
  return ask(query, ['view', spec, 'version'], stdout => {
    const version = stdout.trim()
    // A successful `npm view` that printed nothing is not a version: npm exits 0
    // for `view` on a package with no matching field, and treating that as
    // published would skip a version that was never uploaded.
    if (version === '') {
      return { state: 'unknown', failure: `npm view ${spec} version printed nothing` }
    }
    return { state: 'published', version }
  })
}

/**
 * Where the registry says this version's tarball lives.
 *
 * The metadata and the tarball are written at different times, so a version that
 * has not propagated yet answers with a 404 — that is `absent`, and the caller
 * waits. A failed *lookup* is still `unknown`, and checking for the file must not
 * turn a connection error into "not propagated yet" and then into "the release is
 * broken after ten minutes of waiting".
 *
 * @param {(args: readonly string[]) => string} query Captured npm.
 * @param {string} spec `name@version`.
 * @returns {RegistryTarballAnswer}
 */
export function readRegistryTarball(query, spec) {
  return ask(query, ['view', spec, 'dist.tarball'], stdout => {
    const url = stdout.trim()
    if (url === '') {
      return { state: 'unknown', failure: `npm view ${spec} dist.tarball printed nothing` }
    }
    return { state: 'published', url }
  })
}
