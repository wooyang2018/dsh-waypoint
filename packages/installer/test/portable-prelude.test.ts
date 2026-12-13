import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'

import { nodePathPrelude } from '../src/bootstrap.ts'
import { base64FlagSnippet, realPathSnippet, versionSortSnippet } from '../src/portable.ts'

/**
 * Run a shell fragment under a stand-in for macOS's userland.
 *
 * The three GNU-only flags this package used to rely on fail *silently* on a
 * BSD userland, because every one of them sat inside a pipeline ending in
 * `|| true` or `2>/dev/null`. A test that only asserted "the prelude completed"
 * would pass on both implementations, so these stand-ins are asserted to make
 * the fragment answer correctly — the answer is what changed, not the exit code.
 *
 * Shims are shell functions rather than files: they shadow the real command by
 * name in the same shell, which needs no `chmod`, no shebang and no `/bin/sh`,
 * and they behave identically on the MSYS bash a maintainer runs on Windows.
 *
 * The script goes in over **stdin**, not as `bash -c <one argument>`. On MSYS a
 * `-c` argument is one more round of expansion than a file receives, so the
 * `awk` program's own `$i` and `$0` were expanded to nothing before awk ever saw
 * them — every version-sort and base64 case then failed with an awk syntax error
 * that looked like a bug in `src/portable.ts`. Feeding the same text on stdin is
 * what a real invocation does (the prelude is concatenated into a script), and it
 * behaves the same on every bash this repository is developed on.
 *
 * @param shims - function definitions that replace GNU-only tools.
 * @param body - the fragment to run after them.
 * @returns stdout and the exit status.
 */
function runUnix(shims: string, body: string): { stdout: string, stderr: string, status: number | null } {
  const script = `set -euo pipefail\n${shims}\n${body}\n`
  const result = spawnSync('bash', ['-s'], {
    input: script,
    encoding: 'utf8',
    env: { HOME: '/nonexistent', PATH: process.env['PATH'] ?? '' },
  })
  if (result.error !== undefined) throw result.error
  return { stdout: result.stdout, stderr: result.stderr, status: result.status }
}

/** A `sort` that rejects `-V`, the way BSD/macOS `sort` does. */
const BSD_SORT = `sort() {
  for argument in "$@"; do
    case "$argument" in
      -*V*|--version-sort) echo "sort: illegal option -- V" >&2; return 1 ;;
    esac
  done
  command sort "$@"
}`

/** A `readlink` that rejects `-f`, the way macOS before 12.3 does. */
const BSD_READLINK = `readlink() {
  for argument in "$@"; do
    case "$argument" in
      -f|--canonicalize) echo "readlink: illegal option -- f" >&2; return 1 ;;
    esac
  done
  command readlink "$@"
}`

/** A `base64` that only accepts the BSD spellings. */
const BSD_BASE64 = `base64() {
  case "\${1:-}" in
    -d|--decode) echo "base64: illegal option -- d" >&2; return 1 ;;
    -D|--decode-bsd) shift; command base64 -d "$@" ;;
    *) command base64 "$@" ;;
  esac
}`

