/**
 * Every script this package renders has to parse as bash.
 *
 * The installer is a template-string generator: `renderBootstrapScript` and its
 * siblings build ~500 lines of shell out of TypeScript literals. Until this file
 * existed, nothing ever ran the result. Six test files asserted on the rendered
 * *text* with regular expressions, which is a real check — it proves a line was
 * written — but it cannot see a script that is textually plausible and
 * syntactically broken.
 *
 * What that costs, and what this does not buy:
 *
 * - `bash -n` catches a template that lost an escape: an unbalanced `case`, an
 *   unterminated quote, a `$(…)` that TypeScript interpolated away. Those render
 *   as plausible-looking prose and then fail on the host after the operator has
 *   already waited through SSH and an upload.
 * - `bash -n` parses; it does not run. An unterminated heredoc slips through,
 *   and so does anything whose problem is *behaviour* rather than grammar — the
 *   `&&` list that aborts a `set -e` script when its test fails was syntactically
 *   perfect. Do not read a green run of this file as "the script is correct"; it
 *   means "the script is a script".
 *
 * The runner is the host's own `bash`. It is absent on a Windows machine that
 * never installed one, which is a reason to skip and say so, not a reason to
 * pass: the whole point is that the check ran.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  renderBootstrapScript,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
  renderStartBlock,
  renderSystemdUnit,
} from '../src/bootstrap.ts'
import { renderNodeInstallScript, renderNodeProbeScript } from '../src/node.ts'
import { renderRestartScript } from '../src/restart.ts'

/** Options every renderer accepts, spelled once. */
const BOOTSTRAP_OPTIONS = {
  profile: 'web',
  port: 0,
  dshHome: '/srv/dsh',
  dshVersion: '0.3.0-rc.1',
  pnpmVersion: '11.21.0',
  start: 'systemd',
  agentTarball: '/tmp/agent.tgz',
} as const

/**
 * Whether a `bash` on this host can parse a script this host can name.
 *
 * A missing binary is `ENOENT` with no status, which `spawnSync` reports as
 * `error`. Anything else — a non-zero exit, a signal — is the check failing, and
 * must not be silently skipped: that would be the green-check-that-checks-nothing
 * this repository has been bitten by.
 *
 * Answering `-c 'exit 0'` is not the same as being usable. On Windows a Git Bash
 * is on PATH and exits 0 for that probe, then reads `C:\…\script.sh` as a *bash*
 * path and exits 127 — so every artifact below would be reported invalid because
 * of the host's path spelling rather than because of the template. The probe is
 * therefore a real parse of a file this host wrote: the only answer that means
 * "the checks below can run here".
 */
