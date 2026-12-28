/**
 * Startup check that the host-side service replacements are still applicable.
 *
 * The plugin serves remote files by replacing methods on the Host's live
 * `workspaceFiles` service instance (see `remote/files.ts` for why that one
 * layer is sufficient). That only works while the service still exposes those
 * method names. A DSH upgrade that renames one would leave the replacement
 * silently inert, and the visible symptom would be "the remote workspace's file
 * tree is suddenly empty" — with nothing in the logs pointing at the cause.
 *
 * This module turns that silent breakage into a named, reportable state: which
 * expected methods are missing, and whether routing is active at all. The
 * Settings page shows the result; nothing here throws.
 *
 * @module dsh-waypoint/remote/patch-contract
 */

/**
 * The `workspaceFiles` methods this plugin *requires and replaces*. The locked
 * 0.3 line exposes `search`, so a Host without it is reported as bypassed like
 * any other missing method rather than given a synthetic method.
 */
export const REQUIRED_WORKSPACE_FILE_METHODS = [
  'read',
  'readBytes',
  'stat',
  'list',
  'search',
  'changes',
] as const

/**
 * The shapes {@link REQUIRED_WORKSPACE_FILE_METHODS} had when this adapter was
 * written, for the startup check that a DSH release has not moved them.
 *
 * Recorded from `WorkspaceFiles.prototype` in the pinned release. `changes` is
 * deliberately `sync` where the others are `async`: it is an async *generator*, and
 * `Function.length` plus the `async` keyword is what the check can see — a release
 * that made it a plain async method returning an iterable would pass here, which is
 * why the watch path also fails loudly at the point of use.
 */
export const WORKSPACE_FILE_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  read: { arity: 4, returnsPromise: true },
  readBytes: { arity: 4, returnsPromise: true },
  stat: { arity: 3, returnsPromise: true },
  list: { arity: 3, returnsPromise: true },
  search: { arity: 4, returnsPromise: true },
  // The one synchronous member: the panel consumes it as an iterable, not a promise.
  changes: { arity: 3, returnsPromise: false },
}

/**
 * The `terminalController` methods this plugin replaces, with their stock shapes.
 *
 * Captured from `TerminalController.prototype` in the pinned release by
 * `scripts/dev/capture-stock-shapes.mjs`, not written by hand: an arity typed from
 * memory is a guess, and a wrong guess leaves the adapter unpatched against a DSH
 * that never changed. `readScreen`, `inspectActivity`, `retain`, `attach`, `rename`
 * and `environment` are synchronous *by contract* — callers use them without
 * awaiting — which is the half a name-only check cannot see.
 */
export const TERMINAL_CONTROLLER_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  environment: { arity: 2, returnsPromise: false },
  shells: { arity: 2, returnsPromise: false },
  list: { arity: 1, returnsPromise: false },
  create: { arity: 3, returnsPromise: true },
  openForAgent: { arity: 3, returnsPromise: true },
  readScreen: { arity: 3, returnsPromise: false },
  inspectActivity: { arity: 2, returnsPromise: false },
  watch: { arity: 2, returnsPromise: false },
  retain: { arity: 3, returnsPromise: false },
  attach: { arity: 3, returnsPromise: false },
  /**
   * A terminal attached through a mirror can be handed back to the remote's own
   * UI, and this plugin forwards that rather than answering locally — closing a
   * terminal the mirror only borrowed would otherwise tell the host nothing. Three
   * arguments: the Agent, the terminal id, and whether the host's UI already
   * confirmed the hand-back.
   *
   * DSH 0.3 declares this a plain method that returns a promise rather than an
   * `async` function. `returnsPromise` is measured as the `async` keyword here,
   * so declaring `true` made `checkStockShape` report a shape change and skip the
   * whole terminal adapter — the mirrored terminal then launched on the local
   * machine.
   */
  handBack: { arity: 3, returnsPromise: false },
  rename: { arity: 3, returnsPromise: false },
  close: { arity: 2, returnsPromise: true },
}

