/**
 * Wire types for remote terminals served by the remote DSH terminal controller.
 *
 * These structurally mirror DSH `TerminalFrame` / `WebTerminalInfo` and the
 * sibling request/result types, but live in the protocol package so the remote
 * agent and local plugin can version them together without importing each
 * other's runtime packages. The remote agent is a proxy: `ack`, `inputWindow`,
 * the serialized `snapshot.screen` and writer ownership are produced by the
 * native controller and must cross unchanged.
 *
 * @module @dsh-waypoint/protocol/terminal
 */

/** One shell candidate offered by the remote DSH instance. */
export interface RemoteTerminalShell {
  readonly path: string
  readonly args: readonly string[]
  readonly name: string
}

/** Who created a terminal or currently owns its input. */
export type RemoteTerminalParty = 'user' | 'agent'

/** Sandbox mode an Agent terminal started under. */
export type RemoteTerminalSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Current state of one remote terminal (`WebTerminalInfo`). */
export interface RemoteTerminalInfo {
  readonly id: string
  readonly title: string
  readonly shell: RemoteTerminalShell
  /** Initial working directory; shell directory changes do not update this field. */
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly state: 'running' | 'exited' | 'failed'
  readonly exitCode: number | null
  readonly error?: string
  /** Party that created the terminal. */
  readonly origin: RemoteTerminalParty
  /** Input owner; a user's first typed input takes an Agent terminal over. */
  readonly control: RemoteTerminalParty
  /** True once the Agent that opened the terminal gave it up. */
  readonly agentReleased?: boolean
  readonly sandboxMode?: RemoteTerminalSandboxMode
}

/** Request to allocate one terminal through the remote native controller. */
export interface RemoteTerminalCreateRequest {
  readonly id: string
  readonly cols: number
  readonly rows: number
  readonly shellPath?: string
}

/** One input/resize command addressed to an attachment's consecutive sequence. */
export type RemoteTerminalInput = {
  readonly type: 'write'
  readonly sequence: number
  readonly data: string
  readonly typed?: boolean
} | {
  readonly type: 'resize'
  readonly sequence: number
  readonly cols: number
  readonly rows: number
}

/** Commands forwarded together; order and each command's sequence are preserved. */
export interface RemoteTerminalInputBatch {
  readonly commands: readonly RemoteTerminalInput[]
}

/** Carrier capacity advertised to the browser's terminal view. */
export interface RemoteTerminalInputWindow {
  readonly maxBytes: number
  readonly frameOverheadBytes: number
}

/** One attachment frame. Mirrors DSH `TerminalFrame` structurally. */
export type RemoteTerminalFrame = {
  readonly type: 'snapshot'
  readonly sequence: number
  readonly screen: string
  readonly info: RemoteTerminalInfo
  readonly writable: boolean
  readonly inputWindow?: RemoteTerminalInputWindow
} | {
  readonly type: 'output'
  readonly sequence: number
  readonly data: string
} | {
  readonly type: 'state'
  readonly info: RemoteTerminalInfo
  readonly writable: boolean
} | {
  readonly type: 'ack'
  readonly sequence: number
  readonly refusal?: 'read-only' | 'not-running'
}

/** Result of listing one Session's retained terminals. */
export interface RemoteTerminalListResult {
  readonly terminals: readonly RemoteTerminalInfo[]
}

/** Current Session directory and native terminal limits. */
export interface RemoteTerminalEnvironment {
  readonly cwd: string
  readonly maxInputBytes: number
  readonly maxBufferedBytes: number
  readonly maxCols: number
  readonly maxRows: number
  readonly scrollback: number
}

/** Acknowledges one physical window hold without taking screen or input control. */
export interface RemoteTerminalRetentionFrame {
  readonly type: 'retained'
}

/** Newest-relative rendered-screen request. */
export interface RemoteTerminalScreenRequest {
  readonly offset: number
  readonly count: number
  readonly maxBytes: number
}

/** Rendered screen text as applied so far. */
export interface RemoteTerminalScreenPage {
  readonly text: string
  readonly totalLines: number
  readonly lineBegin: number
  readonly lineEnd: number
  readonly truncated: boolean
}

/** Native shell activity observation. */
export type RemoteTerminalActivity = 'idle' | 'busy' | 'unknown'

/** Result of reading one terminal's activity. */
export interface RemoteTerminalActivityResult {
  readonly activity: RemoteTerminalActivity
}

/** Result of returning input control of an Agent terminal to its Agent. */
export type RemoteTerminalHandBackOutcome = 'returned' | 'needs-confirmation' | 'unavailable'

/** Result of a hand-back request. */
export interface RemoteTerminalHandBackResult {
  readonly outcome: RemoteTerminalHandBackOutcome
}

/** Default native limits of DSH 0.3.0-rc.5, used only before a host reports its own. */
export const NATIVE_TERMINAL_DEFAULT_LIMITS = {
  maxInputBytes: 64 * 1024,
  maxBufferedBytes: 2 * 1024 * 1024,
  maxCols: 500,
  maxRows: 200,
  scrollback: 1000,
} as const
