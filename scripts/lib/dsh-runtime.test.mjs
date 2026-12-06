/**
 * The application-runtime resolver the three scripts share.
 *
 * The cases worth pinning are the ones that differ per platform and per pack: an
 * explicit `DSH_BIN` wins, the asar entry hangs off the executable rather than off
 * anything a caller passes, and the modules roots list both packaged and unpacked
 * forms.
 *
 * @module scripts/lib/dsh-runtime.test
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'

import { appExecutable, appRoot, asarCliEntry, asarModulesRoots, dshInvocation, electronCliLaunch, launcherCli } from './dsh-runtime.mjs'

/** @type {string[]} */
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

/**
 * A temporary file that exists, standing in for an installed binary.
 *
 * @param {string} name File name inside the temporary directory.
 * @returns {string} Absolute path of the file.
 */
function fakeBinary(name) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-runtime-'))
  dirs.push(dir)
  const file = join(dir, name)
  writeFileSync(file, '')
  return file
}

describe('app root', () => {
  it('prefers DSH_APP_ROOT and falls back to the platform default', () => {
    assert.equal(appRoot({ DSH_APP_ROOT: '/opt/harness' }), '/opt/harness')
    // Linux has no packaged application to point at, so the resolver answers '' — the
    // documented "no app on this platform" value, which every caller already treats as
    // absent (`asarModulesRoots` returns [] for it). Asserting a non-empty default here
    // asserted a Windows path from a Windows machine and failed every Linux runner.
    const fallback = process.platform === 'win32'
      ? 'D:\\deepseek-harness'
      : process.platform === 'darwin' ? '/Applications/DeepSeek Harness.app' : ''
    assert.equal(appRoot({}), fallback)
  })

  it('derives the asar entry and the launcher from the executable', () => {
    const executable = join('E:\\apps', 'DeepSeek Harness.exe')
    assert.equal(
      asarCliEntry(executable),
      join('E:\\apps', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    )
    assert.match(launcherCli(executable), /resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh(\.cmd)?$/u)
  })

  it('lists both packaged and unpacked modules roots', () => {
    const roots = asarModulesRoots({ DSH_APP_ROOT: '/opt/harness' })
    assert.equal(roots.length, 2)
    assert.ok(roots[0]?.includes('app.asar'))
    assert.ok(roots[1]?.endsWith(join('resources', 'app', 'dsh', 'node_modules')))
    assert.deepEqual(asarModulesRoots({ DSH_APP_ROOT: '/x' }).length, 2)
  })

  it('treats a configured app executable as the answer, once it exists', () => {
    const binary = fakeBinary('DeepSeek Harness.exe')
    assert.equal(appExecutable({ DSH_APP_EXECUTABLE: binary }), binary)
    // A configured path that does not exist is never returned; on a machine with the
    // app installed the platform default may answer instead, which is fine.
    const missing = join(dirname(binary), 'missing.exe')
    assert.notEqual(appExecutable({ DSH_APP_EXECUTABLE: missing }), missing)
  })
})

describe('dsh invocation', () => {
  it('prefers an explicit DSH_BIN and adds no prefix arguments', () => {
    const binary = fakeBinary('dsh')
    assert.deepEqual(dshInvocation({ DSH_BIN: binary }), { command: binary, prefixArgs: [], env: {} })
  })

  it('falls back to a bare command rather than guessing a path', () => {
    const invocation = dshInvocation({ DSH_BIN: '', DSH_APP_ROOT: '/definitely/not/here' })
    assert.equal(invocation.prefixArgs.length, 0)
    assert.ok(invocation.command === 'dsh' || process.platform !== 'win32')
  })

  it('starts the application binary as Node, with internals exposed', () => {
    // What `resources/runtime/cli/bin/dsh.cmd` forwards to. Without the variable
    // the binary opens the desktop window instead of running the CLI, and the
    // caller sees a command that never exits rather than an error.
    const launch = electronCliLaunch('D:\\apps\\DeepSeek Harness.exe', 'D:\\apps\\resources\\app.asar\\cli.js')
    assert.deepEqual(launch, {
      command: 'D:\\apps\\DeepSeek Harness.exe',
      prefixArgs: ['--expose-internals', 'D:\\apps\\resources\\app.asar\\cli.js'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
  })
})