/**
 * The `sessionController` methods this plugin replaces, **per adapter**.
 *
 * Four adapters each take one method off the same service, and each declares only
 * its own shape. One combined table was wrong in a way the coverage test caught: it
 * listed `rename`, `fork` and `selectModel` under `sessionController` while the
 * queue adapter's `REQUIRED_*` list names only `updateQueue`, so those three were
 * shape-checked by an adapter that does not patch them — and a DSH release that
 * legitimately changed `fork` would have reported a failure against queue routing.
 *
 * `selectModel`, `rename` and `updateQueue` are the three where a wrong shape is
 * silent: they are synchronous on the Host, so a replacement declared `async` turns
 * every rejection into an unhandled one and DSH's fail-loud bootstrap ends the
 * process. That exact mistake shipped once (`installMirroredGoals`), which is why
 * the shape is declared rather than trusted.
 */
export const SESSION_CONTROLLER_QUEUE_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  updateQueue: { arity: 1, returnsPromise: false },
}

/** The `rename` method the rename interposer replaces, shape as captured. */
export const SESSION_CONTROLLER_RENAME_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  rename: { arity: 1, returnsPromise: false },
}

/**
 * The `fork` method the fork forwarder replaces.
 *
 * `returnsPromise` is deliberately omitted, for the same reason as
 * {@link FILE_REFERENCE_METHOD_SIGNATURES}: `fork(request)` is a plain method
 * returning the inner promise, not an `async` method. `checkStockShape` sees a
 * promise only through that keyword, so declaring `true` would report a mismatch
 * on every start and leave mirror forking disabled.
 *
 * The replacement's shape still matters: it must be a plain function returning a
 * promise, never an `async` one, and `checkReplacementShape` covers that half.
 */
export const SESSION_CONTROLLER_FORK_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  fork: { arity: 1 },
}

/** The `selectModel` method the model-selection forwarder replaces. */
export const SESSION_CONTROLLER_MODEL_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  selectModel: { arity: 1, returnsPromise: false },
}

/** The `selectModel` method the model-selection forwarder replaces. */
export const REQUIRED_SESSION_CONTROLLER_MODEL_METHODS = ['selectModel'] as const

/** The `workspaceController.rename` method the workspace-rename interposer replaces. */
export const WORKSPACE_CONTROLLER_RENAME_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  rename: { arity: 1, returnsPromise: false },
}

/**
 * The `fileReferences` method the `@` menu replaces, with its stock shape.
 *
 * `remoteList` rather than `list`. The class declares
 * `@Remote('list') remoteList(agent, query, signal): Promise<…>` as a plain
 * method returning `this.list(…)`, and the Gateway resolves that *implementation*
 * name off the instance — patching `list` would install a method the browser's
 * generated Remote never calls.
 *
 * `returnsPromise` is omitted rather than declared: `checkStockShape` detects a
 * promise by the `async` keyword and this method is not `async`.
 */
export const FILE_REFERENCE_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  remoteList: { arity: 3 },
}

/** The `sessionSkillCatalog` method the `/` menu replaces. */
export const SKILL_CATALOG_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  list: { arity: 2, returnsPromise: true },
}

/**
 * The `workspaceRegistry` methods the archive interposer replaces.
 *
 * **Both return promises without being declared `async`.** `archiveSession` is
 * `archiveSession(sessionId, options = {}) { return this.enqueueOperation(…); }` —
 * a plain method returning a promise, which is why its captured arity is 1 (the
 * defaulted `options` does not count) and why `returnsPromise` is deliberately
 * *omitted* rather than set to `false`.
 *
 * That omission is the honest answer, not a gap. `checkStockShape` detects a promise
 * by the `async` keyword, so it cannot see this shape at all, and declaring `false`
 * would report every DSH release as having broken it. The replacement's own
 * async-ness is the half that matters here and `archiveShapeMismatches` covers it.
 */
export const WORKSPACE_REGISTRY_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  archiveSession: { arity: 1 },
}

/**
 * The `approval` method the policy forwarder replaces.
 *
 * `approval` is the name `dsh-user-approval` registers the capability under;
 * `userApproval` is only the package's old guess and makes the adapter install
 * nothing. `setPolicy` is synchronous on the Host.
 */
export const REQUIRED_APPROVAL_POLICY_METHODS = ['setPolicy'] as const

/** Stock shape of `ApprovalService.setPolicy`, captured from the pinned DSH release. */
export const APPROVAL_POLICY_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  setPolicy: { arity: 2, returnsPromise: false },
}

