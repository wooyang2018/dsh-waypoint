/**
 * Installer commands: plan, pack, install, doctor, discover, tunnel.
 *
 * @module @dsh-waypoint/installer/commands
 */

import { execFile } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  isAgentDiscoveryState,
  isAgentLive,
  type AgentDiscoveryState,
} from '@dsh-waypoint/protocol'
import { fromOptions, nodePathPrelude, shellPath } from './bootstrap.ts'
import { minimumNodeCheckScript } from './node-runtime.ts'
import { npmInvocation } from './npm.ts'
import type { InstallerOptions } from './options.ts'
import { AGENT_PACKAGE_NAME, prepareRemoteAgentPackagePath } from './provision.ts'
import {
  parseTarget,
  runRemote,
  runRemoteScript,
  uploadFile,
  type ParsedTarget,
  type SshOptions,
} from './ssh.ts'

const execFileAsync = promisify(execFile)

/** Package root of dsh-waypoint-agent, resolved from source or bundled CLI. */
function agentPackageDir(): string {
  return fileURLToPath(new URL('../../remote-agent', import.meta.url))
}

function sshOptions(options: InstallerOptions): SshOptions {
  return {
    binary: options.sshBinary,
    strictHostKeyChecking: options.strictHostKeyChecking,
    timeoutMs: options.timeoutMs,
    verbose: options.verbose,
  }
}

/** Pack dsh-waypoint-agent into a temporary directory. */
export async function packAgent(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-waypoint-agent-pack-'))
  const npm = npmInvocation()
  const { stdout } = await execFileAsync(
    npm.command,
    [...npm.prefixArgs, 'pack', '--json', '--pack-destination', dir],
    {
      cwd: agentPackageDir(),
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  )
  const parsed = JSON.parse(stdout) as Array<{ filename?: unknown }>
  const filename = parsed[0]?.filename
  if (typeof filename !== 'string' || filename === '') {
    throw new Error('npm pack did not report a tarball filename')
  }
  return join(dir, filename)
}

/**
 * Print the bootstrap script, with the tarball path the host would really use.
 *
 * `plan` is the only way to see that script: `install` refuses to echo it because
 * in direct-key mode it carries the model API key. So the script printed here has to
 * be the one that would run, and the tarball path is where that claim used to break —
 * it was assembled from the configured `dshHome`, while `install` names the location
 * after the remote shell has expanded `~`. Those two strings differ whenever `dshHome`
 * is not already absolute, which is the normal case (`$HOME/.dsh`).
 *
 * The fix is one probe, not a second convention: ask the host to expand it.
 *
 * @param options - parsed CLI options.
 * @returns the rendered script, naming the host's own absolute path.
 * @throws when the target is unusable or the probe fails; a preview that silently
 *   falls back to the old guess would be the same lie in a new place.
 */
export async function commandPlan(options: InstallerOptions): Promise<string> {
  // Validate the target first: an unusable destination must fail here, not in the
  // generated script the operator pastes into a remote shell.
  const target = requireTarget(options)
  const resolved = await resolveRemoteDirectory(target, options)
  return renderPlanScript(options, resolved)
}

/**
 * Render the preview script for an already-resolved remote directory.
 *
 * Split from {@link commandPlan} so the rendering is testable without a host: the
 * probe is the part that needs SSH, and the claim under test is what the printed
 * script names.
 *
 * @param options - parsed CLI options.
 * @param remoteDirectory - absolute directory as the host spells it.
 * @returns the bootstrap script naming the durable upload path.
 */
export function renderPlanScript(options: InstallerOptions, remoteDirectory: string): string {
  return fromOptions(options, `${remoteDirectory.replace(/\/+$/u, '')}/waypoint-agent/${AGENT_PACKAGE_NAME}`)
}

/**
 * Ask the host, once, what one configured directory really is.
 *
 * `printf` rather than `echo` so a trailing newline handling difference cannot add a
 * second line; the path is single-quoted by `shellLiteral` so a `$` in `dshHome`
 * is expanded by the remote shell rather than by this process.
 *
 * @param target - parsed SSH destination.
 * @param options - parsed CLI options, for the SSH seam and timeout.
 * @returns the absolute directory as the host spells it.
 * @throws when the probe fails or answers something that is not an absolute path.
 */
async function resolveRemoteDirectory(
  target: ParsedTarget,
  options: InstallerOptions,
): Promise<string> {
  const result = await runRemoteScript(target, `printf '%s\\n' ${shellPath(options.dshHome)}`, sshOptions(options))
  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim() || 'no output').split(/\r?\n/u).pop()
    throw new Error(
      `plan could not resolve ${options.dshHome} on the host (exit ${String(result.code)}): ${detail ?? ''}`,
    )
  }
  const answered = result.stdout.trim()
  if (!answered.startsWith('/')) {
    throw new Error(`plan expected an absolute directory from the host, got ${JSON.stringify(answered)}`)
  }
  return answered.replace(/\/+$/u, '')
}

/** Pack and print the tarball path. */
export async function commandPack(options: InstallerOptions): Promise<string> {
  const tarball = await packAgent()
  if (options.json) return JSON.stringify({ tarball })
  return `packed ${tarball}`
}

