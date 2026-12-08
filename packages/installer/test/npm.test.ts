import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { dirname, join } from 'node:path'

import { npmInvocation } from '../src/npm.ts'

/**
 * Repository root, resolved from this file rather than from .
 *
 * The sibling  helper is a  module, not a package export, and the
 * installer package must not on it depend at runtime — this import is the test's.
 */
const repoRoot = join(import.meta.dirname, '..', '..', '..')

describe('npm invocation', () => {
  it('runs the npm entry point through this Node binary when present', () => {
    const execPath = join('/opt/node', 'bin', 'node')
    const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const invocation = npmInvocation(execPath, path => path === cli)
    assert.equal(invocation.command, execPath)
    assert.deepEqual(invocation.prefixArgs, [cli])
  })

  it('falls back to the npm on PATH when no entry point is installed', () => {
    const invocation = npmInvocation('/opt/node/bin/node', () => false)
    assert.equal(invocation.command, 'npm')
    assert.deepEqual(invocation.prefixArgs, [])
  })

  it('never resolves to a Windows command shim', () => {
    // A `.cmd` shim cannot be spawned without a shell, and `shell: true` would
    // pass arguments through cmd.exe unescaped. The fallback name is bare.
    const invocation = npmInvocation('C:\\Program Files\\nodejs\\node.exe', () => false)
    assert.equal(invocation.command, 'npm')
    assert.ok(!invocation.command.endsWith('.cmd'))
    assert.ok(!invocation.command.endsWith('.ps1'))
  })

  it('resolves the entry point beside a Windows node.exe', () => {
    const execPath = 'D:\\nodejs\\node.exe'
    const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const invocation = npmInvocation(execPath, path => path === cli)
    assert.equal(invocation.command, 'D:\\nodejs\\node.exe')
    assert.deepEqual(invocation.prefixArgs, [cli])
  })

  it('stays in step with the .mjs copy of the same rule', () => {
    // `scripts/lib/package-manager.mjs` carries a second `npmInvocation`. The
    // duplication cannot be removed: that file is not a TypeScript module, and
    // `scripts/` cannot import a package's source. What was missing is any
    // assertion that the two agree — so a Windows-specific branch added to one,
    // of the kind this repository has had to add more than once, would leave the
    // other silently different.
    //
    // The claim compared is the layout both files spell, as the ordered quoted
    // segments of the line that builds the entry point. Both answer
    // `{ command: execPath, prefixArgs: [<that path>] }` or fall back to the bare
    // name, so a segment added to one implementation shows up here.
    const layoutOf = (source: string): string[] => {
      const line = source.split('\n').find(entry => entry.includes('node_modules') && entry.includes('join('))
      if (line === undefined) return []
      return [...line.matchAll(/'([^']*)'/gu)].map(match => match[1] ?? '')
    }
    const ts = layoutOf(readFileSync(join(repoRoot, 'packages', 'installer', 'src', 'npm.ts'), 'utf8'))
    const mjs = layoutOf(readFileSync(join(repoRoot, 'scripts', 'lib', 'package-manager.mjs'), 'utf8'))
    assert.deepEqual(ts, ['node_modules', 'npm', 'bin', 'npm-cli.js'], 'the layout the two share')
    assert.deepEqual(mjs, ts, 'the npm entry-point layout must be identical in both files')
  })
})