describe('portable shell helpers', () => {
  it('picks the newest version where BSD sort has no -V', () => {
    // The pipeline this replaces was `… | sort -V | tail -1`, so a rejected flag
    // emptied it and `|| true` turned that into "no nvm Node.js". The prelude
    // then reported "Node.js was not found through this account's shell" for a
    // host that has one: the right symptom with the wrong cause, and the advice
    // it printed (install Node.js) would not have helped.
    //
    // The input is the literal text `ls -d` would print, not a real directory
    // tree: the fixture then exercises the comparison rather than this machine's
    // glob semantics, and it runs unchanged on a Windows checkout.
    const versions = ['/home/u/.nvm/versions/node/v9.11.2/bin', '/home/u/.nvm/versions/node/v18.20.0/bin', '/home/u/.nvm/versions/node/v22.19.0/bin']
    const body = [
      versionSortSnippet(''),
      `printf '%s\\n' ${versions.join(' ')} | dsh_version_sort | tail -1`,
    ].join('\n')
    const { stdout, stderr, status } = runUnix(BSD_SORT, body)
    assert.equal(status, 0, stderr)
    assert.equal(
      stdout.trim(),
      '/home/u/.nvm/versions/node/v22.19.0/bin',
      'the newest nvm Node.js must win under a sort that has no -V',
    )
    // 9 < 19 numerically but "9" > "19" as text, so a plain text sort answers
    // 22.9 here — which is the exact comparison the prelude's second call site
    // makes when deciding whether to prefer an nvm Node.js over a system one.
    const pairs = runUnix(BSD_SORT, `${versionSortSnippet('')}\nprintf '%s\\n' 22.9 22.19 22.2 | dsh_version_sort | tail -1`)
    assert.equal(pairs.stdout.trim(), '22.19', 'plain text sort would answer 22.9 here')
  })

  it('resolves a symlink where BSD readlink has no -f', (context) => {
    // The old fallback echoed the unresolved path, so every corepack shim looked
    // like it lived inside the npm prefix — the one distinction the pnpm
    // resolution exists to make.
    const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-realpath-'))
    try {
      const prefix = join(root, 'prefix', 'bin')
      const store = join(root, 'node', 'lib', 'node_modules', 'pnpm', 'bin')
      mkdirSync(prefix, { recursive: true })
      mkdirSync(store, { recursive: true })
      const target = join(store, 'pnpm.cjs')
      writeFileSync(target, '')
      const link = join(prefix, 'pnpm')
      try {
        symlinkSync(target, link)
      } catch (error) {
        // A Windows checkout without Developer Mode cannot create one, and the
        // helper under test is POSIX-only anyway. Say so rather than passing on
        // an assertion that never ran.
        context.skip(`this host cannot create a symlink: ${String(error)}`)
        return
      }
      // The plain-path case first: it runs on every host, so the helper is not
      // left entirely unexercised on a checkout that cannot make a link.
      const plain = runUnix(BSD_READLINK, `${realPathSnippet('')}\ndsh_real_path ${JSON.stringify(target)}`)
      assert.equal(plain.stdout.trim(), target, 'a path that is not a link is returned unchanged')
      const body = `${realPathSnippet('')}\ndsh_real_path ${JSON.stringify(link)}`
      const { stdout, stderr, status } = runUnix(BSD_READLINK, body)
      assert.equal(status, 0, stderr)
      assert.equal(stdout.trim(), target, 'the link must be followed, not echoed back')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('decodes base64 with whichever flag this base64 accepts', () => {
    // `base64 -d` is GNU; BSD spells it `-D`. On a Mac the overlay was never
    // written and the start path then ran without the providers it was told to
    // publish — with a `2>/dev/null` in the pipeline hiding the reason.
    const body = [
      base64FlagSnippet(''),
      'echo "flag=$DSH_BASE64_FLAG"',
      `printf '%s' ${JSON.stringify(Buffer.from('{"providers":{"x":1}}', 'utf8').toString('base64'))} | base64 "$DSH_BASE64_FLAG"`,
    ].join('\n')
    const { stdout, stderr, status } = runUnix(BSD_BASE64, body)
    assert.equal(status, 0, stderr)
    assert.match(stdout, /flag=-D/u, 'the BSD spelling must be chosen on a BSD base64')
    assert.match(stdout, /\{"providers":\{"x":1\}\}/u, 'and must actually decode')
  })

  it('still chooses -d where -d is what works', () => {
    // The probe must prefer the GNU spelling rather than always falling back,
    // or this test would pass on a userland where nothing was checked.
    const body = [
      base64FlagSnippet(''),
      'echo "flag=$DSH_BASE64_FLAG"',
      `printf '%s' ${JSON.stringify(Buffer.from('bare', 'utf8').toString('base64'))} | base64 "$DSH_BASE64_FLAG"`,
    ].join('\n')
    const { stdout, stderr, status } = runUnix('', body)
    assert.equal(status, 0, stderr)
    assert.match(stdout, /flag=-d/u)
    assert.match(stdout, /bare/u)
  })

  it('ships no GNU-only flag in the node path prelude', () => {
    // The rendered text is what runs on the host, so the guards above are only
    // meaningful if the prelude actually calls the portable helpers.
    const prelude = nodePathPrelude()
    // Comments are stripped first: the helpers explain which flag they replaced,
    // and naming it there is the point.
    const code = prelude
      .split('\n')
      .filter(line => !line.trimStart().startsWith('#'))
      .join('\n')
    assert.doesNotMatch(code, /sort\s+-V/u, '`sort -V` is a GNU extension')
    assert.doesNotMatch(code, /readlink\s+-f/u, '`readlink -f` reaches macOS only in 12.3')
    assert.match(prelude, /dsh_version_sort/u)
    assert.match(prelude, /dsh_real_path/u)
  })
})
