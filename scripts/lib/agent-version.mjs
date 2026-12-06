/**
 * The version declaration a packed agent bundle carries.
 *
 * `package-agent.mjs` stamps a development build by rewriting the `AGENT_VERSION`
 * the bundler emitted, and it refuses to pack a bundle that does not declare the
 * version its manifest names. Both halves have to agree on what "declares" means,
 * so the pattern lives here once.
 *
 * It is a **whole-value** match, not a substring one. The guard used
 * `String.includes(version)`, and a bundle built for `1.2.30` contains `1.2.3`:
 * bumping the manifest to `1.2.3` against a stale bundle passed the check written
 * to catch exactly that, and the shipped agent reported a version nobody had
 * built.
 *
 * The bundler emits `var AGENT_VERSION = "<version>"`, so the declaration is
 * matched with that shape rather than by assuming the source's `const` form.
 *
 * @module scripts/lib/agent-version
 */

/**
 * The declaration that carries `version`, as a regular expression.
 *
 * The pattern ends at the closing quote, which is what makes it exact: the text
 * after the digits has to be the end of the literal, not a longer version.
 *
 * @param {string} version - the version the packed bundle must declare.
 * @returns {RegExp} A pattern with a `decl` group around the assignment.
 */
export function agentVersionDeclaration(version) {
  return new RegExp(
    `(?<decl>\\b(?:var|const|let) AGENT_VERSION = )${JSON.stringify(version).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`,
    'u',
  )
}
