/**
 * Agent configuration and path resolution.
 *
 * The agent's only durable artifact is a private JSON state file containing
 * the bearer token, the live port, and liveness metadata. The local plugin
 * discovers it over SSH before opening the tunnel.
 *
 * @module dsh-waypoint-agent/config
 */

import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'

/** User-facing plugin config (all fields optional in the patch layer). */
export interface Config {
  /** State file path; empty means `$DSH_HOME/waypoint-agent/agent.json`. */
  readonly stateFile?: string
  /** Fixed bearer token; empty means reuse or mint. */
  readonly token?: string
  /** Reject requests whose peer is not loopback. */
  readonly loopbackOnly?: boolean
  /** Events returned by a snapshot when the caller does not ask for a size. */
  readonly defaultSnapshotEvents?: number
  /** Hard cap on a snapshot request. */
  readonly maxSnapshotEvents?: number
  /** SSE heartbeat interval. */
  readonly heartbeatMs?: number
  /**
   * Git executable the read-only Git bridge runs, resolved in this host's
   * execution world. A bare name is looked up on the agent's PATH.
   */
  readonly gitCommand?: string
  /**
   * How long a bridged `ask_user_question` waits for the local UI. `0` — the
   * default — waits indefinitely.
   *
   * Indefinite is deliberately the default because it is what DSH itself does:
   * the blocking `ask_user_question` tool is an `await` on the answerer waterfall
   * with no timer anywhere in `dsh-user-questions`, and `dsh-user-approval` has
   * none either. Adding a clock would make this bridge the only part of the
   * system that decides a human has taken too long, and the answer it produces
   * at that point is not an answer at all.
   *
   * A deployment that wants a guardrail can set one; when it expires the tool
   * fails with `ASK_UNANSWERED`, a code distinct from cancellation, so the model
   * can tell "nobody replied in time" from "the user withdrew the question".
   */
  readonly questionTimeoutMs?: number
  /**
   * How long a remote terminal may sit without client input before it closes.
   * `0` disables the timeout. Only input resets the clock: an output-only stream
   * (a `tail -f`, a verbose build) must not keep a dormant shell alive forever,
   * and pressing Enter is the one thing a person can do to keep it.
   */
  readonly terminalIdleTimeoutMs?: number
  /**
   * How long a bridged approval waits before answering `unavailable`. `0` — the
   * default — waits indefinitely, matching `dsh-user-approval`.
   *
   * It is configurable rather than a constant, and the value must not borrow the
   * `unavailable` outcome: that means "no answerer was reachable" in DSH, which is
   * a different fact from "nobody replied yet", and one DSH never expresses.
   */
  readonly approvalTimeoutMs?: number
}

/** Defaults the loader schema and `resolveConfig` must agree on. */
export const CONFIG_DEFAULTS = {
  stateFile: '',
  token: '',
  loopbackOnly: true,
  defaultSnapshotEvents: 500,
  maxSnapshotEvents: 2_000,
  heartbeatMs: 15_000,
  gitCommand: 'git',
  questionTimeoutMs: 0,
  terminalIdleTimeoutMs: 1_800_000,
  approvalTimeoutMs: 0,
} as const

/** Numeric keys whose values are bounded; one authority for schema and resolveConfig. */
type NumericConfigKey =
  | 'defaultSnapshotEvents'
  | 'maxSnapshotEvents'
  | 'heartbeatMs'
  | 'questionTimeoutMs'
  | 'terminalIdleTimeoutMs'
  | 'approvalTimeoutMs'

/** Inclusive numeric ranges shared by the loader schema and `resolveConfig`. */
export const CONFIG_BOUNDS = {
  defaultSnapshotEvents: { min: 1, max: 10_000 },
  maxSnapshotEvents: { min: 1, max: 10_000 },
  heartbeatMs: { min: 1_000, max: 300_000 },
  questionTimeoutMs: { min: 0, max: 86_400_000 },
  terminalIdleTimeoutMs: { min: 0, max: 86_400_000 },
  approvalTimeoutMs: { min: 0, max: 86_400_000 },
} as const satisfies Record<NumericConfigKey, { readonly min: number; readonly max: number }>