/**
 * The `permissionPresets` method the permission switch forwarder replaces.
 *
 * The permission-preset service is supplied by a deployment profile rather than
 * by a class this package can import, so its shape is recorded as unmeasurable
 * below and the name is still checked before installing.
 */
export const REQUIRED_PERMISSION_PRESET_METHODS = ['set'] as const

/** Stock shape of `PermissionPresetService.set`, captured from the pinned DSH release. */
export const PERMISSION_PRESET_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  set: { arity: 2, returnsPromise: false },
}

/** The `userQuestions.answer` method the question-answer refusal replaces. */
export const REQUIRED_USER_QUESTIONS_METHODS = ['answer'] as const

/** Stock shape of `UserQuestionService.answer` in the pinned DSH release. */
export const USER_QUESTIONS_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  answer: { arity: 3, returnsPromise: false },
}

/**
 * The `typertGateway` probe both card bridges ask before claiming a forwarded
 * waterfall.
 *
 * Unlike the services around it this one is not replaced: the gateway is only
 * asked whether an owner Client is attached. A Host without the probe cannot
 * answer that question, so a missing or moved method is a startup failure rather
 * than a surface that can safely stay unpatched.
 */
export const REQUIRED_TYPERT_GATEWAY_METHODS = ['hasLiveClient'] as const

/** Stock shape of `TypertGatewayService.hasLiveClient` in the pinned DSH release. */
export const TYPERT_GATEWAY_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  hasLiveClient: { arity: 0, returnsPromise: false },
}

/** The host-level `desktopFiles` methods the mirrored path-opening refusal replaces. */
export const REQUIRED_DESKTOP_FILE_METHODS = ['open', 'applications'] as const

/**
 * Stock shapes of `DesktopFiles.open` and `DesktopFiles.applications` in the pinned release.
 *
 * Both are two-argument async Remotes declared by `@deepseek-ai/dsh-api-workspace-files`:
 * `open(request, signal)` verifies the path through the Host filesystem and hands it to
 * the native opener; `applications(request, signal)` answers the file's associations.
 * The pinned `sessionController` no longer carries the old `openWorkspacePath` pair, so
 * there is nothing to keep compatible with it — a Host whose desktop surface differs in
 * name or shape gets the warning and stays unpatched instead of a half-installed adapter.
 */
export const DESKTOP_FILE_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  open: { arity: 2, returnsPromise: true },
  applications: { arity: 2, returnsPromise: true },
}

/** The `sandboxPolicy` method the path-attribution registry observes. */
export const REQUIRED_SANDBOX_POLICY_METHODS = ['resolve'] as const

/** Stock shape of `SandboxPolicyService.resolve`. */
export const SANDBOX_POLICY_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  resolve: { arity: 0, returnsPromise: false },
}

/**
 * Services whose stock shape **cannot** be checked, and why.
 *
 * This is the honest half of the coverage: `checkStockShape` compares
 * `Function.length` against a declared number, and for these that number does not
 * exist. Recording them is what keeps "no signatures" from reading as "nobody got
 * around to it" — a reader who assumes the check covers every adapter will trust a
 * guarantee it does not make.
 *
 * Every entry is one of two shapes, both verified against the pinned release:
 *
 * - **Abstract on the base class.** `fs`, `subprocess` and `sandbox` export an
 *   abstract service whose methods the concrete profile composes; a TypeScript
 *   `abstract` member emits no runtime property at all, so reading the prototype
 *   finds nothing to measure. `dsh-fs`'s `FileSystem.readText` and
 *   `dsh-subprocess`'s `SubprocessRuntime.spawn` are both declared that way.
 * - **Defined per deployment.** `workingDirectory` and `workspaceChanges` are
 *   composed by the profile as plain objects rather than by a class this plugin can
 *   import, so there is no prototype to read.
 *
 * What covers them instead: `REQUIRED_*` still checks the names, the adapters
 * delegate to the original method with its own `this`, and the suites drive the real
 * contract through a fixture whose shape is checked against the service interface by
 * `pnpm typecheck` (`test/support/` is in the Node project). That is weaker than an
 * arity check and it is stated rather than implied.
 */
