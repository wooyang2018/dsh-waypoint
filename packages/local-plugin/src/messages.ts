/**
 * Host-safe status and error message codes.
 *
 * The host process must not send user-facing prose: the locale lives in the
 * browser client and is selected by the user's DSH settings. Host code emits
 * stable codes; the client owns every translation.
 *
 * @module dsh-waypoint/messages
 */

/** Stable progress/status codes rendered by the Settings page. */
export const HOST_DETAILS = [
  'discovering',
  'installing',
  'connecting',
  'reprovisioning',
  'restarting',
  'dshUpdating',
  'autoProvisioning',
  'retrying',
  'reconnecting',
  /**
   * Automatic reconnects stopped after the window, and a slow probe is still
   * watching. The card needs this to say "nothing is retrying, but the host is
   * not being abandoned either" — without it the row fell through to no progress
   * text at all and read as a host nobody was looking at.
   */
  'waiting',
  'preparing',
  'proxyPreparing',
  'proxy',
  'uploadingAgent',
  'uploaded',
  'nodeReady',
  'pnpmInstalling',
  'dshInstalling',
  'agentInstalling',
  'webStarting',
  'waitingState',
  'waitingAgent',
  'agentReady',
  'installed',
  'waitingWeb',
  'stillWaiting',
  'readingState',
  'tunnel',
  'checkingAgent',
  'reconcilingModel',
] as const

export type HostDetail = (typeof HOST_DETAILS)[number]

/** User-facing error keys understood by both host and client. */
export const UI_TEXT_KEYS = [
  'error.requestInvalid',
  'error.hostInvalid',
  'error.hostDuplicate',
  'error.hostNotFound',
  'error.hostNotConnected',
  'error.hostConnectFailed',
  'error.sshProbeFailed',
  'error.sshTunnelFailed',
  'error.agentUnavailable',
  'error.agentNotRunning',
  'error.agentStateUnreadable',
  'error.modelKeyMissing',
  'error.agentOutdated',
  'error.mirrorCommandStillRunning',
  'error.remoteTerminalUnavailable',
  'error.mirrorDisabled',
  'error.workspaceRenameUnsupported',
  'error.workspaceRenameFailed',
  'error.workspaceDeleteUnsupported',
  'error.agentError',
  'error.webLaunchUnavailable',
  'error.directoryUnreadable',
  'error.workspaceNotADirectory',
  'error.workspaceDirectoryUnwritable',
  'error.sshConfigUnreadable',
  'error.portInvalid',
  'error.portForwardingDisabled',
  'error.portForwardFailed',
  'error.remoteTerminalDisabled',
  'error.localModelCredentialsDisabled',
  'error.workspaceRemoved',
  'error.remoteUnarchiveFailed',
  'error.remoteArchiveFailed',
  'error.remoteArchiveUnsupported',
  'error.mirrorAttachmentUnsupported',
  'error.mirrorAttachmentServiceUnavailable',
  'error.mirrorImageMediaTypeMissing',
  'error.mirrorPromptEmpty',
  'error.mirrorAttachmentNotStaged',
  'error.mirrorAttachmentTooLarge',
  'error.mirrorLocalPathUnavailable',
  'error.mirrorLocalPathIsDirectory',
  'error.mirrorPromptTooLarge',
  'error.mirrorPromptFailed',
  'error.modelSelectionFailed',
  'error.mirrorPermissionPresetFailed',
  'error.mirrorDraftTitleFailed',
  'error.mirrorUnsupported',
  'error.mirrorJobKillUnsupported',
  'error.mirrorUnclassifiedOperation',
  'error.mirrorSubagentControlUnsupported',
  'error.mirrorAgentPresetRefused',
  'error.mirrorAgentPresetUnsupported',
  'error.mirrorExportUnsupported',
  'error.mirrorTimelineUnsupported',
  'error.mirrorTimelineDraft',
  'error.mirrorOpenInAppRemotePath',
  'error.mirrorForkFailed',
  'error.subagentReleaseUnconfirmed',
  'error.subagentModelUnconfirmed',
  'error.subagentModelUnavailable',
  'error.subagentModelSelectionUnavailable',
  'error.mirrorSubagentInterruptFailed',
  'error.mirrorSubagentContinuationEmpty',
  'error.agentVersionMismatch',
  'error.agentStartTimeout',
  'error.agentInstallFailed',
  'error.agentInstallNodeMissing',
  'error.agentInstallNodeOutdated',
  'error.agentInstallNoNpm',
  'error.agentInstallProfileLocked',
  'error.agentRuntimeMissing',
  'error.nodeUnsupported',
  'error.nodeInstallFailed',
  'error.nodeVerifyFailed',
  'error.healthCheckFailed',
  'error.dshVersionUnknown',
  'error.dshRestartTimeout',
  'error.tunnelExited',
  'error.operationFailed',
  'error.unavailable',
  'error.internal',
  'error.unknown',
  'toast.remoteUnavailable',
  'toast.mirrorGoalLatched',
  'toast.createSessionFailed',
  'toast.openSessionFailed',
  'toast.portForwardNotOpened',
] as const