function bashAvailable(): boolean {
  const probe = spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore' })
  if (probe.error !== undefined) {
    if ((probe.error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw probe.error
  }
  if (probe.status !== 0) return false
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-bash-probe-'))
  const file = join(directory, 'probe.sh')
  try {
    writeFileSync(file, 'echo ok\n', 'utf8')
    return spawnSync('bash', ['-n', file], { stdio: 'ignore' }).status === 0
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const BASH = bashAvailable()

/**
 * Parse one rendered artifact.
 *
 * The script is written to a temporary file rather than piped, because `bash -n`
 * reads a file argument and stdin parsing differs in how it reports the line.
 *
 * @param label - what the artifact is, for the failure message.
 * @param script - the rendered text.
 */
function parses(label: string, script: string): void {
  assert.ok(script.length > 0, `${label} rendered nothing`)
  const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-syntax-'))
  const file = join(directory, 'script.sh')
  try {
    writeFileSync(file, script, 'utf8')
    const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' })
    const detail = [result.stdout, result.stderr].filter(part => part.length > 0).join('\n')
    assert.equal(result.status, 0, `${label} is not valid bash:\n${detail}`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Expand a unit template the way the bootstrap's unquoted heredoc does.
 *
 * `renderSystemdUnit` returns placeholders, not values: `renderStartBlock` writes
 * it with `cat > … <<DSH_WAYPOINT_UNIT`, unquoted, so the *installing shell*
 * substitutes every `$NAME` before the file reaches `~/.config/systemd/user`. The
 * template is therefore never a unit file any host sees, and judging it as one
 * reports the placeholders as the defect — which is what this check did until it
 * was rewritten.
 *
 * Every placeholder must be assigned by the rendered bootstrap. That is asserted
 * rather than assumed: a `$NAME` nothing assigns would reach the host as a literal
 * `$NAME`, and expanding it here would hide precisely that.
 *
 * The values are representative, not the bootstrap's own: what
 * `systemd-analyze verify` checks is whether each directive has an absolute path,
 * a known unit, and the right `Key=Value` shape. A substituted value only has to
 * be absolute where the directive demands it, and an executable where `ExecStart`
 * names one, which is why they are spelled from `/` rather than from an account.
 *
 * @param template - what `renderSystemdUnit` returned.
 * @returns the text a host would end up with.
 */
function expandedUnit(template: string): string {
  const values: Record<string, string> = {
    // The bootstrap assigns this one a block of `Environment=` lines, which is
    // empty when no proxy was discovered; empty means the line disappears.
    PROXY_ENV_LINES: '',
    DSH_HOME: '/home/tester/.dsh',
    DSH_PREFIX: '/home/tester/.npm-global',
    DSH_NODE_BIN_DIR: '/home/tester/.nvm/versions/node/v22.19.0/bin',
    DSH_VERSION: '0.3.0-rc.1',
    // Must be an existing executable: `verify` checks the `ExecStart` binary.
    DSH_BIN: '/usr/bin/true',
    PORT: '8787',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  }
  const declared = [...new Set(
    [...template.matchAll(/\$\{?([A-Z][A-Z0-9_]*)\}?/gu)].map(match => match[1] as string),
  )]
  const unhandled = declared.filter(name => values[name] === undefined)
  assert.deepEqual(
    unhandled,
    [],
    'the unit gained a placeholder this check does not expand, so it would verify against `$NAME`',
  )

  // The bootstrap is what assigns them on a host; if it stops doing so, the unit
  // really does arrive with `$NAME` in it and the expansion below would be a lie.
  const bootstrap = renderBootstrapScript(BOOTSTRAP_OPTIONS)
  const unassigned = declared.filter(
    name => !new RegExp(`(^|[\\s;&|(])${name}=`, 'mu').test(bootstrap),
  )
  assert.deepEqual(
    unassigned,
    [],
    'the bootstrap stopped assigning these, so a host would receive the literal `$NAME`',
  )

  let expanded = template
  for (const name of declared) {
    const value = values[name] as string
    // `${NAME}` first: a bare `$NAME` pass would leave the braces behind.
    expanded = expanded.split(`\${${name}}`).join(value).split(`$${name}`).join(value)
  }
  return expanded
}

describe('rendered scripts parse as bash', { skip: BASH ? false : 'no bash on this host' }, () => {
  it('the bootstrap script', () => {
    parses('renderBootstrapScript', renderBootstrapScript(BOOTSTRAP_OPTIONS))
  })

  it('the bootstrap script for every start mode', () => {
    // `none` and `nohup` take different branches, and a mode-specific branch is
    // exactly where an unbalanced block hides.
    for (const start of ['systemd', 'nohup', 'none'] as const) {
      parses(`renderBootstrapScript(start: ${start})`, renderBootstrapScript({ ...BOOTSTRAP_OPTIONS, start }))
    }
  })

  it('the restart script', () => {
    parses(
      'renderRestartScript',
      renderRestartScript({ profile: 'web', port: 0, dshHome: '/srv/dsh', dshVersion: '0.3.0-rc.1', start: 'systemd' }),
    )
  })

  it('the node probe and install scripts', () => {
    parses('renderNodeProbeScript', renderNodeProbeScript())
    parses('renderNodeInstallScript', renderNodeInstallScript())
  })

  it('the bootstrap script with a provider overlay', () => {
    // The overlay path adds a `--patch` argument and a JSON heredoc, which is the
    // shape most likely to lose an escape.
    parses(
      'renderBootstrapScript(modelRoutes)',
      renderBootstrapScript({
        ...BOOTSTRAP_OPTIONS,
        modelRoutes: '[{"id":"llm-pi-ai","config":{"providers":{}}}]\n',
        modelBaseUrl: 'http://127.0.0.1:1234',
        modelApiKey: 'placeholder-token',
      }),
    )
  })

  it('the shell fragments that are spliced into a script', () => {
    // `renderStartBlock` and the two env blocks are shell, so they parse. Each is
    // wrapped in the body it would land in, because a fragment can legitimately
    // depend on a variable the surrounding script defines.
    const fragments: Array<[string, string]> = [
      ['renderStartBlock', renderStartBlock({ start: 'systemd' })],
      ['renderStartBlock(nohup)', renderStartBlock({ start: 'nohup' })],
      ['renderProxyEnvBlock', renderProxyEnvBlock({ proxyUrl: 'http://127.0.0.1:1', noProxy: '127.0.0.1' })],
      ['renderModelRoutesBlock', renderModelRoutesBlock({ modelRoutes: '[]\n' })],
    ]
    for (const [label, fragment] of fragments) {
      parses(label, `set -u\nMODEL_ROUTES_FILE=/tmp/overlay.json\n${fragment}\n`)
    }
  })

  it('keeps the systemd unit out of the bash check', (t) => {
    // `renderSystemdUnit` renders a unit file, not shell: `Description=DSH remote
    // agent (DeepSeek Harness Web)` is not a bash statement. Asserting the
    // distinction here is worth a test, because the opposite mistake — feeding a
    // unit to `bash -n` — would fail loudly and then tempt someone to loosen this
    // file until it proved nothing.
    const template = renderSystemdUnit({ start: 'systemd' })
    assert.match(template, /^\[Unit\]$/mu, 'a unit file starts with a section header')
    assert.doesNotMatch(template, /^#!\//u, 'a unit file has no shebang')

    // Everything below needs a real `systemd-analyze`, which ships only with
    // Linux systemd. `return` used to stand in for that, and it made "this case
    // never ran" indistinguishable from "this case passed" — the shape assertions
    // above are the only part that ran on any other host, so a broken unit was
    // green everywhere except the one runner that could see it.
    if (process.platform !== 'linux') {
      t.diagnostic(`no unit verification on ${process.platform}: this unit is only installed on Linux`)
      t.skip('systemd-analyze ships only with Linux systemd; this unit is only installed on Linux')
      return
    }
    const probe = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' })
    if (probe.error !== undefined || probe.status !== 0) {
      // A `systemd-analyze` that exists but cannot answer is a different fact from
      // a missing one, and both mean the same thing here: nothing verified this.
      t.diagnostic(`systemd-analyze unavailable: ${probe.error?.message ?? `status ${probe.status}`}`)
      t.skip('no usable systemd-analyze on this host')
      return
    }

    // Verify what a host actually receives, not the template.
    //
    // `renderSystemdUnit` returns a *template*: the bootstrap writes it through an
    // unquoted heredoc, so the installing shell expands every `$NAME` before the
    // file exists on the host. Handing the template to `systemd-analyze` asks
    // about a file no host ever has, and it answered exactly that on the ubuntu
    // runner — `WorkingDirectory= path is not absolute: $DSH_HOME` and
    // `Missing '=', ignoring line` for the bare `${PROXY_ENV_LINES}` line — both
    // artefacts of not having been expanded. The unit that lands on the host
    // verifies cleanly; the template that stands in for it cannot, so the check
    // was measuring the placeholder syntax it was meant to protect.
    const unit = expandedUnit(template)
    const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-unit-'))
    const file = join(directory, 'agent.service')
    try {
      writeFileSync(file, unit, 'utf8')
      // The install path writes under `umask 077`; `systemd-analyze` warns about a
      // world-executable unit and this check is not about file modes.
      chmodSync(file, 0o600)
      const result = spawnSync('systemd-analyze', ['verify', file], { encoding: 'utf8' })
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
      // An ignored line is a directive the host silently does not apply, and
      // `verify` still exits 0 for it — so the status alone would not see the
      // whole class. The raw template this check used to feed produced exactly
      // this: the bare `${PROXY_ENV_LINES}` line became `Missing '=', ignoring
      // line`. A unit that is only partly applied is the defect worth failing on.
      assert.doesNotMatch(output, /ignoring line/iu, `systemd ignored a line of the unit:\n${output}`)
      assert.equal(result.status, 0, `the unit does not verify:\n${output}`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
