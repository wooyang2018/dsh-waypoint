/**
 * Programmatic installer surface.
 *
 * @module @dsh-waypoint/installer
 */

export { main } from './cli.ts'
export {
  commandDiscover,
  commandDoctor,
  commandInstall,
  commandPack,
  commandPlan,
  commandTunnel,
  discoverState,
  packAgent,
} from './commands.ts'
export {
  BOOTSTRAP_EXIT_CODES,
  EXIT,
  InstallerError,
  describeBootstrapExit,
  installerErrorForExit,
} from './errors.ts'
export type { BootstrapExitCode, InstallerErrorCode } from './errors.ts'
export {
  fromOptions,
  globalPrefixPrelude,
  nodePathPrelude,
  PLUGIN_ADD_TIMEOUT_SECONDS,
  PROFILE_LOCK_WAIT_SECONDS,
  renderBootstrapScript,
  renderProfileLockGuard,
  renderSystemdUnit,
  shellLiteral,
  shellPath,
  STALE_LOCK_CPU_SAMPLE_SECONDS,
  STALE_LOCK_MINUTES,
  STALE_LOCK_TERM_GRACE_SECONDS,
} from './bootstrap.ts'
export type { ProfileLockGuardOptions } from './bootstrap.ts'
export {
  NVM_VERSION,
  NodeProvisionError,
  parseNodeProbe,
  renderNodeInstallScript,
  renderNodeProbeScript,
} from './node.ts'
export type { NodeProvisionCode, RemoteNodeStatus } from './node.ts'
export { installNodeByTarget, installRemoteNode, probeNodeByTarget, probeRemoteNode } from './node-remote.ts'
export type { NodeInstallResult } from './node-remote.ts'
export { MINIMUM_NODE_VERSION, minimumNodeCheckScript, nodeVersionSatisfied } from './node-runtime.ts'
export { HELP, parseArgs, parseGlobalPrefix, resolveScpBinary, UsageError } from './options.ts'
export type { Command, InstallerOptions, StartMode } from './options.ts'
export { npmInvocation } from './npm.ts'
export type { ToolInvocation } from './npm.ts'
export {
  assertSftpAvailable,
  lastOutputLine,
  parseTarget,
  remoteTransferPath,
  runRemote,
  scpArgs,
  SftpUnavailableError,
  sshBaseArgs,
  SshTargetError,
  uploadFile,
} from './ssh.ts'
export type { ParsedTarget, ScpOptions, SshOptions } from './ssh.ts'
export { provisionRemoteAgent } from './provision.ts'
export type { ProvisionRemoteOptions, ProvisionRemoteResult } from './provision.ts'
export { renderRestartScript, restartRemoteAgent } from './restart.ts'
export type { RestartRemoteOptions, RestartRemoteResult, RestartScriptOptions } from './restart.ts'
