/**
 * Bootstrap script generation — the option shape, and the public surface.
 *
 * The installer's contract with the remote machine is one POSIX bash script
 * on stdin. Rendering is pure and unit-tested; execution lives in
 * `commands.ts`.
 *
 * This file holds one responsibility — the option interface every stage reads,
 * plus the re-exports that keep `./bootstrap.ts` a working import for its
 * callers. The work itself lives one stage per module, in the order a script is
 * assembled:
 *
 * - `shell.ts` — `shellLiteral`, `shellPath`.
 * - `unit.ts` — `StartBlockOptions`, `renderSystemdUnit`.
 * - `prelude.ts` — the five preludes spliced into the front of a script.
 * - `profile-lock.ts` — the guard that reclaims a wedged profile lock and then
 *   waits on a live one for a bounded time.
 * - `script.ts` — `assertConfigSafe`, `renderBootstrapScript`, `renderStartBlock`.
 *
 * The rendered text is byte-for-byte significant: a template string that loses a
 * character still compiles, so no arrangement of this code may be trusted to a
 * re-read — `scripts/`' own tests compare the generated script.
 *
 * Secret handling, stated exactly: the script never contains the agent bearer
 * token,
 * and it contains the model API key **only** in direct-key mode, where it is
 * assigned to `MODEL_API_KEY` so the systemd unit or nohup environment can
 * carry it. In credential-proxy mode that variable is empty and only a
 * per-host proxy token travels. A caller that prints the rendered script to a
 * shared log therefore prints the key — which is why `commands.ts` no longer
 * echoes it.
 *
 * @module @dsh-waypoint/installer/bootstrap
 */

import type { RemoteEnvironment } from './environment.ts'

/** Options needed by the renderer. */
export interface BootstrapOptions extends RemoteEnvironment {
  readonly profile: string
  readonly pnpmVersion: string
  /** Stop the running service and drop its state before reinstalling. */
  readonly upgrade?: boolean
  readonly agentTarball: string
}

export type { RemoteEnvironment, StartMode } from './environment.ts'
export { remoteEnvironmentOf } from './environment.ts'
export { displayHomePath, shellLiteral, shellPath } from './shell.ts'
export { renderSystemdUnit } from './unit.ts'
export type { StartBlockOptions } from './unit.ts'
export {
  globalPrefixPrelude,
  nodePathPrelude,
  pnpmResolutionPrelude,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
} from './prelude.ts'
export {
  assertConfigSafe,
  assertRemoteEnvironmentSafe,
  fromOptions,
  renderAgentWait,
  renderBootstrapScript,
  renderScriptEnvironment,
  renderStartBlock,
} from './script.ts'
export {
  PLUGIN_ADD_TIMEOUT_SECONDS,
  PROFILE_LOCK_WAIT_SECONDS,
  renderProfileLockGuard,
  STALE_LOCK_CPU_SAMPLE_SECONDS,
  STALE_LOCK_MINUTES,
  STALE_LOCK_TERM_GRACE_SECONDS,
} from './profile-lock.ts'
export type { ProfileLockGuardOptions } from './profile-lock.ts'
