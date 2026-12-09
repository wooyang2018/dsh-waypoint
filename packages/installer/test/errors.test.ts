import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  BOOTSTRAP_EXIT_CODES,
  EXIT,
  InstallerError,
  describeBootstrapExit,
  installerErrorForExit,
} from '../src/errors.ts'
import { renderBootstrapScript } from '../src/bootstrap.ts'
import { renderRestartScript } from '../src/restart.ts'

/**
 * Intentional `exit N` statements either script can return.
 *
 * The restart path reports its own codes (`dsh` gone from the prefix), so the
 * table has to be checked against both renderers or that code would look
 * documented-but-unused.
 */
function scriptedExitCodes(): number[] {
  const bootstrap = renderBootstrapScript({
    profile: 'web',
    port: 0,
    dshHome: '/srv/dsh',
    dshVersion: '0.2.2-rc.5',
    pnpmVersion: '11.21.0',
    start: 'systemd',
    agentTarball: '/tmp/a.tgz',
  })
  const restart = renderRestartScript({
    profile: 'web',
    port: 0,
    dshHome: '/srv/dsh',
    dshVersion: '0.2.2-rc.5',
    start: 'systemd',
  })
  const codes = new Set<number>()
  // Codes appear both as a bare `exit 24` line and inline as `… || exit 25`.
  for (const script of [bootstrap, restart]) {
    for (const match of script.matchAll(/\bexit (\d+)\b/gu)) codes.add(Number(match[1]))
  }
  return [...codes].sort((left, right) => left - right)
}

/**
 * One `exit N` site in a rendered script, with the block that explains it.
 *
 * The shell prints the cause on the lines above the code, and that pairing is
 * the contract: `describeBootstrapExit` turns the number into the message the
 * UI shows, so a code attached to the wrong failure sends the operator to the
 * wrong installer code with the wrong text. Asserting only "this number is in
 * the table" stayed true while `exit 25` grew a second, unrelated meaning.
 *
 * @param script - one rendered script.
 * @returns one entry per site, in the order the script runs them.
 */
function exitSites(script: string): Array<{ code: number, context: string }> {
  const lines = script.split('\n')
  const sites: Array<{ code: number, context: string }> = []
  lines.forEach((line, index) => {
    const match = /^\s*exit (\d+)$/u.exec(line)
    if (match === null) return
    sites.push({ code: Number(match[1]), context: lines.slice(Math.max(0, index - 12), index).join('\n') })
  })
  return sites
}

/**
 * Assert that each code sits on the failure its table entry is written for.
 *
 * @param script - one rendered script.
 * @param expected - `[code, text that only that failure's block says]`, in
 *   render order, so a repeated code is pinned once per arm.
 */
function assertExitSites(script: string, expected: ReadonlyArray<readonly [number, string]>): void {
  const sites = exitSites(script)
  assert.equal(sites.length, expected.length, `expected ${String(expected.length)} exit site(s), found ${String(sites.length)}`)
  sites.forEach((site, index) => {
    const [code, marker] = expected[index]!
    // Reported together: "the number changed" and "the failure changed" are the
    // same defect, and a reader needs both halves to see which arm moved.
    assert.equal(
      `${String(site.code)} ${site.context.includes(marker) ? 'on-its-own-failure' : 'on-another-failure'}`,
      `${String(code)} on-its-own-failure`,
      `exit site ${String(index)} must be exit ${String(code)} explaining itself with "${marker}", but it renders as:\n${site.context}`,
    )
  })
}

