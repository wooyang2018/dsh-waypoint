/**
 * Model-facing tools for remote development.
 *
 * These are deliberately thin wrappers over the same service the Settings
 * page uses. They let an agent add a host, inspect its status, and read remote
 * workspaces/sessions without a UI detour; secrets are never returned.
 *
 * @module dsh-waypoint/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@dsh-waypoint/protocol'
import { AGENT_TOOL_GROUPS, AGENT_TOOL_GROUP_ORDER } from './agent-tools.ts'
import type { RemoteHostsService } from './service.ts'

type JsonObject = Record<string, JsonValue>

const renderJson = (_args: unknown, value: unknown): { type: 'text'; text: string }[] => [
  { type: 'text', text: JSON.stringify(value, null, 2) },
]

/**
 * One tool result: a closed object root holding exactly the declared keys.
 *
 * Every tool here answers with an object rendered as indented JSON, so the
 * envelope is written once. `properties` stays generic rather than a widened
 * record, because the declared shape is also the type each tool's own `execute`
 * is checked against.
 */
const jsonOutput = <const P extends ParameterSchemaSpec>(properties: P) => ({
  schema: { type: 'object' as const, additionalProperties: false as const, properties },
  render: renderJson,
})

/** The five host endpoints all answer with the one view, under `host`. */
const hostResult = jsonOutput({
  host: { type: 'object', additionalProperties: true, required: true },
})

/** Strip class/prototype identity so tool output matches its JSON-schema type. */
function toJsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject
}

/**
 * Host-writing tools that may connect over SSH or provision a remote runtime.
 *
 * `remote_host_auto_provision` is here even though it writes nothing itself: it
 * decides whether every later connect may reinstall that host, so approving it is
 * approving a standing change in what this plugin does to a machine.
 */
const HOST_WRITE_TOOLS = new Set([
  'remote_host_add',
  'remote_host_connect',
  'remote_host_provision',
  'remote_host_restart',
  'remote_host_auto_provision',
])

/**
 * Require an explicit approval before model-facing host writes. These tools can
 * start SSH connections and, in direct-key mode, copy the local model key into
 * the remote service environment.
 */
export function installRemoteToolGuards(ctx: Context): void {
  ctx.effect(() => ctx.on('tools/pre-execute', (exec, next) => {
    if (!HOST_WRITE_TOOLS.has(exec.name)) return next()
    return Promise.resolve({
      kind: 'ask' as const,
      reason: `remote host write: ${exec.name}`,
      displayReason: {
        en: 'Allow this remote-host operation? It may open an SSH connection and copy the local model credential to the remote host.',
        zh: '允许这次远程主机操作吗？它可能通过 SSH 连接，并把本地模型凭据复制到远端主机。',
      },
    })
  }), 'dsh-waypoint: host-write tool approvals')
}

/**
 * Register the remote-development tool family.
 *
 * The Settings card's group switches used to ride a per-registration step-time
 * condition — `register(definition, { when })`. DSH `0.3.0-rc.1` removed that
 * option, so the switch is applied by restricting the calling scope instead:
 * `restrict({ deny })` hides inherited tools, and its disposer lifts exactly that
 * restriction. `apply` runs once at install and again whenever a switch changes,
 * so a flip still takes effect without a plugin reload.
 *
 * One consequence is worth stating rather than hiding: `restrict` refuses an
 * empty filter, so "every group on" uninstalls the restriction instead of
 * installing a permission that allows everything — the absence of a restriction
 * *is* the unfiltered view.
 *
 * @param ctx - Host context owning the tool service.
 * @param service - the host registry whose switches decide visibility.
 * @returns a handle whose `apply` re-reads the switches, and whose `dispose`
 *   removes the restriction and every registration.
 */