export const UNMEASURABLE_STOCK_SHAPES: Readonly<Record<string, string>> = {
  fs: 'FileSystem has several composed backends; a deployment that uses a backend outside dsh-fs-sandbox inherits the same LocalFileSystem methods, but only the composed object is authoritative',
  subprocess: 'SubprocessRuntime has several composed backends; the pinned local provider carries the captured shapes, but another host provider may not inherit them',
  sandbox: 'SandboxProvider has several composed backends; the pinned local provider carries the captured shapes, but another host provider may not inherit them',
}

/**
 * The `subprocess` methods the Forge panel's Git routing depends on.
 *
 * The panel resolves an executable and then spawns it, so both must exist for
 * `installRemoteSubprocess` to interpose at all — but only `spawn` is replaced.
 * `resolveExecutable` keeps answering about this machine's wrapper script, and the
 * adapter's `spawn` is what decides whether the resolved program is `git` before
 * routing it to the host, which is why the earlier note that this list "is what
 * gets replaced" was wrong: a REQUIRED list names what must be there.
 */
export const REQUIRED_SUBPROCESS_METHODS = ['resolveExecutable', 'spawn'] as const

/** Stock shapes of `LocalSubprocessRuntime.resolveExecutable/spawn`, captured from rc.5. */
export const SUBPROCESS_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  resolveExecutable: { arity: 3, returnsPromise: true },
  spawn: { arity: 1, returnsPromise: false },
}

/**
 * The `sandbox` method the confinement bypass replaces.
 *
 * `confine` is skipped for mirrored workspaces because a locally confined argv
 * names a wrapper the remote host does not have.
 */
export const REQUIRED_SANDBOX_METHODS = ['confine'] as const

/** Stock shape of `LocalSandboxProvider.confine`, captured from rc.5. */
export const SANDBOX_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  confine: { arity: 3, returnsPromise: true },
}

/**
 * The `fs` methods the Forge panel's read path replaces.
 *
 * `resolve`/`processPath` map a checkout path into the remote world, and the
 * rest serve content. Write methods are deliberately absent: a mirrored
 * Session's file tools run on the remote host, so routing a local write would
 * open a second, competing path to the same file.
 */
export const REQUIRED_FS_METHODS = [
  'resolve',
  'processPath',
  'stat',
  'lstat',
  'readText',
  'readBytes',
  'readByteRange',
  'listDir',
] as const

/** Stock shapes of `SandboxedFileSystem` read methods, captured from rc.5. */
export const FS_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  // The composed methods return promises without being `async`; keyword shape is omitted.
  resolve: { arity: 2 },
  processPath: { arity: 1, returnsPromise: false },
  stat: { arity: 2 },
  lstat: { arity: 3 },
  readText: { arity: 2 },
  readBytes: { arity: 3 },
  readByteRange: { arity: 3, returnsPromise: true },
  listDir: { arity: 2 },
}

/**
 * The `workspaceChanges` methods the change card's routing replaces.
 *
 * `summary` is synchronous by contract, which is why the mirror prefetches into
 * a cache before appending the announcing event.
 */
export const REQUIRED_WORKSPACE_CHANGES_METHODS = ['summary', 'diff'] as const

/**
 * Stock shapes of the object `workspace-changes` provides.
 *
 * `summary` returns a value directly; `diff` returns an inner promise without
 * being declared `async`, so only its arity is comparable by keyword.
 */
export const WORKSPACE_CHANGES_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  summary: { arity: 2, returnsPromise: false },
  diff: { arity: 4 },
}

/**
 * The `workspaceRegistry` methods the archive interposer replaces.
 *
 * Both halves are required, because archiving a mirrored Session on the remote
 * is only safe when it can be unarchived again — DSH's `ArchivedSessionGate`
 * rejects every model step of an archived Session. A Host that renames either
 * method must leave the plugin archiving locally only, never half a round trip.
 */
export const REQUIRED_WORKSPACE_REGISTRY_METHODS = ['archiveSession'] as const

/**
 * The `commands` methods the remote catalog bridge replaces.
 *
 * `list` and `execute` are the two halves of the browser's command surface: the
 * menu reads the first and a submission calls the second. Both are required
 * because forwarding one without the other produces a menu whose entries cannot
 * run — which reads to a user as a broken command, not as a degraded mirror.
 */
export const REQUIRED_COMMAND_METHODS = ['list', 'execute'] as const

/** Stock shape of `CommandRuntime.list/execute`, captured from the pinned DSH release. */
export const COMMAND_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  list: { arity: 1, returnsPromise: false },
  execute: { arity: 4, returnsPromise: true },
}

