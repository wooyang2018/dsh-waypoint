/**
 * The packaging contract's freshness rule.
 *
 * A stale tarball is invisible from the verdict alone: the driver installs the
 * newest artifact, the agent it provisions is the one inside that artifact, and a
 * scenario then measures a build nobody chose. This is the check that notices, so
 * it is pinned here rather than discovered by a confusing acceptance failure.
 *
 * @module scripts/acceptance/package-contract.test
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { agentTarballVersion, archiveFreshnessProblems, archiveIsStale, bundledAgentIn, newestSourceMtime } from './package-contract.mjs'

/** One throwaway package directory with a source file and a tarball. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dshwp-package-contract-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'index.ts'), 'export {}\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  writeFileSync(join(dir, 'dsh-waypoint-1.2.1.tgz'), 'not a real archive')
  return dir
}

/**
 * Move one path to an explicit epoch-milliseconds instant.
 * @param {string} path File to touch.
 * @param {number} ms Epoch milliseconds.
 */
function setMtime(path, ms) {
  utimesSync(path, new Date(ms), new Date(ms))
}

test('an archive older than the sources is stale', () => {
  const dir = fixture()
  try {
    const tarball = join(dir, 'dsh-waypoint-1.2.1.tgz')
    setMtime(join(dir, 'package.json'), 900)
    setMtime(join(dir, 'src', 'index.ts'), 1_000)
    setMtime(tarball, 500)
    assert.equal(archiveIsStale(tarball, newestSourceMtime(dir)), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an archive packed after the last source edit is fresh', () => {
  const dir = fixture()
  try {
    const tarball = join(dir, 'dsh-waypoint-1.2.1.tgz')
    setMtime(join(dir, 'package.json'), 900)
    setMtime(join(dir, 'src', 'index.ts'), 1_000)
    setMtime(tarball, 2_000)
    assert.equal(archiveIsStale(tarball, newestSourceMtime(dir)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no artifact is not a stale artifact', () => {
  assert.equal(archiveIsStale(undefined, Date.now()), false)
  assert.equal(archiveIsStale(join(tmpdir(), 'missing-tarball.tgz'), Date.now()), false)
})

/**
 * A plugin tarball carrying one agent tarball at the path the plugin ships.
 *
 * The inner file only has to be an archive `tar -tzf` can list, because the
 * version comes from the entry name — the same record `package-agent.mjs` writes
 * after verifying the archive's manifest and bundled `AGENT_VERSION`.
 *
 * @param {string} dir Scratch directory.
 * @param {string} agentVersion Version to name the bundled agent.
 * @returns {string} Path of the packed plugin.
 */
function pluginTarball(dir, agentVersion) {
  const inner = join(dir, 'inner')
  mkdirSync(join(inner, 'package'), { recursive: true })
  writeFileSync(join(inner, 'package', 'package.json'), '{"name":"dsh-waypoint-agent"}\n')
  const agentTgz = join(dir, `dsh-waypoint-agent-${agentVersion}.tgz`)
  execFileSync('tar', ['-czf', agentTgz, '-C', inner, 'package'])

  const outer = join(dir, 'outer')
  mkdirSync(join(outer, 'package', 'assets'), { recursive: true })
  writeFileSync(join(outer, 'package', 'package.json'), '{"name":"dsh-waypoint"}\n')
  // `copyFileSync`, not `cp`: the fixture used to shell out to the POSIX utility,
  // which does not exist on a Windows checkout — the test failed with `spawnSync
  // cp ENOENT` before it ever exercised the contract it exists for. `tar` stays
  // external because the case is about reading a real archive.
  copyFileSync(agentTgz, join(outer, 'package', 'assets', `dsh-waypoint-agent-${agentVersion}.tgz`))
  const plugin = join(dir, 'dsh-waypoint-1.5.1.tgz')
  execFileSync('tar', ['-czf', plugin, '-C', outer, 'package'])
  return plugin
}

test('the bundled agent build is read from the plugin archive, not from assets', () => {
  // The two disagree exactly when a checkout rebuilt without repacking the
  // plugin: `pnpm build` refills `assets/`, and only `release-plugin.mjs` packs a
  // plugin around it. Comparing against `assets/` would then call the stale
  // archive clean while the run measures the agent inside that archive.
  const dir = mkdtempSync(join(tmpdir(), 'dshwp-agent-in-'))
  try {
    const plugin = pluginTarball(dir, '1.5.1-dev-20261211-085058-tbox')
    writeFileSync(join(dir, 'assets-newer.tgz'), '')
    const found = bundledAgentIn(plugin)
    assert.equal(found.ok, true)
    assert.equal(found.version, '1.5.1-dev-20261211-085058-tbox')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a plugin archive with no agent tarball reports why instead of a version', () => {
  // "Could not look" must not read as "matches", which is the whole reason the
  // result carries `ok` rather than an empty string a caller might compare.
  const dir = mkdtempSync(join(tmpdir(), 'dshwp-agent-in-'))
  try {
    const source = join(dir, 'pkg')
    mkdirSync(join(source, 'package'), { recursive: true })
    writeFileSync(join(source, 'package', 'package.json'), '{"name":"dsh-waypoint"}\n')
    const plugin = join(dir, 'plugin.tgz')
    execFileSync('tar', ['-czf', plugin, '-C', source, 'package'])
    const found = bundledAgentIn(plugin)
    assert.equal(found.ok, false)
    assert.match(String(found.error), /carries no agent tarball/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an agent version comes out of the file name and nothing else', () => {
  // The name is the record: `package-agent.mjs` verifies the packed manifest and
  // the packed `AGENT_VERSION` against it before the file is written.
  assert.equal(agentTarballVersion('package/assets/dsh-waypoint-agent-1.5.1.tgz'), '1.5.1')
  assert.equal(agentTarballVersion('dsh-waypoint-1.5.1.tgz'), '')
})

test('a fresh timestamp does not hide stale workspace builds or a different packed agent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshwp-freshness-problems-'))
  try {
    const root = join(dir, 'root')
    const pluginDir = join(root, 'packages', 'local-plugin')
    mkdirSync(join(pluginDir, 'assets'), { recursive: true })
    const tarball = join(dir, 'plugin.tgz')
    writeFileSync(tarball, 'not a real archive')
    utimesSync(tarball, new Date(4_000_000), new Date(4_000_000))
    const problems = archiveFreshnessProblems({
      tarball,
      root,
      workspaceProblems: [{ name: 'dsh-waypoint', relative: 'lib/index.js', reason: 'stale' }],
      bundledAgent: { ok: true, version: '1.6.0-dev-new' },
    })
    assert.ok(problems.some(problem => /lib\/index\.js is stale/u.test(problem)))
    assert.ok(problems.some(problem => /no built agent archive/u.test(problem)))

    const oldAgent = join(pluginDir, 'assets', 'dsh-waypoint-agent-1.6.0-dev-old.tgz')
    writeFileSync(oldAgent, '')
    utimesSync(oldAgent, new Date(3_000_000), new Date(3_000_000))
    const mismatch = archiveFreshnessProblems({
      tarball,
      root,
      workspaceProblems: [],
      bundledAgent: { ok: true, version: '1.6.0-dev-new' },
    })
    assert.ok(mismatch.some(problem => /carries agent .*build produced/u.test(problem)))

    const newAgent = join(pluginDir, 'assets', 'dsh-waypoint-agent-1.6.0-dev-new.tgz')
    writeFileSync(newAgent, '')
    utimesSync(newAgent, new Date(5_000_000), new Date(5_000_000))
    const clean = archiveFreshnessProblems({
      tarball,
      root,
      workspaceProblems: [],
      bundledAgent: { ok: true, version: '1.6.0-dev-new' },
    })
    assert.deepEqual(clean, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