/** Schema validated by the Cordis Loader. */
export const Config: z<Config> = z.object({
  stateFile: z.string().default(CONFIG_DEFAULTS.stateFile),
  token: z.string().default(CONFIG_DEFAULTS.token),
  loopbackOnly: z.boolean().default(CONFIG_DEFAULTS.loopbackOnly),
  defaultSnapshotEvents: z.number()
    .min(CONFIG_BOUNDS.defaultSnapshotEvents.min)
    .max(CONFIG_BOUNDS.defaultSnapshotEvents.max)
    .default(CONFIG_DEFAULTS.defaultSnapshotEvents),
  maxSnapshotEvents: z.number()
    .min(CONFIG_BOUNDS.maxSnapshotEvents.min)
    .max(CONFIG_BOUNDS.maxSnapshotEvents.max)
    .default(CONFIG_DEFAULTS.maxSnapshotEvents),
  heartbeatMs: z.number()
    .min(CONFIG_BOUNDS.heartbeatMs.min)
    .max(CONFIG_BOUNDS.heartbeatMs.max)
    .default(CONFIG_DEFAULTS.heartbeatMs),
  gitCommand: z.string().default(CONFIG_DEFAULTS.gitCommand),
  questionTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.questionTimeoutMs.min)
    .max(CONFIG_BOUNDS.questionTimeoutMs.max)
    .default(CONFIG_DEFAULTS.questionTimeoutMs),
  terminalIdleTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.terminalIdleTimeoutMs.min)
    .max(CONFIG_BOUNDS.terminalIdleTimeoutMs.max)
    .default(CONFIG_DEFAULTS.terminalIdleTimeoutMs),
  approvalTimeoutMs: z.number()
    .min(CONFIG_BOUNDS.approvalTimeoutMs.min)
    .max(CONFIG_BOUNDS.approvalTimeoutMs.max)
    .default(CONFIG_DEFAULTS.approvalTimeoutMs),
})

/** Config with every default materialized. */
export interface ResolvedConfig {
  readonly stateFile: string
  readonly token: string
  readonly loopbackOnly: boolean
  readonly defaultSnapshotEvents: number
  readonly maxSnapshotEvents: number
  readonly heartbeatMs: number
  readonly gitCommand: string
  readonly questionTimeoutMs: number
  readonly terminalIdleTimeoutMs: number
  readonly approvalTimeoutMs: number
}

/** DSH home: explicit `$DSH_HOME`, otherwise `~/.dsh`. */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME
  if (configured !== undefined && configured.trim() !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/**
 * Expand a leading `~` and resolve relative paths against the DSH home.
 *
 * Anchored at `DSH_HOME`, not the user's home: every caller names a DSH path
 * (the agent state file, a profile-relative location). A path a person typed goes
 * through `files.ts`'s `expand` instead, which uses the real home.
 */
export function resolveUserPath(path: string, home = resolveDshHome()): string {
  const trimmed = path.trim()
  if (trimmed === '') return join(home, 'waypoint-agent', 'agent.json')
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return isAbsolute(trimmed) ? trimmed : resolve(home, trimmed)
}

/** Directory that owns the state file. */
export function stateDirectory(stateFile: string): string {
  return dirname(stateFile)
}

/** Materialize defaults and resolve the state file. */
export function resolveConfig(config: Config = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  const maxSnapshotEvents = boundedNumber('maxSnapshotEvents', config.maxSnapshotEvents, CONFIG_DEFAULTS.maxSnapshotEvents)
  const defaultSnapshotEvents = Math.min(
    boundedNumber('defaultSnapshotEvents', config.defaultSnapshotEvents, CONFIG_DEFAULTS.defaultSnapshotEvents),
    maxSnapshotEvents,
  )
  return {
    stateFile: resolveUserPath(config.stateFile ?? CONFIG_DEFAULTS.stateFile, resolveDshHome(env)),
    token: (config.token ?? CONFIG_DEFAULTS.token).trim(),
    loopbackOnly: config.loopbackOnly ?? CONFIG_DEFAULTS.loopbackOnly,
    defaultSnapshotEvents,
    maxSnapshotEvents,
    heartbeatMs: boundedNumber('heartbeatMs', config.heartbeatMs, CONFIG_DEFAULTS.heartbeatMs),
    gitCommand: normalizeGitCommand(config.gitCommand ?? CONFIG_DEFAULTS.gitCommand),
    questionTimeoutMs: boundedNumber(
      'questionTimeoutMs',
      config.questionTimeoutMs,
      CONFIG_DEFAULTS.questionTimeoutMs,
    ),
    terminalIdleTimeoutMs: boundedNumber(
      'terminalIdleTimeoutMs',
      config.terminalIdleTimeoutMs,
      CONFIG_DEFAULTS.terminalIdleTimeoutMs,
    ),
    approvalTimeoutMs: boundedNumber(
      'approvalTimeoutMs',
      config.approvalTimeoutMs,
      CONFIG_DEFAULTS.approvalTimeoutMs,
    ),
  }
}

/** Trim the configured Git executable, falling back to the PATH name. */
function normalizeGitCommand(value: string): string {
  const trimmed = value.trim()
  return trimmed === '' ? CONFIG_DEFAULTS.gitCommand : trimmed
}

/** Validate one numeric option against the same bounds its schema entry uses. */
function boundedNumber(key: NumericConfigKey, value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const { min, max } = CONFIG_BOUNDS[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`invalid ${key}: ${String(value)} (expected a number between ${min} and ${max})`)
  }
  return value
}
