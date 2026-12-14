/**
 * `@dsh-waypoint/protocol` public surface.
 *
 * @module @dsh-waypoint/protocol
 */

export {
  AGENT_API_PREFIX,
  DEFAULT_REQUEST_TIMEOUT_MS,
  HEADER_AGENT_VERSION,
  HEADER_HOST_ID,
  HEADER_PROTOCOL_VERSION,
  HEADER_REQUEST_ID,
  HEADER_SERVER_PROTOCOL_VERSION,
  MAX_SUPPORTED_PROTOCOL_VERSION,
  MIN_SUPPORTED_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  isProtocolSupported,
  negotiateProtocol,
  parseProtocolHeader,
} from './version.ts'
export type { ProtocolNegotiation } from './version.ts'

export {
  AGENT_PAGE_BYTES,
  AGENT_PROMPT_BODY_BYTES,
  AGENT_REQUEST_BODY_BYTES,
  AGENT_TERMINAL_BUFFER_BYTES,
  MAX_ATTACHMENT_READ_BYTES,
  MAX_LISTED_ENTRIES,
} from './files.ts'
export { MIN_TOKEN_LENGTH, isTokenLengthAcceptable } from './discovery.ts'
export type {
  RemoteFileBytes,
  RemoteFileEntry,
  RemoteFileListing,
  RemoteFileStat,
  RemoteFileText,
  RemoteFileWatchFrame,
  RemoteFileSearchEntryType,
  RemoteFileSearchMatch,
  RemoteFileSearchRequest,
  RemoteFileSearchResult,
  RemoteDirectoryEntry,
  RemoteDirectoryListing,
} from './files.ts'
export type {
  RemoteTerminalCreateRequest,
  RemoteTerminalFrame,
  RemoteTerminalInfo,
  RemoteTerminalInput,
  RemoteTerminalListResult,
  RemoteTerminalShell,
} from './terminal.ts'
export { AGENT_TERMINAL_MAX_COLS, AGENT_TERMINAL_MAX_ROWS } from './terminal.ts'

export type {
  RemoteFileReferenceCandidate,
  RemoteFileReferenceRequest,
  RemoteFileReferenceResult,
} from './file-references.ts'
export { AGENT_STREAM_BYTES } from './git.ts'
export type { RemoteGitRequest, RemoteGitResult } from './git.ts'
export type {
  RemoteCatalogRequest,
  RemoteCommandAttachment,
  RemoteCommandCatalogResult,
  RemoteCommandDescriptor,
  RemoteCommandExecuteRequest,
  RemoteCommandExecuteResult,
  RemoteCommandInput,
  RemoteCommandOutcome,
  RemoteSkillCatalogResult,
  RemoteSkillEntry,
} from './catalog.ts'
export type {
  RemoteChangesDiffRequest,
  RemoteChangesSummaryRequest,
  RemoteWorkspaceChangedFile,
  RemoteWorkspaceChangesSummary,
  RemoteWorkspaceDiffHunk,
  RemoteWorkspaceFileDiff,
} from './workspace-changes.ts'
export { isRemoteChangesDiff, isRemoteChangesSummary } from './workspace-changes.ts'
export type {
  RemoteGoalActivation,
  RemoteGoalBlockReason,
  RemoteGoalOperation,
  RemoteGoalPhase,
  RemoteGoalRef,
  RemoteGoalRequest,
  RemoteGoalResult,
  RemoteGoalView,
  RemoteSessionPending,
  RemoteQueueAction,
  RemoteQueueMutationRequest,
  RemoteQueueMutationResult,
  RemoteQueueTextBlock,
  RemoteTeamModeRequest,
  RemoteTeamModeResult,
  RemoteWorkingDirectoryRequest,
  RemoteWorkingDirectoryResult,
} from './session-state.ts'
export type {
  RemoteJobChannel,
  RemoteJobChunk,
  RemoteJobFollowFrame,
  RemoteJobListFrame,
  RemoteJobOutput,
  RemoteJobStatus,
  RemoteJobView,
} from './jobs.ts'

