/**
 * Read `--flag value` pairs out of a script's argv.
 *
 * `run.mjs` and `suite.mjs` carried the same parser verbatim, and `stringArg`
 * lived in one of them. A flag parser drifting between the runner and the suite
 * would accept a flag in one and ignore it in the other, with both reporting
 * success. Only the lenient shape is shared: scripts that must refuse an unknown
 * argument (`install-local`, `clean`, `publish-local`) keep their own strict
 * parsers, because their error messages and validation are part of what they do.
 *
 * @module scripts/lib/args
 */

/**
 * @typedef {Record<string, string | boolean>} ParsedArgs
 */

/**
 * Parse `--name value`, `--name=value` and bare `--flag` tokens.
 *
 * A token that does not start with `--` is skipped. A flag followed by another
 * flag or by nothing gets `true`; otherwise the next token becomes its value.
 *
 * @param {readonly string[]} argv Arguments after the script name.
 * @returns {ParsedArgs} Parsed flags.
 */
export function parseArgs(argv) {
  /** @type {ParsedArgs} */
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === undefined || !token.startsWith('--')) continue
    const equals = token.indexOf('=')
    if (equals !== -1) {
      parsed[token.slice(2, equals)] = token.slice(equals + 1)
      continue
    }
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      parsed[name] = true
      continue
    }
    parsed[name] = next
    index += 1
  }
  return parsed
}

/**
 * A string flag's value, or the fallback when it is absent or boolean.
 *
 * @param {ParsedArgs} args Parsed flags.
 * @param {string} name Flag name without the leading `--`.
 * @param {string} fallback Value to use when the flag carries no string.
 * @returns {string}
 */
export function stringArg(args, name, fallback) {
  const value = args[name]
  return typeof value === 'string' ? value : fallback
}