export type UiTextKey = (typeof UI_TEXT_KEYS)[number]

/** One stable user-facing message reference. */
export interface UiText {
  readonly key: UiTextKey
  readonly params?: Readonly<Record<string, string | number>>
}

/**
 * Generic copy per stable error code.
 *
 * One table, because two paths answer "what does this code say": the host marks a
 * failure with `uiForErrorCode`, and the browser's `localizedError` falls back to
 * it when the host sent no `ui`. A second, client-side subset is what would leave
 * the codes it missed — `port/invalid`, `port/forward-failed`,
 * `mirror/unsupported` — rendering as "operation failed" in the panel while the
 * host could localize them.
 */
export const ERROR_CODE_KEYS = {
  'request/invalid': 'error.requestInvalid',
  'host/invalid': 'error.hostInvalid',
  'host/duplicate': 'error.hostDuplicate',
  'host/not-found': 'error.hostNotFound',
  'host/not-connected': 'error.hostNotConnected',
  'host/connect-failed': 'error.hostConnectFailed',
  'ssh/probe-failed': 'error.sshProbeFailed',
  'ssh/tunnel-failed': 'error.sshTunnelFailed',
  'agent/unavailable': 'error.agentUnavailable',
  'agent/not-running': 'error.agentNotRunning',
  'agent/restart-timeout': 'error.dshRestartTimeout',
  'agent/state-unreadable': 'error.agentStateUnreadable',
  'agent/error': 'error.agentError',
  'web/launch-url-unavailable': 'error.webLaunchUnavailable',
  // The specific key is preferred by the throwing site; this is the fallback
  // for a caller that only has the code, and it still says the operation is
  // not available for a mirrored Session rather than "operation failed".
  'mirror/unsupported': 'error.mirrorUnsupported',
  // The local installation has no attachment store, so the fallback still names
  // the attachment service rather than "unsupported operation".
  'mirror/attachments-unavailable': 'error.mirrorAttachmentServiceUnavailable',
  'subagent/release-unconfirmed': 'error.subagentReleaseUnconfirmed',
  'subagent/model-unconfirmed': 'error.subagentModelUnconfirmed',
  'subagent/model-unavailable': 'error.subagentModelUnavailable',
  'subagent/model-selection-unavailable': 'error.subagentModelSelectionUnavailable',
  'directory/unreadable': 'error.directoryUnreadable',
  'workspace/not-a-directory': 'error.workspaceNotADirectory',
  'workspace/directory-unwritable': 'error.workspaceDirectoryUnwritable',
  // Discovery found no readable root config. A code rather than the host's own
  // sentence: the scan runs in the host process and cannot know the user's
  // locale, and rendering `cannot read <path>: EACCES …` verbatim would leak an
  // English sentence into a Chinese Settings page.
  'ssh/config-unreadable': 'error.sshConfigUnreadable',
  'port/invalid': 'error.portInvalid',
  'port/disabled': 'error.portForwardingDisabled',
  'port/forward-failed': 'error.portForwardFailed',
  'terminal/disabled': 'error.remoteTerminalDisabled',
  'model/credentials-disabled': 'error.localModelCredentialsDisabled',
  'internal': 'error.internal',
} as const satisfies Record<string, UiTextKey>

/** Map a local error code to its generic localized message. */
export function uiForErrorCode(code: string): UiText {
  const key = (ERROR_CODE_KEYS as Record<string, UiTextKey>)[code]
  return { key: key ?? 'error.internal' }
}
