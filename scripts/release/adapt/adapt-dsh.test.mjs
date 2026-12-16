/**
 * The adaptation CLI must fail cleanly before touching anything when its input is invalid.
 *
 * A successful bump needs the npm registry and a lockfile install; those paths are
 * covered by the pure planner tests and by running the tool against a real target.
 * These cases pin the cheap contract: usage errors exit 2, invalid versions are
 * reported as deterministic failures, and `--json` is the only stdout output.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { repoRoot } from '../../lib/paths.mjs'
import { checkVersions } from '../../lib/dsh-version.mjs'

const CLI = join(repoRoot, 'scripts', 'release', 'adapt', 'adapt-dsh.mjs')

/** @param {string[]} args */
function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
  })
}

describe('adapt-dsh CLI', () => {
  it('rejects a missing command or version with exit 2', () => {
    assert.equal(run([]).status, 2)
    assert.equal(run(['check']).status, 2)
    assert.equal(run(['bump']).status, 2)
    assert.equal(run(['nope', '1.2.3']).status, 2)
  })

  it('reports an invalid version as a deterministic failure in JSON', () => {
    const result = run(['check', 'not-a-version', '--json'])
    assert.equal(result.status, 1)
    const document = JSON.parse(result.stdout)
    assert.equal(document.exitCode, 1)
    assert.ok(document.items.some(/** @param {{ id: string }} item */ item => item.id === 'version'))
  })

  it('does not bump onto the version the tree already pins', () => {
    const current = checkVersions().target
    assert.ok(current !== undefined)
    const result = run(['bump', current, '--dry-run', '--json'])
    assert.equal(result.status, 1)
    const document = JSON.parse(result.stdout)
    assert.ok(document.items.some(/** @param {{ detail: string }} item */ item => item.detail.includes('already on')))
  })
})
