/**
 * Discovery document written by a running remote agent.
 *
 * This is the one file the local plugin reads over SSH before it opens a
 * tunnel. It is intentionally small and contains only the token, the live
 * loopback port, and liveness metadata.
 *
 * @module @dsh-waypoint/protocol/discovery
 */

/** Current discovery-state schema version. */
export const DISCOVERY_STATE_VERSION = 1

/** One running agent's discovery state. */
export interface AgentDiscoveryState {
  readonly version: number
  readonly token: string
  readonly port: number | null
  readonly pid: number
  readonly startedAt: string
  readonly updatedAt: string
  readonly agentVersion: string
  readonly dshVersion: string
  readonly url: string | null
  readonly stoppedAt?: string
}

/** Whether a discovery state describes a running listener. */
export function isAgentLive(state: AgentDiscoveryState): boolean {
  return state.port !== null && state.stoppedAt === undefined
}
