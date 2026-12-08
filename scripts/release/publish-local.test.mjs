/**
 * The release gate, exercised without a registry, a token, or a build.
 *
 * `publish-local.mjs` used to be a hundred top-level statements: importing it ran
 * it, so none of its guards had a test. The two seams added for that are checked
 * here — the plan (a pure function of manifests and tarballs) and the publish half
 * (which takes its side effects as arguments).
 *
 * @module scripts/release/publish-local.test
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  UNVERIFIED_EXIT,
  envWithOtp,
  exitCodeFor,
  npmQuery,
  oneTimePassword,
  publishArgs,
  publishToken,
  readFlags,
  redactArgument,
  releasePlan,
  runPublish,
  tarballIsDownloadable,
} from './publish-local.mjs'
import { classifyViewFailure, failureText } from '../lib/registry.mjs'

/** @type {string[]} */
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/**
 * A temporary file that exists, standing in for a packed tarball.
 *
 * @param {string} name - file name inside the temporary directory.
 * @returns {string} absolute path.
 */
function tarball(name) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-local-'))
  dirs.push(dir)
  const file = join(dir, name)
  writeFileSync(file, '')
  return file
}

const MANIFESTS = {
  plugin: { name: 'dsh-waypoint', version: '1.2.3' },
  agent: { name: 'dsh-waypoint-agent', version: '1.2.3' },
}

describe('readFlags', () => {
  it('reads the three flags in any order', () => {
    assert.deepEqual(readFlags(['--dry-run', '--otp', '123456', '--publish-only']), {
      dryRun: true,
      publishOnly: true,
      otp: '123456',
    })
  })

  it('refuses an unknown argument with the usage line', () => {
    assert.throws(() => readFlags(['--publsh-only']), /unknown argument --publsh-only; usage:/u)
  })

  it('refuses a --otp with no code instead of dropping the flag', () => {
    // `--otp` as the last argument used to leave `otp: undefined` and publish
    // without a second factor, after the operator had explicitly asked for one.
    for (const argv of [
      ['--publish-only', '--otp'],
      ['--otp', '--dry-run'],
      ['--otp', '  '],
      ['--otp='],
      ['--otp=   '],
    ]) {
      assert.throws(() => readFlags(argv), /--otp needs a code/u, argv.join(' '))
    }
  })

  it('reads the attached --otp=<code> spelling npm users type', () => {
    // `--otp=123456` is ordinary CLI punctuation and was answered with "unknown
    // argument", which is both wrong and, as it happened, the one path that
    // printed the code back.
    assert.deepEqual(readFlags(['--publish-only', '--otp=123456']), {
      dryRun: false,
      publishOnly: true,
      otp: '123456',
    })
    assert.deepEqual(readFlags(['--otp=123456', '--dry-run']), {
      dryRun: true,
      publishOnly: false,
      otp: '123456',
    })
  })

  it('never prints a code that reached the unknown-argument path', () => {
    // The message an operator pastes into a bug report. Any spelling that carries
    // a value is redacted; the tool name survives so the typo is still readable.
    assert.equal(redactArgument('--otp=123456'), '--otp=<redacted>')
    assert.equal(redactArgument('--otp:123456'), '--otp:<redacted>')
    assert.equal(redactArgument('--otpp=123456'), '--otpp=<redacted>')
    assert.equal(redactArgument('--publsh-only'), '--publsh-only')
    assert.throws(
      () => readFlags(['--otpp=123456']),
      (error) => {
        assert.doesNotMatch(String(error), /123456/u, 'the code must not appear in the message')
        assert.match(String(error), /--otpp=<redacted>/u)
        return true
      },
    )
  })
})

