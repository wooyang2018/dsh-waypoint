/**
 * The registry question has three answers, and only one of them is a green light.
 *
 * `publish-local.mjs` used to ask "is this version published?" with a
 * `try`/`catch` whose `catch` returned `false`. That reads a network failure, an
 * expired token and a refused proxy as "this version does not exist", and the
 * script's response to an absent version is to publish it — on a registry that
 * refuses to overwrite one. These cases pin the three states and, just as
 * importantly, the one input that looks like absence but is not: an empty stderr.
 *
 * @module scripts/lib/registry.test
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { classifyViewFailure, failureText, readRegistryTarball, readRegistryVersion } from './registry.mjs'

/**
 * A `query` that succeeds with this stdout.
 * @param {string} stdout
 * @returns {(args: readonly string[]) => string}
 */
const answering = stdout => () => stdout

/**
 * A `query` that fails the way `execFileSync` does — an error carrying a Buffer
 * on `stderr`, which is the shape the real call produces.
 * @param {string} stderr
 * @returns {(args: readonly string[]) => string}
 */
const failing = stderr => () => {
  throw Object.assign(new Error('Command failed: npm view'), { stderr: Buffer.from(stderr, 'utf8') })
}

describe('readRegistryVersion', () => {
  it('reports a published version, with the version it read', () => {
    // The shape the spec asks for: a plain `{ state: 'published', version }`, so
    // the caller reads the version the registry actually holds rather than the
    // one it asked for.
    assert.deepEqual(
      readRegistryVersion(answering('1.2.3\n'), 'dsh-waypoint@1.2.3'),
      { state: 'published', version: '1.2.3' },
    )
  })

  it('reports an E404 as absent, which is the one case that licenses publishing', () => {
    // `npm view` exits non-zero for a version that does not exist. This is the
    // only failure that means "go ahead".
    assert.deepEqual(
      readRegistryVersion(
        failing('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/dsh-waypoint'),
        'dsh-waypoint@9.9.9',
      ),
      { state: 'absent' },
    )
  })

  it('reports a network failure as unknown, quoting the reason', () => {
    // The regression: any failure used to mean "not published", so this answer
    // made the script publish a version that may already exist.
    const answer = readRegistryVersion(
      failing('npm error code EAI_AGAIN\nnpm error network request to https://registry.npmjs.org/dsh-waypoint failed'),
      'dsh-waypoint@1.2.3',
    )
    assert.equal(answer.state, 'unknown')
    assert.match(answer.failure, /network request/u)
  })

  it('treats an empty stderr as unknown rather than absent', () => {
    // The trap. A command that failed and printed nothing did not answer "this
    // version is absent" — it failed to answer at all. Reading silence as
    // absence is what puts a publish behind a lookup nobody could make.
    const answer = readRegistryVersion(failing(''), 'dsh-waypoint@1.2.3')
    assert.equal(answer.state, 'unknown')
    assert.match(answer.failure, /no output from npm/u)

    // And the same for a success that printed nothing: npm exits 0 for `view` on
    // a field a package does not carry, so an empty answer is not a version.
    const silent = readRegistryVersion(answering('   \n'), 'dsh-waypoint@1.2.3')
    assert.equal(silent.state, 'unknown')
    assert.match(silent.failure, /printed nothing/u)
  })

  it('ignores npm chatter so the failure names a cause', () => {
    const answer = readRegistryVersion(
      failing([
        'npm warn config production Use `--omit=dev` instead.',
        'npm error code ECONNREFUSED',
        'npm error syscall connect',
        'npm notice',
        'npm error A complete log of this run can be found in: /home/u/.npm/_logs/x.log',
      ].join('\n')),
      'dsh-waypoint@1.2.3',
    )
    assert.equal(answer.state, 'unknown')
    // The code and the syscall, not the boilerplate around them.
    assert.match(answer.failure, /ECONNREFUSED/u)
    assert.match(answer.failure, /connect/u)
    assert.doesNotMatch(answer.failure, /A complete log/u)
  })
})

describe('readRegistryTarball', () => {
  it('reports the URL when the registry can serve the file', () => {
    assert.deepEqual(
      readRegistryTarball(answering('https://registry.npmjs.org/dsh-waypoint/-/dsh-waypoint-1.2.3.tgz\n'), 'dsh-waypoint@1.2.3'),
      { state: 'published', url: 'https://registry.npmjs.org/dsh-waypoint/-/dsh-waypoint-1.2.3.tgz' },
    )
  })

  it('reports a 404 as absent, so the caller keeps waiting for propagation', () => {
    assert.deepEqual(
      readRegistryTarball(failing('npm error code E404\nnpm error 404 Not Found'), 'dsh-waypoint@1.2.3'),
      { state: 'absent' },
    )
  })

  it('reports an unreachable registry as unknown instead of "not propagated yet"', () => {
    // The waiting loop treats `absent` as "try again in fifteen seconds", which is
    // right for propagation and wrong for a connection that is not there: it
    // burned the full ten minutes and then blamed the release.
    const answer = readRegistryTarball(failing('npm error code ETIMEDOUT\nnpm error network timeout'), 'dsh-waypoint@1.2.3')
    assert.equal(answer.state, 'unknown')
    assert.match(answer.failure, /timeout/u)
  })
})

describe('failureText', () => {
  it('reads the stderr of the thrown error, whatever carried it', () => {
    assert.equal(failureText(Object.assign(new Error('failed'), { stderr: Buffer.from('from a buffer') })), 'from a buffer')
    assert.equal(failureText(Object.assign(new Error('failed'), { stderr: 'from a string' })), 'from a string')
    // A spawn failure has no stderr at all; the message is all there is.
    assert.match(failureText(new Error('spawn scp ENOENT')), /ENOENT/u)
    assert.equal(failureText('a bare string'), 'a bare string')
  })
})

describe('classifyViewFailure', () => {
  // The preflight's five existing cases moved with the function. These two are
  // the ones that describe the move: the same input, the same answer, from the
  // module both release scripts now read.
  it('still separates an E404 from every other failure', () => {
    assert.deepEqual(classifyViewFailure('npm error code E404\nnpm error 404 Not Found'), { published: false })
    assert.match(classifyViewFailure('npm error code EACCES').failure ?? '', /EACCES/u)
  })
})
