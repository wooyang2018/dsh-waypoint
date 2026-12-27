/**
 * Where a connection attempt goes after discovery, as a pure decision.
 *
 * Discovery reports what the host answered (`live`, `not-running`, `absent`,
 * `unreadable`); this module turns that plus the host's configuration into one
 * of five actions. Keeping the table pure means every caller — the connect
 * path, the slow probe, and the recheck after an install or restart — asks the
 * same question and cannot drift into treating one fact as another.
 *
 * @module dsh-waypoint/endpoint-policy
 */

import type { RemoteStartMode } from './config.ts'
import type { DiscoveryResult } from './ssh/probe.ts'

/** Inputs for one endpoint recovery decision. */
export interface EndpointRecoveryInput {
  readonly discovery: DiscoveryResult
  readonly autoProvision: boolean
  readonly startMode: RemoteStartMode
  readonly installBlocked: boolean
  /** The Forge ensure already used this cycle's only automatic restart. */
  readonly forgeRestartSpent?: boolean
  readonly cachedPort: number | null
  readonly cachedToken: string | null
}

/** Error codes the recovery table itself can choose. */
export type RecoveryFailureCode = 'agent/unavailable' | 'agent/not-running' | 'agent/state-unreadable'

/** What the connect path should do next. */
export type RecoveryPlan =
  | { readonly kind: 'use-live'; readonly port: number; readonly token: string }
  | { readonly kind: 'install' }
  | { readonly kind: 'restart' }
  | {
    readonly kind: 'use-cache'
    readonly port: number
    readonly token: string
    readonly warning: string
  }
  | {
    readonly kind: 'fail'
    readonly code: RecoveryFailureCode
    readonly reason: string
    readonly message: string
    readonly details: Readonly<Record<string, unknown>>
  }

function cachedEndpoint(input: {
  readonly cachedPort: number | null
  readonly cachedToken: string | null
}): { readonly port: number; readonly token: string } | undefined {
  const { cachedPort, cachedToken } = input
  if (typeof cachedPort !== 'number' || !Number.isInteger(cachedPort) || cachedPort <= 0) return undefined
  if (typeof cachedToken !== 'string' || cachedToken === '') return undefined
  return { port: cachedPort, token: cachedToken }
}

/**
 * Planned recovery for a discovery result.
 *
 * - `live` uses the discovered endpoint.
 * - `absent` installs only when provisioning is allowed and not blocked.
 * - `not-running` restarts only when provisioning is allowed and a start mode
 *   other than `none` is configured; `none` never runs the restart script (it
 *   clears the state file and starts nothing).
 * - `unreadable` falls back to a cached endpoint when one exists.
 */
export function planEndpointRecovery(input: EndpointRecoveryInput): RecoveryPlan {
  const { discovery } = input
  switch (discovery.kind) {
    case 'live':
      return { kind: 'use-live', port: discovery.state.port, token: discovery.state.token }
    case 'not-running': {
      if (input.autoProvision && input.startMode !== 'none' && input.forgeRestartSpent === true) {
        return {
          kind: 'fail',
          code: 'agent/not-running',
          reason: 'forge-restart-spent',
          message: 'remote DSH is not running after this connection cycle already used its one automatic Forge restart; reconnect to try again',
          details: { reason: 'forge-restart-spent' },
        }
      }
      if (input.autoProvision && input.startMode !== 'none') return { kind: 'restart' }
      const reason = input.autoProvision ? 'start-mode-none' : 'auto-provision-off'
      const message = input.autoProvision
        ? `remote DSH is installed but not running (${discovery.reason}); remoteStart is none, so start dsh web on the host`
        : `remote DSH is installed but not running (${discovery.reason}); automatic provisioning is off for this host`
      return {
        kind: 'fail',
        code: 'agent/not-running',
        reason,
        message,
        details: { reason, discoveryReason: discovery.reason, pid: discovery.state.pid },
      }
    }
    case 'absent': {
      if (input.autoProvision && input.startMode !== 'none' && input.forgeRestartSpent === true) {
        return {
          kind: 'fail',
          code: 'agent/unavailable',
          reason: 'forge-restart-spent',
          message: 'remote DSH is not available after this connection cycle already used its one automatic Forge restart; reconnect to try again',
          details: { reason: 'forge-restart-spent' },
        }
      }
      if (!input.autoProvision) {
        return {
          kind: 'fail',
          code: 'agent/unavailable',
          reason: 'auto-provision-off',
          message: 'remote agent state file was not found; automatic provisioning is off for this host',
          details: { reason: 'auto-provision-off' },
        }
      }
      if (input.installBlocked) {
        return {
          kind: 'fail',
          code: 'agent/unavailable',
          reason: 'install-blocked',
          message: 'provisioning is blocked for this host until it is reinstalled',
          details: { reason: 'install-blocked' },
        }
      }
      return { kind: 'install' }
    }
    case 'unreadable': {
      const cached = cachedEndpoint(input)
      if (cached !== undefined) {
        return {
          kind: 'use-cache',
          ...cached,
          warning: `discovery for host failed; using cached port ${String(cached.port)}: ${discovery.reason}`,
        }
      }
      return {
        kind: 'fail',
        code: 'agent/state-unreadable',
        reason: 'unreadable',
        message: discovery.reason,
        details: { reason: 'unreadable' },
      }
    }
  }
}

/**
 * Whether a slow probe that observed a host-answered discovery should attempt
 * a full connect. `live` always; `absent`/`not-running` only when the plugin is
 * allowed to start something and the start mode permits it; `unreadable` waits
 * for the next probe.
 */
export function planSlowProbe(
  discovery: DiscoveryResult,
  options: { readonly autoProvision: boolean; readonly startMode: RemoteStartMode },
): 'connect' | 'wait' {
  if (discovery.kind === 'live') return 'connect'
  if (!options.autoProvision) return 'wait'
  // With `remoteStart: none` nothing starts automatically: a state file is
  // absent until the operator starts the process, and connecting on `absent`
  // would reinstall on every probe. Only a live listener is worth connecting.
  if (options.startMode === 'none') return 'wait'
  if (discovery.kind === 'absent') return 'connect'
  if (discovery.kind === 'not-running') return 'connect'
  return 'wait'
}
