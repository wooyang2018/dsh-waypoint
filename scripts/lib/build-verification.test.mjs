/**
 * The build identity checks that sit between a packed artifact and what a
 * profile really installed.
 *
 * A version string cannot prove which agent code a plugin tarball carries: a
 * repack after a partial rebuild keeps the new plugin version and the previous
 * embedded agent. These cases build tiny real archives and assert on what the
 * helpers read out of them.
 *
 * @module scripts/lib/build-verification.test
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  agentBundleFreshness,
  installedBuildIdentity,
  pluginBuildIdentity,
  verifyInstalledBuild,
} from './build-verification.mjs'

function scratch() {
  return mkdtempSync(join(tmpdir(), 'dshwp-build-verification-'))
}

/**
 * A plugin tarball carrying a manifest version and one embedded agent.
 *
 * @param {string} dir Scratch directory.
 * @param {{ version: string, agentFile: string }} spec Manifest version and embedded agent file name.
 * @returns {string} Path of the archive.
 */
function pluginTarball(dir, { version, agentFile }) {
  const source = join(dir, `plugin-src-${version}`)
  mkdirSync(join(source, 'package', 'assets'), { recursive: true })
  writeFileSync(join(source, 'package', 'package.json'), JSON.stringify({ name: 'dsh-waypoint', version }))
  writeFileSync(join(source, 'package', 'assets', agentFile), 'placeholder')
  const target = join(dir, `dsh-waypoint-${version}.tgz`)
  execFileSync('tar', ['-czf', target, '-C', source, 'package'])
  return target
}

/**
 * One installed profile directory.
 *
 * @param {string} home DSH home.
 * @param {string} profile Profile name.
 * @param {{ version: string, agentFile: string }} spec Version and embedded agent file.
 */
function installProfile(home, profile, { version, agentFile }) {
  const root = join(home, 'profiles', profile, 'node_modules', 'dsh-waypoint')
  mkdirSync(join(root, 'assets'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-waypoint', version }))
  writeFileSync(join(root, 'assets', agentFile), 'placeholder')
}

test('a bundle older than its sources is stale, and a newer one is not', () => {
  const dir = scratch()
  try {
    const agentDir = join(dir, 'agent')
    mkdirSync(join(agentDir, 'src'), { recursive: true })
    mkdirSync(join(agentDir, 'lib'), { recursive: true })
    writeFileSync(join(agentDir, 'package.json'), '{}\n')
    utimesSync(join(agentDir, 'package.json'), 500, 500)
    writeFileSync(join(agentDir, 'src', 'index.ts'), 'export {}\n')
    const built = join(agentDir, 'lib', 'index.js')
    writeFileSync(built, '// built\n')
    utimesSync(join(agentDir, 'src', 'index.ts'), 1_000, 1_000)
    utimesSync(built, 500, 500)
    assert.equal(agentBundleFreshness({ agentDir, built }).stale, true)
    utimesSync(built, 2_000, 2_000)
    assert.equal(agentBundleFreshness({ agentDir, built }).stale, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the plugin identity comes from the archive, not from its file name', () => {
  const dir = scratch()
  try {
    const agent = 'dsh-waypoint-agent-1.6.0-dev-20261214-000000-abcd.tgz'
    const tarball = pluginTarball(dir, { version: '1.7.0-dev-x', agentFile: agent })
    assert.deepEqual(pluginBuildIdentity(tarball), { version: '1.7.0-dev-x', agentFile: agent })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an archive carrying two agent tarballs is refused rather than guessed', () => {
  const dir = scratch()
  try {
    const source = join(dir, 'pkg')
    mkdirSync(join(source, 'package', 'assets'), { recursive: true })
    writeFileSync(join(source, 'package', 'package.json'), JSON.stringify({ name: 'dsh-waypoint', version: '1.0.0' }))
    writeFileSync(join(source, 'package', 'assets', 'dsh-waypoint-agent-1.0.0.tgz'), 'a')
    writeFileSync(join(source, 'package', 'assets', 'dsh-waypoint-agent-1.0.1.tgz'), 'b')
    const tarball = join(dir, 'plugin.tgz')
    execFileSync('tar', ['-czf', tarball, '-C', source, 'package'])
    assert.throws(() => pluginBuildIdentity(tarball), /carries 2 agent tarballs/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an installed agent that differs from the packaged one fails the verification', () => {
  const dir = scratch()
  try {
    const home = join(dir, 'dsh-home')
    const tarball = pluginTarball(dir, {
      version: '1.7.0-dev-x',
      agentFile: 'dsh-waypoint-agent-1.6.0-dev-new.tgz',
    })
    const expected = pluginBuildIdentity(tarball)
    installProfile(home, 'web', expected)
    assert.deepEqual(installedBuildIdentity({ dshHome: home, profile: 'web' }), expected)
    assert.deepEqual(verifyInstalledBuild({ dshHome: home, profile: 'web', tarball }), expected)

    rmSync(join(home, 'profiles', 'web'), { recursive: true, force: true })
    installProfile(home, 'web', { version: expected.version, agentFile: 'dsh-waypoint-agent-1.6.0-dev-old.tgz' })
    assert.throws(
      () => verifyInstalledBuild({ dshHome: home, profile: 'web', tarball }),
      /installed agent dsh-waypoint-agent-1\.6\.0-dev-old\.tgz, expected dsh-waypoint-agent-1\.6\.0-dev-new\.tgz/u,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