/**
 * The `sessionSkillCatalog` method the skill catalog bridge replaces.
 *
 * The service owns the `skills` Remote namespace, so this is the single method
 * the `/` menu's skill source calls.
 */
export const REQUIRED_SKILL_CATALOG_METHODS = ['list'] as const

/**
 * The `workingDirectory` methods the working-directory adapter replaces.
 *
 * A mirrored Session's committed directory is the *remote* absolute path, and
 * the stock `ensure` validates it with this machine's `ctx.fs`. All three names
 * are required because the adapter owns them as one surface: `ensure` is the
 * whole point, `get` is the projection read the adapter must keep unchanged, and
 * `set` is the `/cd` it refuses. A DSH release that renames any of them must
 * report "routing is off" rather than leave the cwd quietly local.
 */
export const REQUIRED_WORKING_DIRECTORY_METHODS = ['ensure', 'get', 'set', 'setHost'] as const

/** Stock shapes of `WorkingDirectoryService`, captured from rc.1. */
export const WORKING_DIRECTORY_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  ensure: { arity: 2 },
  get: { arity: 1, returnsPromise: false },
  set: { arity: 4 },
  setHost: { arity: 3, returnsPromise: true },
}

/**
 * The `fileReferences` method the `@` menu adapter replaces.
 *
 * The service owns the `fileReferences` Remote namespace, and `remoteList` is the
 * implementation the Gateway resolves `fileReferences/list` to — the wire name
 * `list` only names the base class's forwarding body, which `remoteList` calls
 * after the Gateway has already picked `remoteList` off the instance. A Host that
 * renames it must report "the remote menu is inactive" rather than let the stock
 * method answer: that one walks this machine's tree and would present it as the
 * remote project's files.
 */
export const REQUIRED_FILE_REFERENCE_METHODS = ['remoteList'] as const

/**
 * The `sessionController` method the mirrored queue seam replaces.
 *
 * `updateQueue` is the single Remote the browser's queue dock calls: editing,
 * deleting and promoting-to-steer all arrive through it, addressed by Session and
 * item. A Host that renames it must report "queue editing is inactive" rather
 * than answer from the stock method, which is written for a local Agent's queue
 * and reaches a mirrored Session's items only because the façade happens to be
 * registered as an Agent — ownership this plugin should not inherit by accident.
 */
export const REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS = ['updateQueue'] as const

/**
 * The `sessionController` method the rename interposer replaces.
 *
 * `rename` is the sidebar's rename seam: the action resolves through the
 * controller, so replacing the instance method is what lets a mirrored Session
 * write its title where the Session actually lives. A Host that renames this
 * method must leave the plugin renaming locally only, rather than failing the
 * action or writing half a round trip.
 *
 * Deliberately separate from the queue list even though both name the same
 * service: each installer replaces one method and each check must speak for the
 * one it owns. Folding them into one list would have either installer refuse to
 * run because a *different* method was renamed — a bypass with no symptom, which
 * is the failure this file exists to prevent.
 */
export const REQUIRED_SESSION_CONTROLLER_RENAME_METHODS = ['rename'] as const

/**
 * The `workspaceController` method the workspace-rename interposer replaces.
 *
 * `rename` is the sidebar's rename seam for a workspace row: the context menu
 * calls `workspaces.rename(workspaceId, title)` on the Client face, which resolves
 * to this Host method, so replacing the instance method is what lets a mirrored
 * workspace write its title into the registry that owns it. A Host that renames
 * this method must leave the plugin renaming a mirror locally only, which is the
 * permanent drift the interposer exists to remove — not a silent half a round
 * trip.
 *
 * Deliberately separate from `REQUIRED_SESSION_CONTROLLER_RENAME_METHODS` even
 * though the two read alike: they name different services, and folding them would
 * make one service's method rename disable the other's routing.
 */
export const REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS = ['rename'] as const

/**
 * The `goals` methods the forwarding adapter replaces.
 *
 * Every method that appends a `goal/change` event is listed, including the pair
 * `create`/`remoteExportCreate`: the first is what the local `/goal` command
 * calls, the second is what the Wire endpoint `goals/create` resolves, and a
 * release that renames only one of them would leave the other writing into the
 * local projection. `get` is absent on purpose — a read of the replayed goal is
 * already correct and must stay untouched.
 */
