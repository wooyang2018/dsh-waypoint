/**
 * The acceptance build preparation must happen before a host is touched.
 *
 * The checkout's build output is shared by every run, and the packer prunes
 * previous development archives. These cases pin the order, the explicit
 * skip paths, failure behavior and the lock that keeps two runs from measuring
 * each other's intermediate state.
 *
 * @module scripts/acceptance/build.test
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { BuildPreparationError, buildLockPath, prepareAcceptanceArtifact, snapshotPluginArchive, withBuildLock } from './build.mjs'

/**
 * A throwaway checkout with a plugin package directory.
 *
 * @returns {string}
 */
function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'dshwp-acceptance-build-'))
  mkdirSync(join(root, 'packages', 'local-plugin'), { recursive: true })
  mkdirSync(join(root, 'scripts', 'release'), { recursive: true })
  return root
}

/**
 * A command runner that records calls and can create the packed archive.
 *
 * @param {string} root Checkout root.
 * @param {string[]} calls Receives `stage:argv` strings.
 * @param {{ failBuild?: boolean }} [options]
 * @returns {(command: import('./build.mjs').BuildCommand, record: (text: string) => void) => Promise<import('./build.mjs').BuildCommandResult>}
 */
function runner(root, calls, options = {}) {
  return async (command, record) => {
    const stage = command.args.includes('build') ? 'build' : 'pack'
    calls.push(`${stage}:${command.args.join(' ')}`)
    record(`output from ${stage}\n`)
    if (stage === 'pack') {
      const tarball = join(root, 'packed.tgz')
      writeFileSync(tarball, 'packed')
      return { code: 0, stdout: `${tarball}\n`, stderr: '' }
    }
    if (options.failBuild === true) {
      return { code: 1, stdout: '', stderr: 'tsc failed\n' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

test('the default builds the workspace before packing, then snapshots the packer output', async () => {
  const root = checkout()
  try {
    const outDir = join(root, 'out')
    /** @type {string[]} */
    const calls = []
    const prepared = await prepareAcceptanceArtifact({
      root,
      outDir,
      lockPath: join(root, 'lock'),
      notify: () => {},
      execute: runner(root, calls),
    })
    assert.equal(prepared.mode, 'built')
    assert.equal(calls.length, 2)
    const [buildCall = '', packCall = ''] = calls
    assert.match(buildCall, /^build:/u)
    assert.match(buildCall, /-r --workspace-concurrency=1 build/u)
    assert.match(packCall, /^pack:/u)
    assert.match(packCall, /scripts[\\/]release[\\/]release-plugin\.mjs/u)
    assert.equal(existsSync(prepared.tarball), true)
    assert.notEqual(prepared.tarball, join(root, 'packed.tgz'))
    assert.match(readFileSync(prepared.logPath, 'utf8'), /output from build/u)
    assert.match(readFileSync(prepared.logPath, 'utf8'), /output from pack/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failed build stops before packing and names the stage', async () => {
  const root = checkout()
  try {
    /** @type {string[]} */
    const calls = []
    await assert.rejects(
      prepareAcceptanceArtifact({
        root,
        outDir: join(root, 'out'),
        lockPath: join(root, 'lock'),
        notify: () => {},
        execute: runner(root, calls, { failBuild: true }),
      }),
      error => error instanceof BuildPreparationError && error.stage === 'build' && /tsc failed/u.test(error.message),
    )
    assert.equal(calls.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--no-build snapshots the newest checkout archive without running a command', async () => {
  const root = checkout()
  try {
    const old = join(root, 'packages', 'local-plugin', 'dsh-waypoint-1.0.0-old.tgz')
    const newest = join(root, 'packages', 'local-plugin', 'dsh-waypoint-1.0.0-new.tgz')
    writeFileSync(old, 'old')
    writeFileSync(newest, 'new')
    utimesSync(old, new Date(1_000_000), new Date(1_000_000))
    utimesSync(newest, new Date(2_000_000), new Date(2_000_000))
    /** @type {string[]} */
    const calls = []
    const prepared = await prepareAcceptanceArtifact({
      root,
      outDir: join(root, 'out'),
      noBuild: true,
      lockPath: join(root, 'lock'),
      notify: () => {},
      execute: runner(root, calls),
    })
    assert.equal(prepared.mode, 'skipped')
    assert.equal(calls.length, 0)
    assert.match(prepared.tarball, /1\.0\.0-new\.tgz$/u)
    assert.equal(statSync(prepared.tarball).mtimeMs, 2_000_000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--no-build and --plugin-spec are mutually exclusive', async () => {
  const root = checkout()
  try {
    await assert.rejects(
      prepareAcceptanceArtifact({
        root,
        outDir: join(root, 'out'),
        noBuild: true,
        pluginSpec: join(root, 'x.tgz'),
        lockPath: join(root, 'lock'),
        notify: () => {},
      }),
      error => error instanceof BuildPreparationError && /cannot be used together/u.test(error.message),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('--plugin-spec copies the named archive and keeps its modification time', () => {
  const root = checkout()
  try {
    const source = join(root, 'given.tgz')
    writeFileSync(source, 'given')
    utimesSync(source, new Date(3_000_000), new Date(3_000_000))
    const copy = snapshotPluginArchive(source, join(root, 'out'))
    assert.equal(copy.endsWith(join('artifact', 'given.tgz')), true)
    assert.equal(statSync(copy).mtimeMs, 3_000_000)
    assert.equal(readFileSync(copy, 'utf8'), 'given')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the lock serializes holders and recovers an owner that is gone', async () => {
  const root = checkout()
  try {
    const lockPath = buildLockPath(root)
    mkdirSync(lockPath, { recursive: true })
    writeFileSync(join(lockPath, 'owner.json'), '{"pid":999999}\n')
    const value = await withBuildLock(
      { lockPath, isAlive: () => false, timeoutMs: 100 },
      async () => 'recovered',
    )
    assert.equal(value, 'recovered')
    assert.equal(existsSync(lockPath), false)

    mkdirSync(lockPath, { recursive: true })
    writeFileSync(join(lockPath, 'owner.json'), '{"pid":123}\n')
    await assert.rejects(
      withBuildLock(
        { lockPath, isAlive: () => true, timeoutMs: 0, sleep: async () => {} },
        async () => 'never',
      ),
      error => error instanceof BuildPreparationError && error.stage === 'lock',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
