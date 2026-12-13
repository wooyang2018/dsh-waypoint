/**
 * Wire types for remote PTY terminals.
 *
 * These are structurally compatible with the DSH terminal-controller frames,
 * but live in the protocol package so the remote agent and local plugin can
 * version them together without importing each other's runtime packages.
 *
 * @module @dsh-waypoint/protocol/terminal
 */

/** One shell candidate offered by the remote agent. */
export interface RemoteTerminalShell {
  readonly path: string
  readonly args: readonly string[]
  readonly name: string
}

/** Current state of one remote terminal. */
export interface RemoteTerminalInfo {
  readonly id: string
  readonly title: string
  readonly shell: RemoteTerminalShell
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly state: 'running' | 'exited' | 'failed'
  readonly exitCode: number | null
  /**
   * Why this terminal was closed, when this plugin closed it.
   *
   * `state: 'exited'` with `exitCode: null` is also what a process that ended
   * without a code looks like, so the closing reason rides here instead of in a
   * fourth `state` value: `RemoteTerminalFrame` structurally mirrors the Host's
   * own `TerminalFrame`, and a state the Host's union does not know would be an
   * invented value in a foreign type. Optional in both directions — an agent
   * that predates it sends none, and a client that predates it ignores one.
   */
  readonly reason?: 'closed' | 'idle'
}

/** Request to allocate one remote PTY. */
export interface RemoteTerminalCreateRequest {
  readonly id?: string
  readonly cwd: string
  readonly title?: string
  readonly shellPath?: string
  readonly cols?: number
  readonly rows?: number
}

/** Input/resize command for one remote PTY. */
export type RemoteTerminalInput = {
  readonly type: 'write'
  readonly data: string
} | {
  readonly type: 'resize'
  readonly cols: number
  readonly rows: number
}

/** One attachment frame. Mirrors DSH `TerminalFrame` structurally. */
export type RemoteTerminalFrame = {
  readonly type: 'snapshot'
  readonly sequence: number
  readonly screen: string
  readonly info: RemoteTerminalInfo
  readonly writable: boolean
} | {
  readonly type: 'output'
  readonly sequence: number
  readonly data: string
} | {
  readonly type: 'state'
  readonly info: RemoteTerminalInfo
  readonly writable: boolean
}

/** Result of listing remote terminals. */
export interface RemoteTerminalListResult {
  readonly terminals: readonly RemoteTerminalInfo[]
}

/**
 * Largest terminal width, in columns, either end will honour.
 *
 * Both sides clamp to it: the agent on create and on resize, and the adapter when
 * it reports a mirrored terminal's `environment()`. It lives here because those are
 * one rule, not two numbers that happen to be equal — raising it on one side alone
 * leaves a terminal that the agent quietly narrows after the UI has already laid
 * out for the wider screen.
 */
export const AGENT_TERMINAL_MAX_COLS = 240

/**
 * Largest terminal height, in rows.
 *
 * The pair to {@link AGENT_TERMINAL_MAX_COLS}, with the same rule and the same
 * reason for living here.
 */
export const AGENT_TERMINAL_MAX_ROWS = 80