export const REQUIRED_GOAL_METHODS = [
  'create',
  'remoteExportCreate',
  'edit',
  'pause',
  'resume',
  'complete',
  'clear',
  'block',
] as const

/** Stock shapes of `GoalService` mutations, captured from rc.5. */
export const GOAL_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  create: { arity: 2, returnsPromise: false },
  remoteExportCreate: { arity: 2, returnsPromise: false },
  edit: { arity: 3, returnsPromise: false },
  pause: { arity: 2, returnsPromise: false },
  resume: { arity: 2, returnsPromise: false },
  complete: { arity: 2, returnsPromise: false },
  clear: { arity: 2, returnsPromise: false },
  block: { arity: 3, returnsPromise: false },
}

/**
 * The `jobController` methods the roster forwarding replaces.
 *
 * `list` and `follow` are the two streams a panel reads; `kill` is replaced so it
 * can refuse instead of cancelling a job this process does not own. All three are
 * listed because the adapter owns the namespace's whole write/read surface for a
 * mirrored Session, and a rename must report "job routing is off".
 */
export const REQUIRED_JOB_CONTROLLER_METHODS = ['list', 'follow', 'kill'] as const

/** Stock shapes of `JobController`, captured from rc.5. */
export const JOB_CONTROLLER_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  list: { arity: 2, returnsPromise: false },
  follow: { arity: 2, returnsPromise: false },
  kill: { arity: 1, returnsPromise: false },
}

/**
 * The `agentTeams` method the Team-mode forwarding replaces.
 *
 * `setEnabled` is the only Team operation the browser can call, and it is the one
 * that appends `team/mode` into the Session log.
 */
export const REQUIRED_AGENT_TEAM_METHODS = ['setEnabled'] as const

/** Stock shape of `TeamService.setEnabled`. */
export const AGENT_TEAM_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  setEnabled: { arity: 3, returnsPromise: true },
}

/**
 * The `subagents` methods this plugin replaces.
 *
 * `prompt` and `interruptByUser` act on a child Session's live process state,
 * which the mirror can read but does not own. `startActivation` is the reverse
 * direction: it creates the child, and creating it locally binds it to this
 * machine — the empty anchor and none of the parent's tools. `list` and the
 * catalog reads are absent because they answer from the mirrored projection and
 * are already correct.
 *
 * A release that renames any of the three disables the whole installer, which is
 * the intended alarm: losing `startActivation` alone would quietly restore the
 * local child this adapter exists to prevent, while losing the refusals would let
 * a mirrored child accept local control.
 */
export const REQUIRED_SUBAGENT_METHODS = ['prompt', 'interruptByUser', 'startActivation'] as const

/** Stock shapes of `SubagentRuntime.prompt/interruptByUser/startActivation`. */
export const SUBAGENT_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  prompt: { arity: 2, returnsPromise: true },
  interruptByUser: { arity: 1, returnsPromise: false },
  startActivation: { arity: 1, returnsPromise: true },
}

/**
 * The `messageFeedback` writes refused for a mirrored Session.
 *
 * `list` is absent because reading the local log answers honestly ("no feedback
 * recorded here"); only the two mutations would write an event the remote never
 * sees.
 */
export const REQUIRED_MESSAGE_FEEDBACK_METHODS = ['put', 'delete'] as const

/** Stock shapes of `MessageFeedbackService.put/delete`; both return inner promises. */
export const MESSAGE_FEEDBACK_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  put: { arity: 1 },
  delete: { arity: 1 },
}

/**
 * The `sessionFeedback` method refused for a mirrored Session.
 *
 * `/feedback` and the header feedback dialog record through this one operation.
 * It appends `feedback/record` to the Session log — this machine's projection for
 * a mirror — so the refusal is what keeps a remark from being silently lost to
 * the next rebuild.
 */
export const REQUIRED_SESSION_FEEDBACK_METHODS = ['record'] as const

/** Stock shape of `SessionFeedbackService.record`; it returns an inner promise. */
export const SESSION_FEEDBACK_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  record: { arity: 1 },
}

/**
 * The `sessionToolResults` method answered with an empty stream.
 *
 * The trajectory inspector's live tool values exist only in the process that ran
 * the tool. Ending the stream without a frame is the contract's own way of
 * saying "no more live values", which is exactly the fact.
 */
