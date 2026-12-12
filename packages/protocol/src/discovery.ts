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

/**
 * Minimum accepted bearer-token length.
 *
 * Lives here rather than in the agent's `auth.ts` because **both ends enforce it**:
 * the agent refuses a shorter token at every request, and the local plugin refuses
 * to register one. It was a literal `16` in the local host-validation path and a
 * named constant in the agent, which is the shape where one side is raised and the
 * other keeps accepting a token the first side now rejects.
 *
 * The value is a floor, not a policy: generated tokens are 64 hex characters, and
 * this only stops an operator from pasting something too short to be worth a
 * bearer check.
 */
export const MIN_TOKEN_LENGTH = 16

/** Whether a bearer token clears {@link MIN_TOKEN_LENGTH}. */
export function isTokenLengthAcceptable(token: string): boolean {
  return token.trim().length >= MIN_TOKEN_LENGTH
}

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
