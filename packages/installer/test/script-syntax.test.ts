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
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  dshVersion: '0.2.2-rc.5',
  pnpmVersion: '11.21.0',
  start: 'systemd',
  agentTarball: '/tmp/agent.tgz',
} as const

/**
 * Whether this host has a `bash` to parse with.
 *
 * `spawnSync` reports a missing binary as `ENOENT` with no status, which is the
 * only condition treated as "cannot run here". Anything else — a non-zero exit,
 * a signal — is the check failing, and must not be silently skipped: that would
 * be the green-check-that-checks-nothing this repository has been bitten by.
 */
function bashAvailable(): boolean {
  const probe = spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore' })
  if (probe.error !== undefined) {
    if ((probe.error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw probe.error
  }
  return probe.status === 0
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
      renderRestartScript({ profile: 'web', port: 0, dshHome: '/srv/dsh', dshVersion: '0.2.2-rc.5', start: 'systemd' }),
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

  it('keeps the systemd unit out of the bash check', () => {
    // `renderSystemdUnit` renders a unit file, not shell: `Description=DSH remote
    // agent (DeepSeek Harness Web)` is not a bash statement. Asserting the
    // distinction here is worth a test, because the opposite mistake — feeding a
    // unit to `bash -n` — would fail loudly and then tempt someone to loosen this
    // file until it proved nothing.
    const unit = renderSystemdUnit({ start: 'systemd' })
    assert.match(unit, /^\[Unit\]$/mu, 'a unit file starts with a section header')
    assert.doesNotMatch(unit, /^#!\//u, 'a unit file has no shebang')
    const directory = mkdtempSync(join(tmpdir(), 'dsh-waypoint-unit-'))
    const file = join(directory, 'agent.service')
    try {
      writeFileSync(file, unit, 'utf8')
      // `systemd-analyze` exists only on a Linux host with systemd; when it is
      // absent this asserts the shape above and nothing more.
      const probe = spawnSync('systemd-analyze', ['--version'], { stdio: 'ignore' })
      if (probe.error !== undefined || probe.status !== 0) return
      const result = spawnSync('systemd-analyze', ['verify', file], { encoding: 'utf8' })
      assert.equal(result.status, 0, `the unit does not verify:\n${result.stderr}`)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
