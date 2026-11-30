/**
 * The model-facing remote tool family, grouped for the Settings switch.
 *
 * Kept free of Node and DSH imports: the host registers these tools and
 * persists the switches, and the browser Settings card renders the same groups
 * from this one table. Adding a tool to a group here changes the registration
 * gate, the Settings rows, and the test that checks the counts together.
 *
 * @module dsh-waypoint/agent-tools
 */

/** One switchable group on the Agent tools card. */
export type AgentToolGroup = 'hosts' | 'workspaces' | 'sessions'

/** Groups in the order the Settings card shows them. */
export const AGENT_TOOL_GROUP_ORDER = ['hosts', 'workspaces', 'sessions'] as const

/**
 * Model-facing tool names per group.
 *
 * The names are exactly what `ctx.tools.register` receives; a tool that is
 * missing here is never registered with a condition and would stay on when its
 * group is switched off.
 */
export const AGENT_TOOL_GROUPS = {
  hosts: [
    'remote_hosts_list',
    'remote_host_add',
    'remote_host_connect',
    'remote_host_provision',
    'remote_host_auto_provision',
    'remote_host_restart',
  ],
  workspaces: [
    'remote_workspaces_list',
    'remote_workspace_add',
  ],
  sessions: [
    'remote_sessions_list',
    'remote_session_snapshot',
    'remote_session_create',
    'remote_session_prompt',
    'remote_session_cancel',
  ],
} as const

/** Every registered tool name, in group order. */
export const AGENT_TOOL_NAMES = AGENT_TOOL_GROUP_ORDER.flatMap(group => AGENT_TOOL_GROUPS[group])

/** One persisted switch per group. */
export interface AgentToolSettings {
  readonly hosts: boolean
  readonly workspaces: boolean
  readonly sessions: boolean
}

/**
 * Fresh-install state: every group on.
 *
 * A profile that has never written a preference file gets the behaviour the
 * plugin shipped before the card existed, so an upgrade never silently removes
 * a tool the model was already using.
 */
export const AGENT_TOOL_SETTINGS_DEFAULT: AgentToolSettings = {
  hosts: true,
  workspaces: true,
  sessions: true,
}
