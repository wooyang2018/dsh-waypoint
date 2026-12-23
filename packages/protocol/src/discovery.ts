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

/**
 * Whether a discovery state describes a running listener.
 *
 * This is a *shape* check, not a liveness proof: it can say "the file describes a
 * listener" but never "that listener is still there". A process killed by a
 * signal gets no chance to rewrite its state, so `agent.json` keeps the port and
 * pid of a process that no longer exists — measured on a real host, where a
 * SIGKILLed `dsh web` left `port: 40023, pid: 749387, stoppedAt: undefined` and
 * every caller that trusted this predicate spent its reconnect budget dialing a
 * dead port.
 *
 * A caller that can ask the host must therefore combine this with
 * {@link isAgentReachable} and the pid liveness the probe reports; `discoverAgent`
 * does, and `agent/stopped` is what it reports when the pid is gone.
 *
 * @param state - the parsed state file.
 * @returns true when the document names a port and carries no stop note.
 */
export function isAgentLive(state: AgentDiscoveryState): boolean {
  return state.port !== null && state.stoppedAt === undefined
}

/**
 * Whether the process a state file names is still running.
 *
 * Separate from {@link isAgentLive} on purpose, and deliberately not folded into
 * it: this package cannot inspect another machine's processes, so the answer has
 * to come from the probe that runs on the host. Keeping them apart means a reader
 * cannot mistake the shape check for a liveness proof.
 *
 * @param state - the parsed state file.
 * @param alive - the pid's liveness, as the host reported it.
 * @returns true when the file describes a listener and its owner still exists.
 */
export function isAgentReachable(state: AgentDiscoveryState, alive: boolean): boolean {
  return isAgentLive(state) && alive
}
