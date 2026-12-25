/**
 * Restarting an already-installed remote agent with a new model environment.
 *
 * A host's model source decides two things the remote process reads only at
 * startup: `DEEPSEEK_BASE_URL`/`DEEPSEEK_API_KEY` and the provider overlay
 * handed to `dsh web` as `--patch`. Changing either one therefore needs a
 * restart — and nothing else. The install path re-runs `npm install` and
 * `dsh plugin add` to get there, which is minutes of work, touches the profile
 * lock, and can wedge on it, all for a host whose runtime and agent package are
 * exactly the ones it already has.
 *
 * This module renders and runs the other half: rewrite the overlay, rewrite the
 * unit (or the nohup environment) with the new variables, restart, and wait for
 * the state file the new process writes. It never installs anything.
 *
 * @module @dsh-waypoint/installer/restart
 */

import {
  assertRemoteEnvironmentSafe,
  globalPrefixPrelude,
  nodePathPrelude,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
  renderScriptEnvironment,
  renderStartBlock,
  renderAgentWait,
} from './bootstrap.ts'
import { EXIT } from './errors.ts'
import type { RemoteEnvironment } from './environment.ts'
import { createLineEmitter } from './progress.ts'
import { parseTarget, runRemoteScript } from './ssh.ts'

/** Inputs for rendering one restart script. */
export type RestartScriptOptions = Omit<RemoteEnvironment, 'profile'>

/**
 * Render the restart script.
 *
 * Deliberately small: everything that could install is absent, so the only
 * failure modes left are "the runtime is gone" and "the process did not come
 * back". The state file is removed first because it names the process that
 * wrote it — reading a stale one would report the agent just replaced as ready.
 *
 * @param options - host identity, start mode and the model environment to apply.
 * @returns one bash script for `bash -s`.
 */
export function renderRestartScript(options: RestartScriptOptions): string {
  const environment = { ...options, profile: '' }
  assertRemoteEnvironmentSafe(environment)
  return `#!/usr/bin/env bash
# dsh-waypoint restart — generated. Nothing here installs: the dsh runtime and
# the agent package are the ones already on this host, and only the environment
# they run with changed.
set -euo pipefail

${renderScriptEnvironment(environment)}
export DSH_HOME
${nodePathPrelude()}
${globalPrefixPrelude(options.globalPrefix)}
${renderProxyEnvBlock(options, false)}

# Nothing here can install a runtime, so a missing one is not a slow start: the
# profile was removed or the prefix changed under us, and only a reinstall fixes
# that.
if [ ! -x "$DSH_BIN" ]; then
  echo "dsh-waypoint: $DSH_BIN is missing, so only a reinstall can start this host" >&2
  exit ${EXIT.runtimeMissing}
fi

mkdir -p "$DSH_HOME/waypoint-agent"
${renderModelRoutesBlock(options)}

# The state file names the process that wrote it. Dropping it first is what makes
# the wait below mean something.
rm -f "$STATE_FILE"
${renderStartBlock(environment, 'restart')}
if [ "$DEPLOY" != "none" ]; then
${renderAgentWait()}
fi
`
}

/** Inputs for one restart run. */
export interface RestartRemoteOptions extends RestartScriptOptions {
  /** SSH destination (`user@host[:port]` or an SSH config alias). */
  readonly target: string
  readonly sshBinary: string
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly timeoutMs?: number
  readonly verbose?: boolean
  /** Human-readable script lines, used by the Settings progress card. */
  readonly onProgress?: (line: string) => void
}

/** Result of a restart run. */
export interface RestartRemoteResult {
  readonly stdout: string
  readonly stderr: string
}

/**
 * Apply a model environment by restarting the remote agent in place.
 *
 * @param options - SSH settings, host identity, start mode and the environment.
 * @returns the script's own output, for diagnostics.
 */
export async function restartRemoteAgent(options: RestartRemoteOptions): Promise<RestartRemoteResult> {
  const target = parseTarget(options.target)
  const script = renderRestartScript(options)
  const result = await runRemoteScript(target, script, {
    binary: options.sshBinary,
    strictHostKeyChecking: options.strictHostKeyChecking,
    // A restart is a stop and a start: nothing here downloads or links, so the
    // install path's ten-minute ceiling would only delay a diagnosis.
    timeoutMs: options.timeoutMs ?? 180_000,
    verbose: options.verbose ?? false,
    // The card reads the same needles the install path prints.
    onOutput: createLineEmitter(options.onProgress),
  })
  return { stdout: result.stdout, stderr: result.stderr }
}
