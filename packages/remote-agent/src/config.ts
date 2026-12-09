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
   * This used to be a hard-coded ten minutes. That constant borrowed the
   * `unavailable` outcome, whose meaning in DSH is "no answerer was reachable",
   * to express "nobody replied yet" — a different fact, and one DSH never
   * expresses.
   */
  readonly approvalTimeoutMs?: number
  /**
   * Which UIs a bridged approval or question is shown in.
   *
   * - `'both'` (the default) — this bridge claims the request **and** fans it
   *   out to the remote Web UI, so the mirrored card and the remote browser's
   *   card both appear and whichever is answered first wins.
   * - `'local'` — the pre-change behaviour: this bridge claims the request and
   *   the remote browser never sees it. An escape hatch, and the value an
   *   unprobeable Host falls back to.
   *
   * A mirrored Session is a *view* of a conversation running on this Host, so
   * showing the pending decision in both places is the honest arrangement:
   * exactly one of them is the user's, and nothing here can know which. The
   * cost of the old exclusivity was that opening the remote Web UI showed no
   * card at all — the request had already been claimed here.
   */
  readonly dualAnswer?: DualAnswerScope
}

/**
 * Which UIs a bridged interaction reaches.
 *
 * `'local'` reproduces the behaviour this plugin shipped before fan-out, which
 * is why it is also the fallback: a Host whose Gateway cannot be probed keeps
 * the arrangement whose failure mode is known.
 */
export type DualAnswerScope = 'both' | 'local'

/** Every {@link DualAnswerScope}, for runtime validation of untrusted values. */
export const DUAL_ANSWER_SCOPES: readonly DualAnswerScope[] = ['both', 'local']

/** Schema validated by the Cordis Loader. */
export const Config: z<Config> = z.object({
  stateFile: z.string().default(''),
  token: z.string().default(''),
  loopbackOnly: z.boolean().default(true),
  defaultSnapshotEvents: z.number().min(1).max(10_000).default(500),
  maxSnapshotEvents: z.number().min(1).max(10_000).default(2_000),
  heartbeatMs: z.number().min(1_000).max(300_000).default(15_000),
  gitCommand: z.string().default('git'),
  questionTimeoutMs: z.number().min(0).max(86_400_000).default(0),
  terminalIdleTimeoutMs: z.number().min(0).max(86_400_000).default(1_800_000),
  approvalTimeoutMs: z.number().min(0).max(86_400_000).default(0),
  dualAnswer: z.union(['both', 'local'] as const).default('both'),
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
  readonly dualAnswer: DualAnswerScope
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
  const maxSnapshotEvents = config.maxSnapshotEvents ?? 2_000
  const defaultSnapshotEvents = Math.min(config.defaultSnapshotEvents ?? 500, maxSnapshotEvents)
  return {
    stateFile: resolveUserPath(config.stateFile ?? '', resolveDshHome(env)),
    token: (config.token ?? '').trim(),
    loopbackOnly: config.loopbackOnly ?? true,
    defaultSnapshotEvents,
    maxSnapshotEvents,
    heartbeatMs: config.heartbeatMs ?? 15_000,
    gitCommand: normalizeGitCommand(config.gitCommand),
    questionTimeoutMs: config.questionTimeoutMs ?? 0,
    terminalIdleTimeoutMs: config.terminalIdleTimeoutMs ?? 1_800_000,
    approvalTimeoutMs: config.approvalTimeoutMs ?? 0,
    dualAnswer: config.dualAnswer ?? 'both',
  }
}

/** Trim the configured Git executable, falling back to the PATH name. */
function normalizeGitCommand(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  return trimmed === '' ? 'git' : trimmed
}