export function registerRemoteTools(
  ctx: Context,
  service: RemoteHostsService,
): { apply(): void; dispose(): void } {
  const disposers: (() => void)[] = []
  /** The live restriction, when one is installed. */
  let restricted: (() => void) | undefined

  /** Hide the tools of every switched-off group. */
  const apply = (): void => {
    restricted?.()
    restricted = undefined
    const denied = AGENT_TOOL_GROUP_ORDER.flatMap(group => (
      service.agentToolsEnabled(group) ? [] : [...AGENT_TOOL_GROUPS[group]]
    ))
    if (denied.length === 0) return
    try {
      restricted = ctx.tools.restrict({ deny: denied })
    } catch (error) {
      // A composition whose tool service cannot honour a restriction must not
      // report a switch as applied. Saying so once is what keeps "the switches do
      // nothing" from being a silent state.
      ctx.logger.warn('dsh-waypoint: Agent tool switches are inactive (%s)', String(error))
    }
  }

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_hosts_list',
    description: 'List configured remote development hosts, their SSH destinations, connection phases, and remote host facts. Use this before connecting or listing remote workspaces.',
    parameters: {},
    output: jsonOutput({
      protocolVersion: { type: 'number', required: true },
      hosts: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    }),
    async execute() {
      const state = service.state()
      return { protocolVersion: state.protocolVersion, hosts: state.hosts.map(toJsonObject) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_host_add',
    description: 'Register an SSH host for remote development. The local plugin discovers the remote agent over SSH and opens a loopback SSH tunnel. The token is optional when discovery succeeds; never paste a token into chat unless you control it.',
    parameters: {
      sshTarget: {
        type: 'string',
        required: true,
        description: 'SSH destination such as user@host, host:2222, or ssh://user@host:22.',
      },
      label: { type: 'string', description: 'Display label; defaults to the hostname.' },
      token: { type: 'string', description: 'Optional remote agent bearer token. Prefer discovery.' },
      remoteAgentPort: { type: 'number', description: 'Optional remote agent port when discovery is unavailable.' },
      autoConnect: { type: 'boolean', description: 'Connect immediately. Agent tool calls default to false and require approval.' },
    },
    output: hostResult,
    async execute(args) {
      return { host: toJsonObject(await service.add({ ...args, autoConnect: args.autoConnect ?? false })) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_host_connect',
    description: 'Connect, reconnect, or refresh one registered remote host. Waits for SSH discovery, the tunnel, and the remote agent health check to settle.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Host id returned by remote_hosts_list or remote_host_add.' },
    },
    output: hostResult,
    async execute(args) {
      return { host: toJsonObject(await service.connect(args.hostId)) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_host_provision',
    description: 'Force a fresh remote installation/restart of dsh-waypoint-agent and dsh web, then reconnect. Use this to repair a broken host or update an old agent.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Registered host id.' },
    },
    output: hostResult,
    async execute(args) {
      return { host: toJsonObject(await service.provision(args.hostId)) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_host_auto_provision',
    description: 'Turn automatic install/update of a remote host on or off. Set it to false to hand-maintain that host: the plugin then only reads it, so edits made to its DSH installation (agent presets, patch files) are no longer replaced on the next connect. Disabling installs nothing; enabling re-checks on the next connect.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Registered host id.' },
      enabled: { type: 'boolean', required: true, description: 'false to stop this plugin from writing to the host.' },
    },
    output: hostResult,
    async execute(args) {
      return { host: toJsonObject(await service.setAutoProvision(args.hostId, args.enabled)) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_host_restart',    description: 'Restart the remote DSH service without reinstalling it, preserving installed remote plugins, then reconnect. Works for both systemd and nohup deployments; use remote_host_provision only to change what is installed.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Registered host id.' },
    },
    output: hostResult,
    async execute(args) {
      return { host: toJsonObject(await service.restart(args.hostId)) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_workspaces_list',
    description: 'List workspaces registered on a connected remote DSH host. Use the returned workspaceId with remote_sessions_list.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
    },
    output: jsonOutput({
      workspaces: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    }),
    async execute(args) {
      return { workspaces: (await service.workspaces(args.hostId)).map(toJsonObject) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_workspace_add',
    description: 'Register an existing remote directory as a workspace on a connected remote DSH host. Then create a session in it with remote_session_create.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      path: { type: 'string', required: true, description: 'Absolute remote directory path.' },
      title: { type: 'string', description: 'Optional display title.' },
    },
    output: jsonOutput({
      workspace: { type: 'object', additionalProperties: true, required: true },
    }),
    async execute(args) {
      return { workspace: toJsonObject(await service.createWorkspace(args.hostId, {
        path: args.path,
        ...args.title === undefined ? {} : { title: args.title },
      })) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_sessions_list',
    description: 'List sessions on a connected remote DSH host, optionally scoped to one workspace. Includes live/persisted state and event counts when available.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      workspaceId: { type: 'string', description: 'Optional remote workspace id.' },
    },
    output: jsonOutput({
      sessions: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
    }),
    async execute(args) {
      const { sessions } = await service.sessions(args.hostId, args.workspaceId)
      return { sessions: sessions.map(toJsonObject) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_session_snapshot',
    description: 'Read the newest page of one remote session event log. This is a read-only projection; no tool executes on the remote host.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      sessionId: { type: 'string', required: true, description: 'Remote session id.' },
      limit: { type: 'number', description: 'Maximum events to return (default 500, capped by the agent).' },
    },
    output: jsonOutput({
      snapshot: { type: 'object', additionalProperties: true, required: true },
    }),
    async execute(args) {
      return { snapshot: toJsonObject(await service.snapshot(args.hostId, args.sessionId, args.limit)) }
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_session_create',
    description: 'Create a session on a connected remote DSH host, either in an existing workspace or an explicit remote directory. It runs over the tunnel on the already-connected host, so it uses no new credentials and needs no approval.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      workspaceId: { type: 'string', description: 'Existing remote workspace id.' },
      cwd: { type: 'string', description: 'Remote directory for an ungrouped session; exclusive with workspaceId.' },
      agentPreset: { type: 'string', description: 'Optional remote agent preset.' },
    },
    output: jsonOutput({
      sessionId: { type: 'string', required: true },
      agentPreset: { type: 'string' },
    }),
    async execute(args) {
      return service.createSession(args.hostId, {
        ...args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId },
        ...args.cwd === undefined ? {} : { cwd: args.cwd },
        ...args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset },
      })
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_session_prompt',
    description: 'Send a user prompt to a remote DSH session. The remote model runs on the remote host; the local model key can be proxied through the local credential proxy. It reuses the connected host, so it needs no approval.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      sessionId: { type: 'string', required: true, description: 'Remote session id.' },
      text: { type: 'string', required: true, description: 'Prompt text.' },
      mode: { type: 'string', enum: ['queue', 'steer'], description: 'Delivery mode (default queue).' },
    },
    output: jsonOutput({
      accepted: { type: 'boolean', required: true },
    }),
    async execute(args) {
      return service.promptSession(args.hostId, args.sessionId, args.text, args.mode)
    },
  })))

  disposers.push(ctx.tools.register(defineTool({
    name: 'remote_session_cancel',
    description: 'Cancel the active turn of a remote DSH session.',
    parameters: {
      hostId: { type: 'string', required: true, description: 'Connected remote host id.' },
      sessionId: { type: 'string', required: true, description: 'Remote session id.' },
    },
    output: jsonOutput({
      accepted: { type: 'boolean', required: true },
    }),
    async execute(args) {
      return service.cancelSession(args.hostId, args.sessionId)
    },
  })))

  // The switches were read before every group was registered, so this second pass
  // is what makes the first paint honest for a profile that already has a group
  // switched off.
  apply()

  return {
    apply,
    dispose: () => {
      restricted?.()
      restricted = undefined
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}