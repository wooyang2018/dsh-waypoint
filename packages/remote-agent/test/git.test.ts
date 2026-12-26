import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { childEnv, runGit } from '../src/git.ts'

/** The repository root, so `git` has a real checkout to inspect. */
const CWD = process.cwd()

/** What the Host's Forge panel puts before every subcommand. */
const FORGE_PREFIX = ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

describe('remote git bridge', () => {
  it('runs an allowed read-only subcommand', async () => {
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['rev-parse', '--show-toplevel'],
    })
    assert.equal(result.exitCode, 0)
    assert.ok(result.stdout.trim().length > 0)
    assert.equal(result.truncated, false)
  })

  it('refuses a subcommand outside the allowlist', async () => {
    await assert.rejects(
      () => runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['gc', '--aggressive'] }),
      (error: any) => error.code === 'git/rejected' && /gc/.test(error.message),
    )
  })

  it('refuses the subcommands no panel issues', async () => {
    // The allowlist spans read-only plumbing, the writes worktree creation and
    // change tracking need, and the writes a panel's commit/merge controls need.
    // Commands that publish or rewrite shared history stay out: nothing installed
    // sends them, so refusing keeps a mistake loud.
    for (const args of [['push'], ['rebase', 'main'], ['filter-branch', '--all'], ['fetch']]) {
      await assert.rejects(
        () => runGit({ gitCommand: 'git' }, { cwd: CWD, args }),
        (error: any) => error.code === 'git/rejected',
        `expected ${args[0]} to be refused`,
      )
    }
  })

  it('accepts the writes worktree creation and change tracking need', async () => {
    // Permitted on purpose: this route is not a security boundary, and refusing
    // them made the worktree panel throw instead of degrading. Only the argv is
    // validated here — the commands run against a checkout, so `--dry-run` and
    // read-shaped forms are used to avoid mutating the repository under test.
    for (const args of [
      ['worktree', 'list'],
      ['check-ref-format', 'refs/heads/x'],
      ['reset', '--dry-run', 'HEAD'],
      ['add', '--dry-run', '--', '.'],
    ]) {
      try {
        await runGit({ gitCommand: 'git' }, { cwd: CWD, args })
      } catch (error: any) {
        assert.fail(`${args[0]} was refused: ${error.message}`)
      }
    }
  })

  it('accepts the commit/merge/branch writes a status panel offers', async () => {
    // The Awesome HUD panel is a second caller of `ctx.subprocess`, and its git
    // card offers commit, merge, branch switching, restore and clean. Every one
    // of them was refused with `git subcommand "…" is not permitted over the
    // remote agent`, which the panel surfaces as a failed action rather than a
    // missing feature. Each argv below carries an option Git itself rejects, so
    // validation is all that runs: a refusal throws `git/rejected`, while Git's
    // own usage error is an ordinary exit code.
    for (const subcommand of ['commit', 'merge', 'checkout', 'restore', 'clean', 'init']) {
      try {
        await runGit({ gitCommand: 'git' }, { cwd: CWD, args: [subcommand, '--definitely-not-an-option'] })
      } catch (error: any) {
        assert.fail(`${subcommand} was refused: ${error.message}`)
      }
    }
  })

  it('refuses an external diff driver escape hatch', async () => {
    for (const argument of ['--ext-diff', '--textconv', '--output=/tmp/x']) {
      await assert.rejects(
        () => runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['diff', argument] }),
        (error: any) => error.code === 'git/rejected',
        `expected ${argument} to be refused`,
      )
    }
  })

  it('accepts the --no-index diff a status panel uses for untracked files', async () => {
    // Two callers outside the Host's own services reach this route for the same
    // reason the Forge panel does: `ctx.subprocess` is what their Git reads go
    // through, and a mirrored workspace routes that here. The Awesome HUD panel
    // counts an untracked file's lines with
    // `git diff --no-index --numstat /dev/null <path>` and offers `--no-index`
    // to its own `check-ignore` self-check. Refusing the argument rejected the
    // panel's whole snapshot — not just the line counts — for any mirrored
    // workspace holding one untracked file.
    for (const args of [
      ['diff', '--no-index', '--numstat', '/dev/null', 'README.md'],
      ['check-ignore', '-q', '--no-index', '--', 'README.md'],
    ]) {
      // Acceptance is the assertion: a refusal throws `git/rejected`, while an
      // ordinary non-zero exit is a number. `check-ignore` answers 1 for a path
      // that is not ignored, which is the expected outcome here.
      try {
        await runGit({ gitCommand: 'git' }, { cwd: CWD, args })
      } catch (error: any) {
        assert.fail(`${args.join(' ')} was refused: ${error.message}`)
      }
    }
  })

  it('refuses an empty argv', async () => {
    await assert.rejects(
      () => runGit({ gitCommand: 'git' }, { cwd: CWD, args: [] }),
      (error: any) => error.code === 'git/rejected',
    )
  })

  it('reports a non-zero exit without throwing', async () => {
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['rev-parse', '--verify', 'refs/heads/definitely-not-a-branch'],
    })
    assert.notEqual(result.exitCode, 0)
    assert.ok(result.stderr.length > 0)
  })

  it('says a timeout was a timeout instead of reporting a bare exit', async () => {
    // The kill used to be indistinguishable from an ordinary signal exit: no
    // exit code, empty stderr, `truncated: false`. The caller mapped that to
    // `{ exitCode: null, signal: 'SIGKILL' }`, the same shape as a cancelled
    // request, so nothing downstream could tell "this took too long" from "the
    // user stopped it".
    const result = await runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['status'], timeoutMs: 1 })
    assert.equal(result.exitCode, null)
    assert.equal(result.timedOut, true)
  })

  it('reports false when the command ended without this bridge killing it', async () => {
    // The field is required on the wire: `false` says this bridge did not time
    // the child out, so a normal exit and a signal exit stay distinguishable.
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['rev-parse', '--verify', 'refs/heads/definitely-not-a-branch'],
    })
    assert.equal(result.timedOut, false)
  })

  it('reports git/unavailable for a missing executable', async () => {
    await assert.rejects(
      () => runGit({ gitCommand: 'definitely-not-git-xyz' }, { cwd: CWD, args: ['status'] }),
      (error: any) => error.code === 'git/unavailable',
    )
  })

  it('accepts the global options the Forge panel prefixes', async () => {
    // Regression: the agent read args[0] as the subcommand, so every command the
    // panel sent was refused as `--no-optional-locks` and the panel could only
    // report "Git information could not be read".
    const bare = await runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['rev-parse', '--show-toplevel'] })
    const prefixed = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: [...FORGE_PREFIX, 'rev-parse', '--show-toplevel'],
    })
    assert.equal(prefixed.exitCode, 0)
    // The prefix must be transparent, not merely tolerated.
    assert.equal(prefixed.stdout, bare.stdout)
  })

  it('accepts the literal-pathspecs prefix and write-tree used by Forge local writes', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'dsh-waypoint-git-write-'))
    try {
      await runGit({ gitCommand: 'git' }, { cwd: repo, args: ['init'] })
      await writeFile(join(repo, 'file with space.txt'), 'x')
      const added = await runGit({ gitCommand: 'git' }, {
        cwd: repo,
        args: [...FORGE_PREFIX, '--literal-pathspecs', 'add', '--', 'file with space.txt'],
      })
      assert.equal(added.exitCode, 0, added.stderr)
      const tree = await runGit({ gitCommand: 'git' }, { cwd: repo, args: ['write-tree'] })
      assert.equal(tree.exitCode, 0, tree.stderr)
      assert.match(tree.stdout.trim(), /^[0-9a-f]{40,64}$/u)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('accepts the inline -c form and a value-bearing diff argv', async () => {
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD', '--'],
    })
    assert.equal(typeof result.exitCode, 'number')
  })

  it('still refuses a global option it has no reason to accept', async () => {
    await assert.rejects(
      () => runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['--exec-path=/tmp', 'rev-parse', 'HEAD'] }),
      (error: any) => error.code === 'git/rejected' && /global option/.test(error.message),
    )
  })

  it('forwards a -c assignment verbatim', async () => {
    // This route is not a security boundary: the repository's own config can
    // launch a program through a plain `git diff`, and the agent already offers a
    // full PTY. Narrowing -c bought nothing and risked breaking a future caller,
    // so it is passed through. `core.quotePath` is the observable one.
    const off = await runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['-c', 'core.quotePath=false', 'config', 'core.quotePath'] })
    assert.equal(off.stdout.trim(), 'false')
    const on = await runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['-c', 'core.quotePath=true', 'config', 'core.quotePath'] })
    assert.equal(on.stdout.trim(), 'true')
  })

  it('accepts --work-tree, which the worktree service passes', async () => {
    // `[--work-tree, path, reset, --hard, HEAD]` is how a new worktree is
    // populated; treating --work-tree as an unknown option rejected it.
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['--work-tree', CWD, 'rev-parse', '--show-toplevel'],
    })
    assert.equal(result.exitCode, 0)
  })

  it('accepts the filter overrides the panel sends', async () => {
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'status', '--porcelain'],
    })
    assert.equal(result.exitCode, 0)
  })

  it('forwards the GIT_CONFIG_* overlay the panel uses', async () => {
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['config', '--get', 'filter.lfs.required'],
      env: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'filter.lfs.required',
        GIT_CONFIG_VALUE_0: 'false',
      },
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.trim(), 'false')
  })

  it('accepts every command the Host services issue', async () => {
    // Verbatim from each service's shipped lib/index.js. A gap here means that
    // feature degrades on a mirrored workspace; only acceptance is asserted, so
    // no command is actually executed against a checkout.
    const commands: Array<[string, string[]]> = [
      ['forge', ['config', '--null', '--name-only', '--get-regexp', '^filter\\.']],
      ['forge', ['hash-object', '-t', 'tree', '--stdin']],
      ['forge', ['show-ref', '--verify', '--quiet', 'refs/heads/main']],
      ['forge', ['rev-list', '--count', 'HEAD']],
      ['forge', ['ls-files', '--others', '--exclude-standard', '-z']],
      ['forge', ['write-tree']],
      ['forge', ['--literal-pathspecs', 'add', '--', 'file']],
      ['worktree', ['check-ref-format', 'refs/heads/x']],
      ['worktree', ['rev-parse', '--git-path', 'modules']],
      ['worktree', ['symbolic-ref', 'HEAD']],
      ['worktree', ['worktree', 'list', '--porcelain', '-z']],
      ['changes', ['cat-file', '-e', 'HEAD^{commit}']],
      ['changes', ['diff-tree', '-r', '-M', '-z', '--numstat', 'HEAD', 'HEAD']],
      ['changes', ['ls-files', '-z', '--stage']],
    ]
    for (const [service, args] of commands) {
      try {
        await runGit({ gitCommand: 'git' }, { cwd: CWD, args })
      } catch (error: any) {
        assert.fail(`${service} ${args.join(' ')} was refused: ${error.message}`)
      }
    }
  })

  it('drops client-local path variables that cannot mean anything on the remote', async () => {
    // A Windows PATH or HOME would make Git fail to find its own helpers, so
    // these are dropped even though they are not a security concern. The command
    // still succeeds because the remote has its own.
    const result = await runGit({ gitCommand: 'git' }, {
      cwd: CWD,
      args: ['rev-parse', '--show-toplevel'],
      env: { PATH: '/nonexistent', HOME: 'C:\\Users\\dev', USERPROFILE: 'C:\\Users\\dev' },
    })
    assert.equal(result.exitCode, 0, result.stderr)
    assert.ok(result.stdout.trim().length > 0)
  })

  it('honours an abort signal', async () => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => runGit({ gitCommand: 'git' }, { cwd: CWD, args: ['status'] }, controller.signal),
      (error: any) => error.code === 'request/invalid',
    )
  })
})

