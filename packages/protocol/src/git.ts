/**
 * Wire types for the Git command bridge.
 *
 * The remote agent runs Git so the local Host's Forge panel, worktree service and
 * change recorder can inspect a mirrored workspace's checkout. This is deliberately
 * NOT a general remote exec: the agent accepts a fixed allow list of subcommands and
 * rejects anything else by name.
 *
 * The allow list is not a privilege boundary, and it is deliberately permissive —
 * it is read-only plumbing plus the few write commands worktree creation and the
 * change recorder need (`add`, `reset`, `worktree`). The reasoning lives in
 * `remote-agent/src/git.ts`; this file only has to agree with it.
 *
 * The shape mirrors the Host's `SubprocessSpawnSpec` just enough for the
 * caller to be a drop-in replacement: collected stdout/stderr, an exit code,
 * and a truncation flag that the caller maps onto the `SubprocessHandle`
 * contract's `lossy` read.
 *
 * @module @dsh-waypoint/protocol/git
 */

/**
 * Largest number of bytes the agent collects from one output stream.
 *
 * `stdout` and `stderr` are each cut here and the result says so with
 * `truncated`. The local adapter reads the same number as the default
 * `maxBytes` of the handle it builds, so the caller's default is exactly what
 * the agent can send instead of asking for more than exists.
 */
export const AGENT_STREAM_BYTES = 8 * 1024 * 1024

/** One Git invocation in the remote host's execution world. */
export interface RemoteGitRequest {
  /** Absolute directory the command runs in. */
  readonly cwd: string
  /**
   * Complete argv without the executable.
   *
   * `args[0]` is *usually* the subcommand, but not always: the Host's `gitIn()`
   * prepends `--no-optional-locks` and `-c …` settings, and the worktree service
   * passes `--work-tree`. The agent parses past those global options and forwards
   * them, so a caller must not read the subcommand from position 0.
   */
  readonly args: readonly string[]
  /**
   * Environment entries to overlay.
   *
   * Forwarded whole, minus the client-local keys the agent strips — `HOME`, `PATH`,
   * `PATHEXT`, `SYSTEMROOT`, `TEMP`, `TMP`, `TMPDIR`, `USERPROFILE`, `WINDIR` —
   * because those describe *this* machine. Everything else survives, including
   * `GIT_CONFIG_*` and `LC_ALL`.
   */
  readonly env?: Readonly<Record<string, string>>
  /** Milliseconds the command may run; the agent clamps it to its own bounds. */
  readonly timeoutMs?: number
}

/** Outcome of one remote Git invocation. */
export interface RemoteGitResult {
  /** Standard output, truncated to the agent's byte cap. */
  readonly stdout: string
  /** Standard error, truncated to the agent's byte cap. */
  readonly stderr: string
  /** Exit code, or null when the command died from a signal or was terminated. */
  readonly exitCode: number | null
  /** True when either stream exceeded its cap and lost bytes. */
  readonly truncated: boolean
  /**
   * Present and `true` only when the agent's own deadline killed the child.
   *
   * Optional on purpose: `exitCode: null` already means "ended without a code",
   * and a caller cannot tell a deadline kill from a cancelled request without
   * this bit. An agent that predates it omits the field, an older client ignores
   * it, and both then read the result exactly as they did before — the field is
   * a strictly additive diagnosis, never a required one.
   */
  readonly timedOut?: true
}
