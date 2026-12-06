/**
 * The packed-agent version guard has to reject the bundle it was written for.
 *
 * `package-agent.mjs` refuses to pack an agent whose bundle does not declare its
 * manifest version. The check read the bundle with `String.includes`, so a bundle
 * built for `1.2.30` answered "yes" for a manifest at `1.2.3` — a stale build
 * passing the guard that exists to catch it, which is how an agent that lies about
 * its own version gets published.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { agentVersionDeclaration } from './agent-version.mjs'

/**
 * A bundle as esbuild emits it, with the version under test.
 *
 * @param {string} version - version to declare.
 * @returns {string} Bundle text.
 */
function bundle(version) {
  return `var AGENT_VERSION = ${JSON.stringify(version)};\nvar other = 1;\n`
}

describe('the agent version declaration', () => {
  it('matches the declaration the bundler emits', () => {
    for (const declaration of ['var', 'const', 'let']) {
      assert.equal(agentVersionDeclaration('1.2.3').test(`${declaration} AGENT_VERSION = "1.2.3"\n`), true, declaration)
    }
  })

  it('does not accept a longer version that starts with the same digits', () => {
    // The substring check answered true for every one of these.
    for (const built of ['1.2.30', '1.2.3-dev-20261206-025443-ojhh', '11.2.3', '1.2.3.4']) {
      assert.equal(agentVersionDeclaration('1.2.3').test(bundle(built)), false, built)
    }
  })

  it('does not accept a version that appears somewhere else in the bundle', () => {
    // Nothing declared: a comment or a dependency string naming the version is not
    // the declaration this guard reads.
    const text = '/* built for 1.2.3 */\nvar dependency = "1.2.3";\n'
    assert.equal(agentVersionDeclaration('1.2.3').test(text), false)
  })

  it('carries the declaration in a group, so the stamp can rewrite only the value', () => {
    const stamped = bundle('1.2.3').replace(
      agentVersionDeclaration('1.2.3'),
      '$<decl>"1.2.3-dev-20261206-025443-ojhh"',
    )
    assert.match(stamped, /^var AGENT_VERSION = "1\.2\.3-dev-20261206-025443-ojhh";/u)
  })

  it('treats the version as text, not as a pattern', () => {
    // A prerelease tag carries dots and dashes; a version that reached the pattern
    // unescaped would match other text, or throw.
    assert.equal(agentVersionDeclaration('1.2.3-rc.1').test(bundle('1.2.3-rc.1')), true)
    assert.equal(agentVersionDeclaration('1.2.3-rc.1').test(bundle('1x2x3-rcx1')), false)
  })
})