describe('the environment a git child inherits', () => {
  // Git finds `~/.gitconfig` through `HOME` and its own helpers through `PATH`. The
  // child used to be built from a four-entry constant, so a remote `commit` or
  // `merge` that needed an identity failed with "Author identity unknown" on a host
  // where the same command works from a shell — the bridge was not talking to the
  // operator's Git.
  //
  // The ambient environment is injected rather than read from `process.env`, because
  // a test that depended on the running machine's own `HOME`/`PATH` would pass here
  // and prove nothing about a host without them.
  const ambient = { HOME: '/home/operator', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }

  it('starts from this process\'s environment', () => {
    const env = childEnv(undefined, ambient)
    assert.equal(env['HOME'], '/home/operator', 'Git needs HOME to read ~/.gitconfig')
    assert.equal(env['PATH'], '/usr/bin:/bin', 'and PATH to find its own helpers')
    assert.equal(env['LANG'], 'en_US.UTF-8')
  })

  it('keeps the non-interactive settings over anything inherited', () => {
    // A host whose operator exports these must still not block on a prompt the
    // bridge cannot answer, and must not take an optional lock on a query.
    const env = childEnv(undefined, { ...ambient, GIT_TERMINAL_PROMPT: '1', GIT_OPTIONAL_LOCKS: '1' })
    assert.equal(env['GIT_TERMINAL_PROMPT'], '0')
    assert.equal(env['GIT_OPTIONAL_LOCKS'], '0')
    assert.equal(env['GIT_NO_LAZY_FETCH'], '1')
    assert.equal(env['LC_ALL'], 'C')
  })

  it('drops the client\'s machine-specific entries but keeps the rest', () => {
    // The forwarded overlay describes the *client*: a Windows `HOME` or `PATH` is
    // meaningless to a Linux shell, while `GIT_CONFIG_*` is how the Forge panel
    // disables a repository's diff filters.
    const env = childEnv({
      HOME: 'C:\\Users\\someone',
      PATH: 'C:\\Windows\\System32',
      TMPDIR: 'C:\\Temp',
      GIT_CONFIG_KEY_0: 'diff.external',
      GIT_CONFIG_VALUE_0: '',
    }, ambient)
    assert.equal(env['HOME'], '/home/operator', 'the client\'s HOME does not travel')
    assert.equal(env['PATH'], '/usr/bin:/bin', 'nor its PATH')
    assert.equal(env['TMPDIR'], undefined, 'nor its temp directory')
    assert.equal(env['GIT_CONFIG_KEY_0'], 'diff.external', 'but Git config does')
    assert.equal(env['GIT_CONFIG_VALUE_0'], '')
  })

  it('lets the caller override an ordinary variable', () => {
    const env = childEnv({ GIT_AUTHOR_NAME: 'maintainer' }, ambient)
    assert.equal(env['GIT_AUTHOR_NAME'], 'maintainer')
    assert.equal(env['HOME'], '/home/operator')
  })

  it('clears ambient Git selectors before applying the caller overlay', () => {
    const env = childEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'x.y', GIT_CONFIG_VALUE_0: 'z' }, {
      ...ambient,
      GIT_DIR: '/elsewhere/.git',
      GIT_WORK_TREE: '/elsewhere',
      GIT_CONFIG_PARAMETERS: "'x.y'='old'",
      GIT_CONFIG_COUNT: '9',
    })
    assert.equal(env['GIT_DIR'], undefined)
    assert.equal(env['GIT_WORK_TREE'], undefined)
    assert.equal(env['GIT_CONFIG_PARAMETERS'], undefined)
    assert.equal(env['GIT_CONFIG_COUNT'], '1', 'the caller overlay still applies after scrubbing')
    assert.equal(env['GIT_CONFIG_KEY_0'], 'x.y')
  })
})
