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

import { readFlags, releasePlan, runPublish } from './publish-local.mjs'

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
