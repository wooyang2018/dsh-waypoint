/**
 * Helpers every verb file needs and none of them owns.
 *
 * `requireApi` lived in `verbs.mjs`, so `forward-verbs.mjs` and `fault-verbs.mjs` —
 * which `verbs.mjs` imports to assemble the registry — could not use it without a
 * cycle and hand-wrote the guard instead, in three different sentences for one
 * mistake. `field` was copied verbatim into two of them.
 *
 * @module scripts/acceptance/verb-context
 */

/**
 * @typedef {import('./verbs.mjs').VerbContext} VerbContext
 */

/**
 * The host API, or a failure naming why it is missing.
 *
 * A scenario that needs the plugin mounted cannot run under the `agent` driver, and
 * saying so beats an `undefined` that reads as a plugin bug.
 *
 * @param {VerbContext} context
 * @returns {import('./drivers/host.mjs').HostApi}
 */
export function requireApi(context) {
  if (context.api === undefined) {
    throw new Error(
      `verb needs the host driver; this scenario declares requires.driver = ${context.requirements.driver ?? 'agent'}`,
    )
  }
  return context.api
}

/**
 * Read one `key=value` line out of a shell command's stdout.
 *
 * @param {string} output - what the remote command printed.
 * @param {string} key - the name to look for.
 * @returns {string} the value, or `''` when the line is absent.
 */
export function field(output, key) {
  const match = new RegExp(`^${key}=(.*)$`, 'mu').exec(output)
  return match?.[1]?.trim() ?? ''
}
