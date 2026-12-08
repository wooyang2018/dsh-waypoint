/**
 * How install-local.mjs reaches both kinds of profile, and what it installs.
 *
 * The reserved `desktop` profile used to be a documented two-step: the script
 * packed, printed a tarball path, and told the reader to finish the install by
 * hand. That split existed because `dsh plugin --profile desktop` is refused at
 * argument-parse time by `rejectElectronProfile`, and the boolean that lifts the
 * refusal (`manageDesktopProfile`) is not reachable from a command line.
 *
 * It *is* reachable from code: `runCli(options)` is exported, and it destructures
 * that flag. The script now imports it and passes the flag, so the desktop
 * install runs through the same `runProfilePnpm` the Host drives — including the
 * `reconcile` step that registers the bundle and the file lock that serializes
 * the write. These cases pin that shape so a later edit cannot quietly return to
 * the two-step flow or reimplement the install.
 *
 * They also pin where the installed tarball lives. The profile records that path
 * in `package.json` and `pnpm-lock.yaml`, and pnpm resolves the record before
 * every later install, so a tarball left in the checkout works exactly until the
 * checkout (or the worktree it came from) is removed — after which no plugin can
 * be installed into that profile at all. That is why the packer is given `--out`,
 * why the build is staged at a durable per-profile path, and why `--repair`
 * exists for profiles an earlier run already broke.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { repoRoot } from '../lib/paths.mjs'

const SCRIPT = join(repoRoot, 'scripts', 'dev', 'install-local.mjs')
const SOURCE = readFileSync(SCRIPT, 'utf8')

/**
 * The desktop install helper body, balanced on its own braces.
 *
 * Sliced to the next declaration instead, this would reach into
 * `reexecUnderAppNode` — which legitimately spawns a process — and the "must not
 * shell out" case would fail for the wrong reason.
 */
function installDesktopBody() {
  const start = SOURCE.indexOf('async function installDesktop')
  assert.ok(start > 0, 'the script must have a desktop install path')
  const open = SOURCE.indexOf('{', start)
  let depth = 0
  for (let index = open; index < SOURCE.length; index += 1) {
    if (SOURCE[index] === '{') depth += 1
    else if (SOURCE[index] === '}') {
      depth -= 1
      if (depth === 0) return SOURCE.slice(start, index + 1)
    }
  }
  throw new Error('installDesktop body is not balanced')
}

/**
 * A named function's body, balanced on its own braces.
 *
 * The brace count starts after the parameter list: several helpers destructure
 * their options, and `{ dshHome, profile }` would otherwise close the scan on the
 * signature instead of the body.
 *
 * @param {string} name Declared function name.
 * @returns {string} Source text of the declaration and its body.
 */
function functionBody(name) {
  const start = SOURCE.indexOf(`function ${name}(`)
  assert.ok(start > 0, `the script must define ${name}`)
  let index = SOURCE.indexOf('(', start)
  let parens = 0
  for (; index < SOURCE.length; index += 1) {
    if (SOURCE[index] === '(') parens += 1
    else if (SOURCE[index] === ')') {
      parens -= 1
      if (parens === 0) break
    }
  }
  const open = SOURCE.indexOf('{', index)
  let depth = 0
  for (let cursor = open; cursor < SOURCE.length; cursor += 1) {
    if (SOURCE[cursor] === '{') depth += 1
    else if (SOURCE[cursor] === '}') {
      depth -= 1
      if (depth === 0) return SOURCE.slice(start, cursor + 1)
    }
  }
  throw new Error(`${name} body is not balanced`)
}

/** `main`, from its declaration to end of file. */
function mainBody() {
  const start = SOURCE.indexOf('async function main()')
  assert.ok(start > 0, 'the script must have a main')
  return SOURCE.slice(start)
}

