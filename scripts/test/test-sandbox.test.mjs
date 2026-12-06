/**
 * The sandbox must start a host without touching the real installation.
 *
 * This replaces a shell script that could not run on Windows at all: `mktemp -d`,
 * backgrounding with `&`, polling with `grep -o`, and a heredoc each failed
 * there. The cases below pin the properties that make the replacement safe
 * rather than merely portable — that the isolation guard rejects the primary
 * home, and that nothing is spawned through a shell that would re-split a path.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { repoRoot } from '../lib/paths.mjs'

const SCRIPT = join(repoRoot, 'scripts', 'test', 'test-sandbox.mjs')
const SOURCE = readFileSync(SCRIPT, 'utf8')

describe('test-sandbox.mjs', () => {
  it('exists as a Node script rather than a shell script', () => {
    assert.match(SOURCE, /^import .*node:/mu)
    assert.equal(/^#!\/usr\/bin\/env bash/mu.test(SOURCE), false)
  })

  it('refuses the primary DSH_HOME before building anything', () => {
    // The whole point is isolation: a run that adopted the real home would
    // install a dev build over the user's working profile.
    const guard = SOURCE.indexOf('assertIsolated(testHome)')
    const build = SOURCE.indexOf("progress('building")
    assert.ok(guard > 0, 'the isolation guard must run')
    assert.ok(build > guard, 'it must run before the build and install steps')
    assert.match(SOURCE, /refusing to use the primary DSH_HOME/u)
  })

  it('compares resolved paths, not the caller’s spelling', () => {
    // `~/.dsh/../.dsh` and a case difference both defeat a string comparison.
    assert.match(SOURCE, /resolve\(join\(homedir\(\), '\.dsh'\)\)/u)
    assert.match(SOURCE, /toLowerCase\(\)/u)
  })

  it('hands the isolated home to every DSH CLI invocation, not only the host', () => {
    // The guard above proves *this script* means to be isolated. It cannot make
    // the CLI agree: `plugin add` resolves `~/.dsh` on its own, so a run that
    // passed `DSH_HOME` only to the `web` child installed a development build
    // into the operator's real profile. Every `run(dsh, …)` call must therefore
    // carry the home explicitly.
    const calls = [...SOURCE.matchAll(/run\(dsh,\s*\[[^\]]*\]([^\n]*)/gu)]
    assert.ok(calls.length > 0, 'the script must invoke the DSH CLI')
    for (const call of calls) {
      assert.match(
        call[1] ?? '',
        /DSH_HOME:\s*testHome/u,
        `a DSH CLI invocation omits DSH_HOME: ${call[0].trim()}`,
      )
    }
  })

  it('installs from a staged copy under the test home, not from the checkout', () => {
    // The profile records the path it installs from, and pnpm resolves that
    // record on every later install. A run whose home is kept for review must
    // not depend on a checkout that can be removed, and the test home is where
    // this profile lives.
    assert.match(SOURCE, /mkdtempSync\(join\(tmpdir\(\), 'dsh-waypoint-pack-'\)\)/u)
    assert.match(SOURCE, /'--out', scratch/u)
    assert.match(SOURCE, /stageDevTarball\(\{ source: printed, dshHome: testHome, profile \}\)/u)
    assert.match(SOURCE, /add', tarball\]/u)
    assert.equal(/packages', 'local-plugin/u.test(SOURCE), false, 'nothing may install from the checkout')
  })

  it('never spawns through a shell', () => {
    // `shell: true` splits a path containing spaces: a Windows launcher at
    // `D:\...\DeepSeek Harness.exe` arrived as `'D:\deepseek-harness\DeepSeek'`.
    assert.equal(/shell:\s*(true|process\.platform)/u.test(SOURCE), false)
    assert.match(SOURCE, /No shell/u)
  })

  it('resolves the Windows launcher through app.asar without a file probe', () => {
    // The CLI entry lives inside the archive, so `existsSync` reports false for a
    // path Electron resolves fine. Gating on it fell back to a bare `dsh` that does
    // not exist on PATH. The resolution moved to `scripts/lib/dsh-runtime.mjs`, so
    // this pins the call here and the entry there.
    assert.match(SOURCE, /dshInvocation\(\)/u)
    const runtime = readFileSync(join(repoRoot, 'scripts', 'lib', 'dsh-runtime.mjs'), 'utf8')
    assert.match(runtime, /app\.asar/u)
    assert.match(runtime, /electronCliLaunch\(executable, asarCliEntry\(executable\)\)/u)
    // The application binary behaves as Node only while this is set, and the
    // sandbox has to pass the resolved environment to every spawn it makes.
    assert.match(runtime, /ELECTRON_RUN_AS_NODE: '1'/u)
    assert.match(SOURCE, /\.\.\.dsh\.env/u)
    assert.match(SOURCE, /\.\.\.invocation\.env/u)
    assert.equal(/existsSync\(entry\) &&/u.test(runtime), false)
  })

  it('stops the host when this process ends', () => {
    // An abandoned host keeps the profile's ports and state files — the
    // "two dsh web processes writing one agent.json" condition.
    assert.match(SOURCE, /process\.on\('exit', stopChild\)/u)
    assert.match(SOURCE, /process\.on\('SIGINT'/u)
    assert.match(SOURCE, /taskkill/u, 'Windows needs /T to reach the shim’s grandchild')
  })

  it('writes the visibility manifest instead of deleting test workspaces', () => {
    assert.match(SOURCE, /test-visibility\.json/u)
    assert.match(SOURCE, /hiddenPaths/u)
  })

  it('reports the tokenized URL it waited for', () => {
    assert.match(SOURCE, /token=\[A-Za-z0-9_-\]/u)
    assert.match(SOURCE, /test-sandbox: URL=/u)
  })
})