export type {
  AgentCapability,
  ApiEnvelope,
  ApiFailure,
  AcceptedPreset,
  AcceptedResult,
  ApiSuccess,
  CreateSessionRequest,
  CreateSessionResult,
  CreateWorkspaceRequest,
  DeleteWorkspaceResult,
  ApprovalOutcome,
  ForkSessionRequest,
  ForkSessionResult,
  StartSubagentRequest,
  StartSubagentResult,
  SubagentObservation,
  SubagentPromptPart,
  SubagentResultValue,
  SubagentStopReason,
  RemoteApprovalFrame,
  RemoteApprovalRequest,
  RemoteQuestionAnswerItem,
  RemoteQuestionFrame,
  RemoteQuestionItem,
  RemoteQuestionOption,
  RemoteQuestionOutcome,
  RemoteQuestionRequest,
  RemoteAssistantFrame,
  HostInfo,
  JsonPrimitive,
  JsonValue,
  ListSessionsResult,
  ListWorkspacesResult,
  ModelCatalogResult,
  AttachmentReadRequest,
  AttachmentReadResult,
  PromptContentPart,
  PromptDeliveryMode,
  PromptFilePart,
  PromptImagePart,
  PromptSessionRequest,
  RemoteModel,
  RemoteModelCatalog,
  RemoteModelFailure,
  RemoteModelGroup,
  RemoteModelReasoning,
  RemoteReasoningEffort,
  SetApprovalPolicyRequest,
  RemoteApprovalPolicy,
  SelectModelRequest,
  RemoteFailure,
  RemoteSessionEvent,
  RemoteSessionSummary,
  RemoteWorkspace,
  RenameSessionResult,
  RenameWorkspaceRequest,
  RenameWorkspaceResult,
  SessionSnapshot,
  SessionSnapshotOptions,
  RemoteSessionEventPage,
  SessionStreamEndReason,
  SessionStreamFrame,
  WebUrlResult,
} from './types.ts'

export {
  DISCOVERY_STATE_VERSION,
  isAgentLive,
  isAgentReachable,
} from './discovery.ts'
export type { AgentDiscoveryState } from './discovery.ts'

export {
  PROTOCOL_ERROR_CODES,
  RemoteProtocolError,
  httpStatusForCode,
  isRetryableCode,
} from './errors.ts'
export type { ProtocolErrorCode, RemoteProtocolErrorInit } from './errors.ts'

export { EventCursor, isCursor, parseCursorQuery } from './cursor.ts'
export type { CursorAcceptance } from './cursor.ts'

export {
  AGENT_ROUTES,
  matchAgentRoute,
  sessionArchivePath,
  sessionAssistantEventsPath,
  sessionCancelPath,
  sessionEventsPath,
  sessionForkPath,
  sessionSubagentStartPath,
  sessionSubagentPath,
  sessionSubagentDisposePath,
  sessionModelPath,
  sessionPath,
  sessionPromptPath,
  sessionRenamePath,
  sessionUnarchivePath,
  sessionWorkingDirectoryPath,
  sessionGoalsPath,
  sessionJobsPath,
  sessionJobFollowPath,
  sessionTeamPath,
  sessionPendingPath,
  sessionQueuePath,
  workspaceDeletePath,
  workspaceRenamePath,
  workspaceSessionsPath,
  directoryListPath,
  fileWatchPath,
  terminalAttachPath,
  terminalClosePath,
  terminalInputPath,
  terminalRenamePath,
} from './routes.ts'
export type { AgentRoute } from './routes.ts'

export { parseSseStream } from './sse.ts'
export type { SseMessage } from './sse.ts'

export {
  isAcceptedPreset,
  isAcceptedResult,
  isApiFailure,
  isCreateSessionResult,
  isApiSuccess,
  isForkSessionResult,
  isStartSubagentResult,
  isSubagentObservation,
  isDeleteWorkspaceResult,
  isHostInfoValue,
  isListSessionsResult,
  isListWorkspacesResult,
  isModelCatalogResult,
  isAttachmentReadResult,
  isRemoteCommandAttachmentList,
  isRemoteCommandCatalogResult,
  isRemoteCommandExecuteResult,
  isRemoteSkillCatalogResult,
  isRecord,
  isRemoteWorkspace,
  isRemoteApprovalFrame,
  isRemoteQuestionFrame,
  isRenameSessionResult,
  isRenameWorkspaceResult,
  isRemoteSessionEventPage,
  isSessionSnapshot,
  isSessionStreamFrame,
  isWebUrlResult,
  isRemoteDirectoryListing,
  isRemoteFileBytes,
  isRemoteFileListing,
  isRemoteFileStat,
  isRemoteFileText,
  isRemoteFileWatchFrame,
  isRemoteFileSearchResult,
  isRemoteFileReferenceResult,
  isRemoteGoalResult,
  isRemoteQueueMutationResult,
  isRemoteSessionPending,
  isRemoteTeamModeResult,
  isRemoteWorkingDirectoryResult,
  isRemoteJobListFrame,
  isRemoteJobFollowFrame,
  isRemoteTerminalFrame,
  isRemoteTerminalInfo,
  isRemoteTerminalListResult,
  isRemoteGitResult,
  isAgentDiscoveryState,
  isRemoteAssistantFrame,
} from './validation.ts'

export { RemoteAgentClient } from './client.ts'
export type { RemoteAgentClientOptions } from './client.ts'