export const REQUIRED_TOOL_RESULT_METHODS = ['watch'] as const

/** Stock shape of `SessionToolResults.watch`; an async generator. */
export const TOOL_RESULT_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  watch: { arity: 2, returnsPromise: false },
}

/**
 * The `agentPresets` method a mirrored Session refuses.
 *
 * The stock method appends `agent-preset/selected` to whatever log it holds, and a
 * materialized mirror's log belongs to the host: the choice could never take effect
 * there (the remote preset is fixed at creation) and the node would outlive this
 * mount as a fact the host never wrote. A draft is delegated, because its preset is
 * consumed by `createSession` and never appended on this side.
 */
export const REQUIRED_AGENT_PRESET_METHODS = ['select'] as const

/** Stock shape of `AgentPresetRegistry.select`. */
export const AGENT_PRESET_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {
  select: { arity: 2, returnsPromise: true },
}

/**
 * The `sessionController` method the mirror hands to the owning host.
 *
 * Named for the method rather than the service: another line of work owns the
 * broader `sessionController` surface, and only `fork` is this adapter's. Fork is
 * structural — it cuts a child out of the log of whichever process runs it — so a
 * mirror must forward it rather than run it, and this is the check that the
 * replacement can be installed at all.
 */
export const REQUIRED_SESSION_FORK_METHODS = ['fork'] as const

/** One expected method the service did not offer. */
export interface MissingPatchMethod {
  readonly method: string
  /**
   * Why the method could not be replaced.
   *
   * - `absent`: the service does not expose it at all.
   * - `not-callable`: it is there but is not a function (a getter, a value).
   * - `shape`: it is present and callable, but its arity or async-ness no longer
   *   matches what the installer was written against. The replacement would install
   *   and then be silently wrong, which is the same outcome as absence from the
   *   caller's side — the reason is separate only so the log names what moved.
   */
  readonly reason: 'absent' | 'not-callable' | 'shape'
}

/** Result of checking one service surface before installing a replacement. */
export interface PatchContractReport {
  /** Whether every expected method is present and callable. */
  readonly active: boolean
  /** Expected methods the service did not expose, in declaration order. */
  readonly missing: readonly MissingPatchMethod[]
}

/**
 * Check whether every named method is a callable own-or-inherited property.
 *
 * A method counts as present when normal property access yields a function,
 * which is what the Gateway's `Reflect.get` requires. An own property is not
 * required: the stock implementation lives on the prototype and is perfectly
 * patchable through an instance assignment.
 *
 * @param service - the live service instance about to be patched.
 * @param methods - method names the caller intends to replace.
 * @returns the methods that are missing, and whether any is missing.
 */
export function checkPatchContract(
  service: object,
  methods: readonly string[] = REQUIRED_WORKSPACE_FILE_METHODS,
): PatchContractReport {
  const missing: MissingPatchMethod[] = []
  for (const method of methods) {
    let value: unknown
    try {
      value = Reflect.get(service, method)
    } catch {
      // A throwing getter is as good as absent for patching purposes.
      missing.push({ method, reason: 'absent' })
      continue
    }
    if (value === undefined) {
      missing.push({ method, reason: 'absent' })
      continue
    }
    if (typeof value !== 'function') missing.push({ method, reason: 'not-callable' })
  }
  return { active: missing.length === 0, missing }
}

/** Compact one report for a log line. */
export function describePatchContract(report: PatchContractReport): string {
  if (report.active) return 'active'
  return `bypassed (${report.missing.map(item => `${item.method}: ${item.reason}`).join(', ')})`
}

/**
 * The callable shape a stock method must still have for a replacement to fit.
 *
 * The name-only check above answers "is the method there". It does not answer "does
 * it still take the same arguments, and still return what the caller expects" — and
 * a release that changes either leaves the replacement installed, running, and
 * silently wrong: a shifted positional call reads the wrong argument, and a method
 * that became async where the stock one was synchronous (or the reverse) turns a
 * `try`/`catch` into an unhandled rejection.
 *
 * `arity` is compared against `Function.length`, which is exact for a signature
 * written with named parameters — which every DSH service in the pinned release is.
 * It is *not* meaningful for rest or defaulted parameters, so a method declared
 * that way must omit the field rather than declare a number nobody can verify.
 */