describe('the one-time password', () => {
  // The code is a credential for thirty seconds. Two places it must not reach:
  // an error message (which gets copied into logs and bug reports) and the child's
  // argv (which every user of the machine can read, and which the dry run prints).
  it('never repeats the value it refused', () => {
    const mistyped = 'npm_0123456789abcdef0123456789abcdef'
    assert.throws(
      () => oneTimePassword({ otp: mistyped }, {}),
      (error) => {
        assert.ok(error instanceof Error)
        assert.equal(String(error.message).includes(mistyped), false, 'the refused value reached the message')
        assert.match(String(error.message), /6-8 digit/u)
        return true
      },
    )
  })

  it('reads the code from the flag or the environment, and ignores an empty one', () => {
    assert.equal(oneTimePassword({ otp: '123456' }, {}), '123456')
    assert.equal(oneTimePassword({ otp: undefined }, { NPM_OTP: ' 654321 ' }), '654321')
    assert.equal(oneTimePassword({ otp: undefined }, {}), undefined)
  })

  it('keeps the code out of the publish arguments and in the child environment', () => {
    const args = publishArgs('/tmp/dsh-waypoint-1.2.3.tgz')
    assert.deepEqual(args, ['publish', '/tmp/dsh-waypoint-1.2.3.tgz', '--access', 'public'])
    const env = envWithOtp({ NPM_CONFIG_AUTH_TYPE: 'legacy' }, '123456')
    assert.equal('NPM_CONFIG_OTP' in env, true)
    assert.equal(env.NPM_CONFIG_OTP, '123456')
    assert.equal(env.NPM_CONFIG_AUTH_TYPE, 'legacy', 'the rest of the environment is untouched')
  })

  it('leaves the environment alone when the run has no code', () => {
    const base = { NPM_CONFIG_AUTH_TYPE: 'legacy' }
    assert.equal(envWithOtp(base, undefined), base)
  })
})

describe('publishToken', () => {
  const TOKEN = 'npm_abcdefghijklmnopqrstuvwxyz0123456789'

  it('returns the value it found', () => {
    const token = publishToken(() => ({ value: TOKEN, source: 'the process environment' }))
    assert.equal(token, TOKEN)
  })

  it('says the lookup failed instead of telling the operator to set the variable', () => {
    // A store nobody could read may hold the token. Reporting "was not found" sent
    // the operator to `setx` on a machine where System Properties already listed it
    // — the false report that made the Windows lookup necessary in the first place.
    assert.throws(
      () => publishToken(() => ({ error: 'the Windows machine-scope environment: Access is denied' })),
      error => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /could not be read/u)
        assert.match(error.message, /Access is denied/u)
        assert.equal(/was not found/u.test(error.message), false)
        return true
      },
    )
  })

  it('reports a variable nothing holds as missing', () => {
    assert.throws(() => publishToken(() => undefined), /NPM_TOKEN was not found/u)
  })
})

/**
 * An npm stand-in whose behaviour lives in a file rather than in argv.
 *
 * `execFileSync` puts the arguments into its `Command failed: …` message, so a
 * marker passed as `-e` text would reach the classifier through the error message
 * even when stderr was discarded — and the case that pins stderr capture would
 * pass against the bug. The body belongs in a file for that reason.
 *
 * @param {string} source - JavaScript to run.
 * @returns {{ command: string, prefixArgs: string[] }}
 */
function fakeNpm(source) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-npm-'))
  dirs.push(dir)
  const script = join(dir, 'npm.mjs')
  writeFileSync(script, source)
  return { command: process.execPath, prefixArgs: [script] }
}

describe('npmQuery', () => {
  it('keeps the stderr the three-state lookup reads', () => {
    // The defect this pins is not in the classifier: `classifyViewFailure` reads
    // E404 out of stderr and calls an empty stderr `unknown` on purpose. The query
    // helper discarded stderr, so every ordinary "this version is absent" arrived
    // with nothing to read and stopped the release — which is what the first real
    // publish run after the three-state lookup landed did, on 1.5.0's E404 for an
    // agent version that had never been uploaded.
    //
    // The failing command is a file, not a `-e` string: the marker must exist only
    // on stderr, or the error's own `Command failed: …` message would carry it and
    // this case would pass with stderr discarded.
    const script = fakeNpm(`process.stderr.write('npm error code E404\\n'); process.exit(1)`)
    assert.throws(
      () => npmQuery(script, process.env, []),
      error => {
        // `execFileSync` carries the captured stderr, and the classifier has to be
        // able to read a real 404 from it.
        assert.match(failureText(error), /E404/u)
        assert.deepEqual(classifyViewFailure(failureText(error)), { published: false })
        return true
      },
    )
  })

  it('still reports a silent failure as an unanswered question', () => {
    // The other direction: capturing stderr must not turn "the command failed and
    // said nothing" into a 404. That is the state that has to stop a release.
    const script = fakeNpm('process.exit(1)')
    assert.throws(
      () => npmQuery(script, process.env, []),
      error => {
        const reading = classifyViewFailure(failureText(error))
        assert.equal(reading.published, false)
        assert.notEqual(reading.failure, undefined)
        return true
      },
    )
  })
})