describe('bootstrap exit codes', () => {
  const bootstrap = renderBootstrapScript({
    profile: 'web',
    port: 0,
    dshHome: '/srv/dsh',
    dshVersion: '0.2.2-rc.5',
    pnpmVersion: '11.21.0',
    start: 'systemd',
    agentTarball: '/tmp/a.tgz',
  })
  const restart = renderRestartScript({
    profile: 'web',
    port: 0,
    dshHome: '/srv/dsh',
    dshVersion: '0.2.2-rc.5',
    start: 'systemd',
  })

  it('describes every code the script actually returns', () => {
    const scripted = scriptedExitCodes()
    assert.ok(scripted.length > 0, 'expected the script to contain exit statements')
    for (const code of scripted) {
      const entry = describeBootstrapExit(code)
      assert.notEqual(entry, undefined, `exit ${String(code)} has no documented cause`)
      assert.ok(entry!.message.length > 0)
    }
  })

  it('keeps the table free of codes the script never returns', () => {
    const scripted = new Set(scriptedExitCodes())
    for (const entry of BOOTSTRAP_EXIT_CODES) {
      assert.ok(scripted.has(entry.code), `exit ${String(entry.code)} is documented but unused`)
    }
  })

  it('maps each code to a distinct installer code', () => {
    const codes = BOOTSTRAP_EXIT_CODES.map(entry => entry.installerCode)
    assert.equal(new Set(codes).size, codes.length)
  })

  it('puts each code on the failure the table documents it for', () => {
    // One marker per site, in render order. A code reused at two failures is
    // pinned twice, once per arm, so moving one arm onto the other's code fails
    // here even though both numbers stay in the table. 21 is now such a code:
    // "no node at all" and "node is not on PATH, so its directory is unknown"
    // are the same operator problem with the same repair.
    assertExitSites(bootstrap, [
      [31, 'could not write the provider overlay'],
      [21, 'Node.js was not found through this account'],
      [22, 'is required (found'],
      [23, 'npm is required; install a Node.js distribution'],
      [27, 'could not read the npm global prefix'],
      [21, 'node is not on PATH, so the directory that holds it is unknown'],
      [25, 'rm -f \\"$DSH_PREFIX/bin/pnpm\\"'],
      [24, 'could not be cleared'],
      [24, 'check that node is on PATH'],
      [26, 'could not migrate the legacy remote-agent profile entry'],
      [29, 'without progressing'],
      [25, 'is not usable; refusing to run dsh plugin add'],
      [28, 'is still running; refusing to start a second dsh web'],
    ])
  })

  it('puts the restart script\'s codes on its own failures', () => {
    // The prefix prelude is shared, so restart reuses 27 and 21; the rest are its
    // own. Before `EXIT` existed, ssh.ts's comment said the deliberate range ended
    // at 26 while this table already reached 30.
    assertExitSites(restart, [
      [27, 'could not read the npm global prefix'],
      [21, 'node is not on PATH, so the directory that holds it is unknown'],
      [30, 'is missing, so only a reinstall can start this host'],
      [31, 'could not write the provider overlay'],
      [28, 'is still running; refusing to start a second dsh web'],
    ])
  })

  it('keeps the EXIT constant and the table in step', () => {
    // One number, one name: the scripts interpolate `EXIT.*` and the table maps
    // that number to a cause. Drift here means a rendered script prints a code
    // the UI cannot explain — the bare `exited with 24` this module exists to
    // prevent.
    for (const [name, code] of Object.entries(EXIT)) {
      assert.notEqual(describeBootstrapExit(code), undefined, `EXIT.${name} names ${String(code)}, which the table omits`)
    }
    const named = new Set<number>(Object.values(EXIT))
    for (const entry of BOOTSTRAP_EXIT_CODES) {
      assert.ok(named.has(entry.code), `exit ${String(entry.code)} has a table entry but no EXIT name`)
    }
    assert.deepEqual(
      BOOTSTRAP_EXIT_CODES.map(entry => entry.code),
      [...BOOTSTRAP_EXIT_CODES.map(entry => entry.code)].sort((left, right) => left - right),
      'the table is ordered by code, so a mis-placed entry is visible in review',
    )
  })

  it('returns undefined for codes the script does not produce', () => {
    assert.equal(describeBootstrapExit(0), undefined)
    assert.equal(describeBootstrapExit(1), undefined)
    assert.equal(describeBootstrapExit(130), undefined)
  })
})

describe('InstallerError', () => {
  it('carries the exit code and cause in its message', () => {
    const error = installerErrorForExit(23)
    assert.ok(error instanceof InstallerError)
    assert.equal(error.installerCode, 'install/npm-missing')
    assert.equal(error.exitCode, 23)
    assert.match(error.message, /npm/u)
  })

  it('appends remote detail when one is available', () => {
    const error = installerErrorForExit(22, 'found v18.20.0')
    assert.match(error!.message, /found v18\.20\.0/u)
  })

  it('leaves unknown exit codes to the caller', () => {
    assert.equal(installerErrorForExit(7), undefined)
    assert.equal(installerErrorForExit(7, 'segfault'), undefined)
  })
})
