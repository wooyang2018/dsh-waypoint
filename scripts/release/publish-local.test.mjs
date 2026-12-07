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
  envWithOtp,
  oneTimePassword,
  publishArgs,
  publishToken,
  readFlags,
  redactArgument,
  releasePlan,
  runPublish,
} from './publish-local.mjs'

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
        publish: () => {},
        verify: async spec => spec !== 'dsh-waypoint@1.2.3',
      }),
      /published but not downloadable: dsh-waypoint@1\.2\.3\. A version cannot be republished; bump the version/u,
    )
  })
})