describe('install-local.mjs', () => {
  it('exists as a Node script rather than a shell script', () => {
    // A shell cannot do this portably on Windows: `node` need not be on its PATH,
    // a Windows Node can lose stdout through a WSL command substitution, and the
    // resulting `/mnt/c/...` path is unreadable to the Host.
    assert.match(SOURCE, /^import .*node:/mu)
    assert.equal(/^#!\/usr\/bin\/env bash/mu.test(SOURCE), false, 'it must not be a bash script')
  })

  it('packs before deciding where to install', () => {
    const build = SOURCE.indexOf('buildAndStage({')
    const branch = SOURCE.indexOf('if (profile === DESKTOP_PROFILE)')
    assert.ok(build > 0, 'the script must build and pack')
    assert.ok(branch > build, 'packing must happen before the desktop branch')
  })

  it('packs into a scratch directory instead of the checkout', () => {
    // The packer can write anywhere; a path inside this checkout would be
    // recorded by the profile and reclaimed by whoever removes the checkout.
    assert.match(SOURCE, /mkdtempSync\(join\(tmpdir\(\), 'dsh-waypoint-install-'\)\)/u)
    assert.match(SOURCE, /release-plugin\.mjs', '--out', scratch/u)
    assert.equal(/packages', 'local-plugin/u.test(SOURCE), false, 'no install path may reach the checkout package directory')
  })

  it('stages the build durably before any profile is installed into', () => {
    assert.match(SOURCE, /stageDevTarball\(\{ source: packed, dshHome, profile \}\)/u)
    const staged = SOURCE.indexOf('stageDevTarball({ source: packed')
    const installed = SOURCE.indexOf('await installDesktop(tarball, profile)')
    assert.ok(staged > 0, 'the build must be staged, not installed where it was packed')
    assert.ok(installed > staged, 'the install must use the staged path')
    // The staged path is what both install paths receive; a re-exec resumes from
    // the handover instead of rebuilding.
    assert.match(mainBody(), /const tarball = handedOverTarball\(\) \?\? buildAndStage\(\{ dshHome, profile \}\)/u)
  })

  it('refuses a handed-over tarball that is gone rather than rebuilding', () => {
    // The re-exec runs under `ELECTRON_RUN_AS_NODE`, where starting pnpm goes
    // through a Windows shim that resolves to nothing. Returning `undefined` for
    // a missing file sent `main` into `buildAndStage` — the one path that cannot
    // work there — so the operator saw pnpm's `ENOENT` about a missing shell,
    // which points nowhere near the tarball a cleanup or a concurrent run had
    // removed. The handover variable is only ever set by the parent, so a missing
    // file is never a normal-run condition.
    const fn = SOURCE.slice(SOURCE.indexOf('function handedOverTarball()'), SOURCE.indexOf('async function main()'))
    assert.match(fn, /if \(!existsSync\(handedOver\)\) \{/u, 'a missing handover must be an error')
    assert.match(fn, /the handed-over tarball is gone/u, 'and must say which file')
    assert.doesNotMatch(fn, /existsSync\(handedOver\) \? handedOver : undefined/u, 'the silent fallback is the defect')
    // It is still allowed to answer `undefined` for a normal run, or every run
    // without the variable would throw.
    assert.match(fn, /if \(handedOver === undefined \|\| handedOver === ''\) return undefined/u)
  })

  it('checks the profile before building, so a blocked profile fails fast', () => {
    const main = mainBody()
    const prepared = main.indexOf('prepareProfile({')
    const built = main.indexOf('?? buildAndStage({ dshHome, profile })')
    const installed = main.indexOf('await installDesktop(')
    assert.ok(prepared > 0, 'main must check the profile')
    assert.ok(built > prepared, 'the profile check must come before the build')
    assert.ok(installed > built, 'the install must come last')
  })

  it('clears a record that can never resolve, but only when asked', () => {
    // pnpm resolves the recorded spec before every install, so this state blocks
    // the very install that would replace it. Clearing it silently would be a
    // surprise, hence the flag.
    assert.match(SOURCE, /argument === '--repair'/u)
    assert.match(functionBody('prepareProfile'), /danglingSpec\(\{ dshHome, profile \}\)/u)
    assert.match(functionBody('prepareProfile'), /dropRecordedSpec\(\{ dshHome, profile \}\)/u)
    assert.match(SOURCE, /re-run with --repair/u)
    // The script must not drop a record as a side effect of an ordinary install.
    const guarded = functionBody('prepareProfile')
    const refusal = guarded.indexOf('if (!repair)')
    const drop = guarded.indexOf('dropRecordedSpec')
    assert.ok(refusal > 0 && drop > refusal, 'dropping the record must follow the repair check')
  })

  it('flags a record that still lives in a checkout', () => {
    // Not fatal: this install replaces it. Fatal only if it survives the install.
    assert.match(functionBody('prepareProfile'), /insideCheckout\(recorded\.resolved\)/u)
  })

  it('reads the record back after installing', () => {
    const verifications = [...SOURCE.matchAll(/verifyInstall\(\{ dshHome, profile, staged: tarball \}\)/gu)]
    assert.equal(verifications.length, 2, 'both install paths must verify what the profile recorded')
    const body = functionBody('verifyInstall')
    assert.match(body, /insideCheckout\(recorded\.resolved\)/u)
    assert.match(body, /samePath\(recorded\.resolved, staged\)/u)
    assert.match(body, /throw new Error\(`the profile records/u)
  })

  it('installs the desktop profile instead of printing instructions', () => {
    const main = mainBody()
    const guard = main.slice(main.indexOf('if (profile === DESKTOP_PROFILE)'))
    const branch = guard.slice(0, guard.indexOf('const launch = dshInvocation()'))
    assert.match(branch, /await installDesktop\(/u, 'the desktop branch must perform the install')
    // The two-step guidance is gone: a script that packs and stops is the flow
    // this change replaced.
    assert.equal(/plugin_manager/u.test(branch), false, 'the branch must not defer to a manual step')
    assert.equal(/it was NOT installed/u.test(SOURCE), false)
  })

  it('passes the in-process permission instead of reimplementing the install', () => {
    const body = installDesktopBody()
    // The flag is the whole mechanism; without it `runCli` refuses the profile.
    assert.match(body, /manageDesktopProfile: true/u)
    // Importing the real CLI is what keeps the file lock, the compatibility
    // preflight and the bundle reconcile in play. A hand-rolled `pnpm add` here
    // would skip all three.
    assert.match(body, /runCli\(/u)
    assert.equal(/execFileSync|pnpm\(/u.test(body), false, 'the desktop path must not shell out to pnpm itself')
  })

  it('re-executes under the application runtime, which is the only asar reader', () => {
    // Plain Node cannot open a path inside `app.asar` — `existsSync` is false for
    // a file Electron reads happily — so the process that imports the CLI has to
    // be the application's own binary.
    assert.match(SOURCE, /process\.versions\.electron === undefined/u)
    assert.match(SOURCE, /ELECTRON_RUN_AS_NODE: '1'/u)
    // The variable alone is not the test: it can be inherited by a plain Node
    // process from a surrounding shell, which would then still fail to import.
    assert.equal(
      /if \(process\.env\.ELECTRON_RUN_AS_NODE !== '1'\)/u.test(SOURCE),
      false,
      'the runtime, not the environment flag, decides whether to re-exec',
    )
  })

  it('hands the staged tarball to the re-exec instead of rebuilding there', () => {
    // The child runs as Electron with `ELECTRON_RUN_AS_NODE`, where spawning pnpm
    // through its Windows shim fails; the build already happened and is already
    // staged, so the child installs the path it was handed.
    assert.match(SOURCE, /DSH_INSTALL_TARBALL/u)
    assert.match(SOURCE, /handedOver/u)
  })

  it('imports the CLI through a file URL, which is the form the asar loader accepts', () => {
    // A bare Windows path is refused with ERR_UNSUPPORTED_ESM_URL_SCHEME.
    assert.match(SOURCE, /file:\/\/\//u)
    assert.match(SOURCE, /replace\(\/\\\\\/gu, '\/'\)/u)
  })

  it('explains the refusal as a parse-time CLI check, not a missing launcher', () => {
    assert.equal(
      /can only be installed through the DeepSeek Harness app launcher/u.test(SOURCE),
      false,
      'the misleading launcher explanation must be gone',
    )
    assert.match(SOURCE, /rejectElectronProfile/u)
    assert.match(SOURCE, /manageDesktopProfile/u)
  })

  it('keeps the tarball path as the only thing on stdout', () => {
    // `TARBALL=$(node scripts/dev/install-local.mjs)` must get the path alone.
    //
    // Scanning `process.stdout.write` calls was not enough to show that: a child
    // process with `stdio: 'inherit'` writes to this stdout without any call to
    // scan, and `dsh plugin add` had exactly that. The contract is therefore
    // asserted in two parts — every explicit write names the tarball, and no
    // spawn in `main` lets a child inherit this stdout.
    const main = mainBody()
    const writes = [...main.matchAll(/process\.stdout\.write\(([^\n]*)/gu)].map(match => match[1] ?? '')
    assert.ok(writes.length > 0, 'the script must report its result')
    for (const write of writes) {
      assert.match(write, /\$\{tarball\}/u, `stdout must carry the tarball path alone, saw: ${write}`)
    }
    // Every `stdio` in `main` — the shape that decides where a child's output
    // goes — must route the child's *stdout* somewhere other than this script's.
    // `install-local.mjs:122` shows the intended form,
    // `['inherit', process.stderr, process.stderr]`: stdin is shared so a prompt
    // still works, stdout and stderr both go to stderr. The `dsh plugin add`
    // call said `'inherit'`, which meant all three, and that is the contradiction
    // this checks for.
    //
    // Comments are stripped first: the code explains the shape it avoids, and
    // quoting it there is the point.
    const code = main
      .split('\n')
      .filter(line => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'))
      .join('\n')
    const stdios = [...code.matchAll(/stdio:\s*(\[[^\]]*\]|'[^']*')/gu)].map(match => match[1] ?? '')
    assert.ok(stdios.length > 0, 'main must spawn something, so the check has a subject')
    for (const stdio of stdios) {
      // `'inherit'` alone means all three streams. An array names them in order,
      // so the second slot is stdout.
      const stdoutSlot = stdio.startsWith('[')
        ? (stdio.slice(1, -1).split(',')[1] ?? '').trim()
        : stdio
      assert.equal(
        /'inherit'/u.test(stdoutSlot),
        false,
        `a child must not inherit this script's stdout, saw stdio: ${stdio}`,
      )
    }
  })

  it('keeps build output off stdout', () => {
    // pnpm prints its build log; letting it inherit stdout puts those lines ahead
    // of the captured path.
    const fn = SOURCE.slice(SOURCE.indexOf('function pnpm('), SOURCE.indexOf('function findPackedTarball'))
    assert.match(fn, /stdio: \[[^\]]*process\.stderr, process\.stderr\]/u)
    assert.equal(/stdio: 'inherit'/u.test(fn), false)
  })

  it('warns that a running Host causes the EPERM failure', () => {
    // pnpm replaces packages by renaming directories, and a running Host holds
    // those files open. The failure is unrelated to this plugin, so the message
    // has to say what to do rather than just surface pnpm's error.
    assert.match(SOURCE, /EPERM/u)
    assert.match(SOURCE, /Quit the application/u)
  })

  it('installs through the CLI for every other profile', () => {
    assert.match(mainBody(), /'plugin', '--profile', profile, 'add', tarball\]/u)
  })

  it('starts the CLI the application ships without a shell', () => {
    // A machine that installed the application but never put `dsh` on `PATH`
    // still has the CLI inside the installation. On Windows that is a `.cmd`
    // shim, and `child_process` cannot start one — so the install asks
    // `dshInvocation()` for the application binary, its prefix arguments and its
    // environment, and spawns that directly.
    const main = mainBody()
    assert.match(main, /const launch = dshInvocation\(\)/u)
    assert.match(main, /\[\.\.\.launch\.prefixArgs, 'plugin', '--profile', profile, 'add', tarball\]/u)
    assert.match(main, /\.\.\.launch\.env/u, 'the resolved environment must be passed to the child')
    // A shell re-splits the argv: a tarball path containing a space arrived as
    // two arguments, and `&`/`%` in it were interpreted rather than installed.
    assert.equal(/shell:\s*(true|process\.platform)/u.test(SOURCE), false)
    assert.equal(/resolveDshCli/u.test(SOURCE), false, 'one resolution, not a second one')
    const runtime = readFileSync(join(repoRoot, 'scripts', 'lib', 'dsh-runtime.mjs'), 'utf8')
    assert.match(runtime, /'resources',\s*'runtime',\s*'cli',\s*'bin'/u)
    assert.match(runtime, /'dsh\.cmd'/u)
  })
})