describe('releasePlan', () => {
  it('publishes the agent before the plugin', () => {
    const pluginTarball = tarball('dsh-waypoint-1.2.3.tgz')
    const plan = releasePlan(MANIFESTS, { pluginTarball, agentTarballs: [tarball('agent.tgz')] })
    assert.deepEqual(plan.map(item => item.name), ['dsh-waypoint-agent', 'dsh-waypoint'])
    assert.deepEqual(plan.map(item => item.version), ['1.2.3', '1.2.3'])
  })

  it('names the missing plugin tarball instead of letting npm fail', () => {
    assert.throws(
      () => releasePlan(MANIFESTS, { pluginTarball: join(tmpdir(), 'absent.tgz'), agentTarballs: [tarball('a.tgz')] }),
      /no plugin tarball at .*absent\.tgz; run without --publish-only first/u,
    )
  })

  it('requires exactly one agent tarball', () => {
    assert.throws(
      () => releasePlan(MANIFESTS, { pluginTarball: tarball('p.tgz'), agentTarballs: [] }),
      /expected one agent tarball, found 0/u,
    )
  })
})

describe('runPublish', () => {
  const plan = [
    { name: 'dsh-waypoint-agent', version: '1.2.3', tarball: '/tmp/agent.tgz', why: 'provisioned onto every remote host' },
    { name: 'dsh-waypoint', version: '1.2.3', tarball: '/tmp/plugin.tgz', why: 'the installable bundle' },
  ]

  /**
   * Nothing is on the registry yet — the ordinary first run.
   * @returns {{ state: 'absent' }}
   */
  const allAbsent = () => ({ state: 'absent' })

  it('stops a dry run before verification', async () => {
    /** @type {string[]} */
    const published = []
    /** @type {string[]} */
    const verified = []
    /** @type {string[]} */
    const lines = []
    const result = await runPublish({
      plan,
      dryRun: true,
      sink: line => lines.push(line),
      registryLookup: allAbsent,
      publish: ({ spec }) => { published.push(spec) },
      verify: async spec => { verified.push(spec); return true },
    })
    assert.deepEqual(published, ['dsh-waypoint-agent@1.2.3', 'dsh-waypoint@1.2.3'])
    assert.deepEqual(verified, [], 'nothing new was published, so nothing is awaited')
    assert.ok(lines.some(line => line.includes('dry run: nothing was published')))
    assert.equal(result.status, 0)
  })

  it('verifies both packages after publishing them in plan order', async () => {
    /** @type {string[]} */
    const events = []
    /** @type {string[]} */
    const verified = []
    const result = await runPublish({
      plan,
      dryRun: false,
      sink: () => {},
      registryLookup: allAbsent,
      publish: ({ spec }) => { events.push(`publish:${spec}`) },
      verify: async spec => { verified.push(spec); events.push(`verify:${spec}`); return true },
    })
    assert.deepEqual(events, [
      'publish:dsh-waypoint-agent@1.2.3',
      'publish:dsh-waypoint@1.2.3',
      'verify:dsh-waypoint-agent@1.2.3',
      'verify:dsh-waypoint@1.2.3',
    ])
    assert.deepEqual(result.published, ['dsh-waypoint-agent@1.2.3', 'dsh-waypoint@1.2.3'])
  })

  it('raises the bump message when a tarball is not downloadable', async () => {
    await assert.rejects(
      runPublish({
        plan,
        dryRun: false,
        sink: () => {},
        registryLookup: allAbsent,
        publish: () => {},
        verify: async spec => spec !== 'dsh-waypoint@1.2.3',
      }),
      /published but not downloadable: dsh-waypoint@1\.2\.3\. A version cannot be republished; bump the version/u,
    )
  })

  it('publishes nothing when the registry could not be read', async () => {
    // The whole point of the three-state lookup. Before it, any failed `npm view`
    // was read as "not published", so this run proceeded to `npm publish` for a
    // version that might well exist — and npm refuses that *after* the tag and
    // the second factor have been spent.
    /** @type {string[]} */
    const published = []
    await assert.rejects(
      runPublish({
        plan,
        dryRun: false,
        sink: () => {},
        registryLookup: () => ({ state: 'unknown', failure: 'EAI_AGAIN network request failed' }),
        publish: ({ spec }) => { published.push(spec) },
        verify: async () => true,
      }),
      (error) => {
        assert.match(String(error), /could not confirm whether dsh-waypoint-agent@1\.2\.3/u)
        assert.match(String(error), /EAI_AGAIN/u, 'the raw reason must be shown')
        assert.match(String(error), /stopped/u)
        assert.doesNotMatch(String(error), /already published/u, 'this is not the duplicate-version message')
        return true
      },
    )
    assert.deepEqual(published, [], 'nothing may be published on an unanswerable lookup')
    assert.equal(exitCodeFor(new Error('an ordinary failure')), 1)
  })

  it('refuses to judge a tarball whose registry answer was unknown', async () => {
    // The other half of the three-state lookup, and the one that used to invent a
    // verdict: this loop waits up to ten minutes for a tarball to appear, and every
    // failed lookup was read as "not propagated yet". A refused connection
    // therefore burned the whole wait and then reported a healthy release as
    // broken. Waiting cannot fix a question that was never asked.
    await assert.rejects(
      tarballIsDownloadable(() => { throw new Error('ECONNREFUSED 127.0.0.1:4873') }, 'pkg@1.0.0', 1, () => {}),
      (error) => {
        assert.match(String(error), /could not confirm/u)
        assert.match(String(error), /ECONNREFUSED/u, 'the raw reason must be shown')
        return true
      },
    )
  })

  it('leaves an already-published version alone without re-verifying it', async () => {
    // Re-runnable partially failed runs are the reason this skip exists. The
    // tarball of a version this run did not publish is not this run's to prove —
    // and a version that is genuinely broken there cannot be fixed by bumping,
    // which is what the verification failure asks the operator to do.
    /** @type {string[]} */
    const events = []
    const result = await runPublish({
      plan,
      dryRun: false,
      sink: () => {},
      registryLookup: spec => spec === 'dsh-waypoint-agent@1.2.3'
        ? { state: 'published', version: '1.2.3' }
        : { state: 'absent' },
      publish: ({ spec }) => { events.push(`publish:${spec}`) },
      verify: async spec => { events.push(`verify:${spec}`); return true },
    })
    assert.deepEqual(events, ['publish:dsh-waypoint@1.2.3', 'verify:dsh-waypoint@1.2.3'])
    assert.deepEqual(result.published, ['dsh-waypoint@1.2.3'])
  })
})

describe('the exit status of an unverified release', () => {
  it('is its own status, so a wrapper can refuse to retry it', () => {
    // 1 means "something went wrong, run it again". The registry failure means
    // "nobody knows whether that version exists", and re-running is the one thing
    // that must not happen automatically.
    const unknown = Object.assign(new Error('could not confirm'), { exitCode: UNVERIFIED_EXIT })
    assert.equal(exitCodeFor(unknown), UNVERIFIED_EXIT)
    assert.notEqual(UNVERIFIED_EXIT, 1)
    assert.notEqual(UNVERIFIED_EXIT, 0)
    assert.equal(exitCodeFor(new Error('anything else')), 1)
    assert.equal(exitCodeFor(undefined), 1)
    // A bogus status from something else must not become a second exit code 0.
    assert.equal(exitCodeFor(Object.assign(new Error('x'), { exitCode: 0 })), 1)
    assert.equal(exitCodeFor(Object.assign(new Error('x'), { exitCode: 'nope' })), 1)
  })
})