/** Upload the agent and run the bootstrap script. */
export async function commandInstall(options: InstallerOptions): Promise<string> {
  const target = requireTarget(options)
  const tarball = options.agentTarball ?? await packAgent()
  // The same durable path the Settings card uses. A timestamped scratch name
  // under /tmp used to be uploaded here instead, and pnpm then recorded that
  // name in the remote profile's lockfile: once the operating system reclaimed
  // the file, every later provision failed with ENOENT on a path that could
  // never come back — including runs of the plugin, which uploads elsewhere.
  const remoteTarball = await prepareRemoteAgentPackagePath({
    target,
    dshHome: options.dshHome,
    sshBinary: options.sshBinary,
    strictHostKeyChecking: options.strictHostKeyChecking,
    verbose: options.verbose,
  })
  if (options.verbose) process.stderr.write(`uploading ${tarball} -> ${target.canonical}:${remoteTarball}\n`)
  await uploadFile(tarball, remoteTarball, target, {
    binary: options.scpBinary,
    // Same route as the upload: the sftp-subsystem probe is a second SSH
    // connection and must not resolve the host through a different binary.
    sshBinary: options.sshBinary,
    strictHostKeyChecking: options.strictHostKeyChecking,
    verbose: options.verbose,
    timeoutMs: 60_000,
  })
  const script = fromOptions(options, remoteTarball)
  // Never echo the rendered script: in direct-key mode it carries the model
  // API key verbatim (see `renderBootstrapScript`). `plan` prints the script
  // without a key, because it renders from CLI options and the CLI has no key
  // flag; that is the way to inspect it.
  if (options.verbose) {
    process.stderr.write(
      `dsh-waypoint: bootstrap script is ${String(script.length)} bytes; use \`plan\` to inspect it\n`,
    )
  }
  const result = await runRemoteScript(target, script, {
    ...sshOptions(options),
    // npm install and DSH boot regularly exceed a short per-command timeout.
    timeoutMs: Math.max(options.timeoutMs, 300_000),
  })
  return result.stdout
}

/** Report remote prerequisites without changing anything. */
export async function commandDoctor(options: InstallerOptions): Promise<string> {
  const target = requireTarget(options)
  const statePath = remoteStatePath(options)
  const prefix = (options.globalPrefix ?? '').trim()
  // Same single rule the bootstrap uses, minus the failure: doctor only reports.
  const resolvePrefix = prefix === ''
    ? `DSH_PREFIX="$(npm prefix -g 2>/dev/null | tr -d '\\r' | tail -n 1 || true)"`
    : `DSH_PREFIX=${shellPath(prefix)}`
  const script = `set -u
${nodePathPrelude()}
echo "host=$(hostname 2>/dev/null || true)"
echo "home=$HOME"
echo "node=$(command -v node 2>/dev/null || true)"
echo "node_version=$(node --version 2>/dev/null || true)"
echo "node_ok=$([ -n "$(command -v node 2>/dev/null)" ] && ${minimumNodeCheckScript()} 2>/dev/null && echo yes || echo no)"
echo "npm=$(command -v npm 2>/dev/null || true)"
echo "pnpm=$(command -v pnpm 2>/dev/null || true)"
echo "systemctl=$(command -v systemctl 2>/dev/null || true)"
echo "agent_state=$(test -s ${statePath} && echo present || echo missing)"
# npm owns the prefix; doctor reports it and never creates it.
echo "npm_prefix_g=$(npm prefix -g 2>/dev/null | tr -d '\\r' | tail -n 1 || true)"
${resolvePrefix}
NODE_DIR="$(dirname "$(command -v node 2>/dev/null || echo /nonexistent/node)")"
echo "global_prefix=$DSH_PREFIX"
# npm writes into <prefix>/lib/node_modules and <prefix>/bin, not the prefix
# root, so the root's own mode says nothing. Report the two real targets, and
# fall back to the prefix only when neither exists yet.
GLOBAL_MODULES="$DSH_PREFIX/lib/node_modules"
GLOBAL_BIN="$DSH_PREFIX/bin"
if [ -d "$GLOBAL_MODULES" ]; then
  MODULES_WRITABLE="$(test -w "$GLOBAL_MODULES" && echo yes || echo no)"
else
  MODULES_WRITABLE="$(test -w "$DSH_PREFIX" && echo yes || echo no)"
fi
if [ -d "$GLOBAL_BIN" ]; then
  BIN_WRITABLE="$(test -w "$GLOBAL_BIN" && echo yes || echo no)"
else
  BIN_WRITABLE="$(test -w "$DSH_PREFIX" && echo yes || echo no)"
fi
echo "global_modules=$GLOBAL_MODULES"
echo "global_modules_writable=$MODULES_WRITABLE"
echo "global_bin_writable=$BIN_WRITABLE"
echo "global_dsh=$(test -x "$DSH_PREFIX/bin/dsh" && echo yes || echo missing)"
# dsh runs under a "#!/usr/bin/env node" shebang, so its PATH needs node.
echo "global_dsh_version=$(PATH="$NODE_DIR:$PATH" "$DSH_PREFIX/bin/dsh" -V 2>/dev/null | tail -n 1 || true)"
# Whether the operator can type \`dsh\` in their own login shell. This resolves
# the command, not the directory: a prefix whose bin dir sits on PATH but holds
# no dsh must not read as usable.
#
# \`LOGIN_SHELL\` is the prelude's \`find_login_shell\` answer. It must not be
# overwritten with \`\${SHELL}\` here: that dropped the whitelist and the passwd
# fallback, so a host whose \`$SHELL\` was unset — or named a shell that cannot
# run \`-lc\` — reported "no dsh on the login PATH" for a shell the installer
# itself would never have chosen. \`-lic\` first for the same reason the node probe
# uses it: nvm/fnm/Volta blocks live in the interactive shell's startup file.
LOGIN_DSH="$(timeout 5 "$LOGIN_SHELL" -lic 'command -v dsh' 2>/dev/null | tail -n 1 || true)"
if [ -z "$LOGIN_DSH" ]; then
  LOGIN_DSH="$(timeout 5 "$LOGIN_SHELL" -lc 'command -v dsh' 2>/dev/null | tail -n 1 || true)"
fi
echo "login_path_has_dsh=$([ -n "$LOGIN_DSH" ] && echo yes || echo no)"
echo "login_dsh=$LOGIN_DSH"
# Two DSH web processes for one DSH home overwrite each other's state file.
# The pattern is assembled at run time so this script's own text never contains
# it: doctor is delivered as the remote command line, so a literal pattern would
# make pgrep count the diagnostic itself.
WEB_WORD='web'
DSH_WORD='dsh'
COUNT_PATTERN="$DSH_WORD $WEB_WORD"
echo "dsh_web_processes=$(pgrep -fc "$COUNT_PATTERN" 2>/dev/null || echo 0)"
`
  const result = await runRemote(target, script, sshOptions(options))
  return result.stdout
}

