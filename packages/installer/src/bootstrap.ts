/**
 * Bootstrap script generation — the option shape, and the public surface.
 *
 * The installer's contract with the remote machine is one POSIX bash script
 * on stdin. Rendering is pure and unit-tested; execution lives in
 * `commands.ts`.
 *
 * This file used to be 837 lines and eight responsibilities: quoting helpers,
 * the systemd unit, five preludes, the base64 overlay, the injection guard, a
 * 280-line template, the start block, and CLI option adaptation. The split is
 * mechanical and the moved text is byte-for-byte what it was — a template string
 * that lost a character would still compile, so nothing about the rearrangement
 * may be trusted to a re-read:
 *
 * - `shell.ts` — `shellLiteral`, `shellPath`.
 * - `unit.ts` — `StartBlockOptions`, `renderSystemdUnit`.
 * - `prelude.ts` — the five preludes spliced into the front of a script.
 * - `script.ts` — `assertConfigSafe`, `renderBootstrapScript`, `renderStartBlock`.
 *
 * What is left here is the option interface every one of those reads and the
 * re-exports that keep `./bootstrap.ts` a working import for its callers.
 *
 * Secret handling, stated exactly, because the previous wording claimed more
 * than this file delivers: the script never contains the agent bearer token,
 * and it contains the model API key **only** in direct-key mode, where it is
 * assigned to `MODEL_API_KEY` so the systemd unit or nohup environment can
 * carry it. In credential-proxy mode that variable is empty and only a
 * per-host proxy token travels. A caller that prints the rendered script to a
 * shared log therefore prints the key — which is why `commands.ts` no longer
 * echoes it.
 *
 * @module @dsh-waypoint/installer/bootstrap
 */

import type { StartMode } from './options.ts'

/** Options needed by the renderer. */
export interface BootstrapOptions {
  readonly profile: string
  readonly port: number
  readonly dshHome: string
  readonly dshVersion: string
  readonly pnpmVersion: string
  /** Stop the running service and drop its state before reinstalling. */
  readonly upgrade?: boolean
  /**
   * npm global prefix that owns the remote `dsh` command.
   *
   * Empty means "ask npm": `npm prefix -g` is the only other source. There is
   * deliberately no fallback location — an unwritable prefix must fail loudly
   * instead of installing DSH somewhere the operator will not find it later.
   */
  readonly globalPrefix?: string
  readonly start: StartMode
  readonly agentTarball: string
  /** Remote DSH model endpoint; the local credential proxy URL when proxying. */
  readonly modelBaseUrl?: string
  /** Placeholder key for the local credential proxy; never the real key. */
  readonly modelApiKey?: string
  /**
   * Profile overlay publishing this machine's provider list on the remote.
   *
   * Written beside the agent state and passed to `dsh web` as `--patch`, so the
   * remote offers the providers this machine runs while every request still
   * comes back over the tunnel. Absent leaves the remote's own catalog alone.
   */
  readonly modelRoutes?: string
  /** HTTP(S) proxy used by the remote installer. */
  readonly proxyUrl?: string
  /** Comma-separated proxy bypass list. */
  readonly noProxy?: string
}

export { shellLiteral, shellPath } from './shell.ts'
export { renderSystemdUnit } from './unit.ts'
export type { StartBlockOptions } from './unit.ts'
export {
  globalPrefixPrelude,
  nodePathPrelude,
  pnpmResolutionPrelude,
  renderModelRoutesBlock,
  renderProxyEnvBlock,
} from './prelude.ts'
export { assertConfigSafe, fromOptions, renderBootstrapScript, renderStartBlock } from './script.ts'