export interface StockMethodSignature {
  /** Parameters the stock method declares. */
  readonly arity: number
  /** Whether it returns a promise, when the callers depend on that. */
  readonly returnsPromise?: boolean
}

/** One stock method whose shape no longer matches the declaration. */
export interface StockShapeMismatch {
  /** The method name. */
  readonly method: string
  /** What the declaration expects. */
  readonly expected: StockMethodSignature
  /** What the live method reports: declared parameters, and `sync` or `async`. */
  readonly actual: { readonly arity: number; readonly shape: 'sync' | 'async' }
}

/**
 * Check the *live* stock methods against declared shapes.
 *
 * This is deliberately about the service, not about the replacement: the
 * replacement is ours and its shape is asserted by `checkReplacementShape` and by
 * the suites. What can change underneath us is DSH's, and that is the thing a
 * startup check has to notice.
 *
 * @param service - the live service about to be patched.
 * @param signatures - method name to the shape the installer was written against.
 * @returns every method whose live shape disagrees, in declaration order.
 */
export function checkStockShape(
  service: object,
  signatures: Readonly<Record<string, StockMethodSignature>>,
): readonly StockShapeMismatch[] {
  const mismatches: StockShapeMismatch[] = []
  for (const [method, expected] of Object.entries(signatures)) {
    let live: unknown
    try {
      live = Reflect.get(service, method)
    } catch {
      // A throwing getter is reported as absent by `checkPatchContract`; there is
      // no shape to compare here.
      continue
    }
    if (typeof live !== 'function') continue
    const actual = { arity: live.length, shape: asyncKeyword(live) }
    const arityDiffers = actual.arity !== expected.arity
    const shapeDiffers = expected.returnsPromise !== undefined
      && (actual.shape === 'async') !== expected.returnsPromise
    if (arityDiffers || shapeDiffers) mismatches.push({ method, expected, actual })
  }
  return mismatches
}

/** One replacement whose callable shape differs from the method it covers. */
export interface ReplacementShapeMismatch {
  /** The method name as the service exposes it. */
  readonly method: string
  /** What the stock method is: `sync` or `async`. */
  readonly stock: 'sync' | 'async'
  /** What the replacement is: `sync` or `async`. */
  readonly replacement: 'sync' | 'async'
}

/** Whether one callable declares `async`, which is the only shape the keyword changes. */
function asyncKeyword(fn: unknown): 'sync' | 'async' {
  return typeof fn === 'function' && Object.getPrototypeOf(fn)?.constructor?.name === 'AsyncFunction'
    ? 'async'
    : 'sync'
}

/**
 * Compare the callable shape of each replacement with the method it covers.
 *
 * A replacement may be a plain function that returns a promise; what it must not be
 * is an `async` function over a synchronous stock method. The keyword is not
 * cosmetic: an `async` body turns every synchronous `throw` into a rejected promise,
 * so a caller that relied on `try { … } catch` (or that never awaits at all) is left
 * holding a rejection nothing handles — and DSH's fail-loud bootstrap ends the
 * process on an unhandled rejection. `installMirroredGoals` was exactly that, and
 * both Host crashes of December 2026 came through it.
 *
 * This is a guard against the mistake being made again by hand, not a proof of the
 * contract: a plain function returning a rejection is indistinguishable here, which
 * is why the behaviour is also pinned by `test/node/remote-goals.test.ts`.
 *
 * @param service - the live service about to be patched.
 * @param replacements - the methods this installer intends to assign.
 * @returns every replacement whose async-ness differs from the stock method's.
 */
export function checkReplacementShape(
  service: object,
  replacements: Readonly<Record<string, unknown>>,
): readonly ReplacementShapeMismatch[] {
  const mismatches: ReplacementShapeMismatch[] = []
  for (const [method, replacement] of Object.entries(replacements)) {
    let stock: unknown
    try {
      stock = Reflect.get(service, method)
    } catch {
      continue
    }
    if (typeof stock !== 'function') continue
    const stockShape = asyncKeyword(stock)
    const replacementShape = asyncKeyword(replacement)
    if (stockShape !== replacementShape) mismatches.push({ method, stock: stockShape, replacement: replacementShape })
  }
  return mismatches
}