/** Discover the remote agent state. Never returns the token. */
export async function commandDiscover(options: InstallerOptions): Promise<string> {
  const target = requireTarget(options)
  const state = await discoverState(target, options)
  const summary = {
    host: target.canonical,
    port: state.port,
    live: isAgentLive(state),
    agentVersion: state.agentVersion,
    dshVersion: state.dshVersion,
    startedAt: state.startedAt,
    stateFile: displayStatePath(options),
  }
  if (options.json) return JSON.stringify(summary, null, 2)
  return [
    `host: ${summary.host}`,
    `port: ${String(summary.port)}`,
    `live: ${String(summary.live)}`,
    `agent: ${summary.agentVersion}`,
    `dsh: ${summary.dshVersion}`,
    `started: ${summary.startedAt}`,
    `state: ${summary.stateFile}`,
  ].join('\n')
}

/** Print a ready-to-run tunnel command. */
export async function commandTunnel(options: InstallerOptions): Promise<string> {
  const target = requireTarget(options)
  const state = await discoverState(target, options)
  if (state.port === null) throw new Error('remote agent has no live port; start dsh web first')
  const args = [
    'ssh',
    '-N',
    ...target.port === null ? [] : ['-p', String(target.port)],
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${state.port}:127.0.0.1:${state.port}`,
    target.destination,
  ]
  return args.map(word => /[\s'"]/u.test(word) ? quoteLocal(word) : word).join(' ')
}

/** Read and validate the discovery state over SSH. */
export async function discoverState(target: ParsedTarget, options: InstallerOptions): Promise<AgentDiscoveryState> {
  const command = `cat -- ${remoteStatePath(options)} 2>/dev/null`
  // The state file carries the agent bearer token. Never echo this stdout,
  // even under --verbose: that token grants the remote agent's whole write
  // surface, so printing it would put a live credential into the terminal and
  // whatever captures the installer's stderr.
  const result = await runRemote(target, command, { ...sshOptions(options), echoStdout: false })
  if (result.stdout.trim() === '') {
    throw new Error(`remote agent state file not found at ${remoteStatePath(options)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error('remote agent state file is not valid JSON', { cause: error })
  }
  if (!isAgentDiscoveryState(parsed)) throw new Error('remote agent state file has an unexpected shape')
  return parsed
}

function requireTarget(options: InstallerOptions): ParsedTarget {
  if (options.target === undefined) throw new Error('a target is required (--target user@host)')
  return parseTarget(options.target)
}

function remoteStatePath(options: InstallerOptions): string {
  return `${shellPath(options.dshHome)}/"waypoint-agent/agent.json"`
}

function displayStatePath(options: InstallerOptions): string {
  const home = options.dshHome.trim()
  const suffix = 'waypoint-agent/agent.json'
  if (home === '~' || home === '$HOME') return `$HOME/${suffix}`
  if (home.startsWith('~/')) return `$HOME/${home.slice(2)}/${suffix}`
  if (home.startsWith('$HOME/')) return `${home}/${suffix}`
  return `${home}/${suffix}`
}

function quoteLocal(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}
