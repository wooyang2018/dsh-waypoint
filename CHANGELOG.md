# Changelog

## Unreleased

### Changed

- **Support local `@` references, images and `file` parts on every subagent prompt
  route.** A mirrored Session's continuation used to refuse a local `@` path and
  every `file` part before sending, a subagent start left `@` paths as remote
  text, and the browser posted child uploads to a `fileUploads` service that
  rejects a subagent-origin Session. All three paths now share one content
  planner (`packages/local-plugin/src/mirror/content-plan.ts`) whose per-route
  strategy names the capability it needs (`session.file-attachment`,
  `subagent.files`, `subagent.prompt-files`) and refuses an older host before
  reading bytes. The remote agent admits continuation `file` parts through
  `fileUploads.uploadStream` under the subtree's ordinary ancestor Session and
  gives `subagents.prompt` the stored reference; the browser bridge stages a
  mirrored child's uploads and continuation files through three plugin host-API
  endpoints, leaving native subagent refusals untouched.

## 3.0.1

### Changed

- **Target DSH 0.4.0-rc.1 and support only the 0.4 line.** The tested baseline, CI
  target, installer defaults, remote agent pins and every `engines.dsh` /
  `dsh.compatibility.dsh` / `@deepseek-ai/dsh*` peer now read `0.4.0-rc.1` and
  `>=0.4.0-rc.1 <0.5.0-0`. The coupled peers move with it: cordis `4.3.0` with
  `>=4.3.0 <4.4.0`, schemastery `3.21.0` with `>=3.21.0 <4.0.0`, and the new
  `@deepseek-ai/dsh-session-search` runtime dependency is pinned like the rest of
  the 0.4 packages. The 0.3 lines are refused by the range.
- **Follow the rc.1 Host contracts.** `WorkspaceFiles` methods now take a
  `WorkspaceLocation { hostId?, path }`, and the authorized scope is
  `{ sessionId, roots }`; `WorkingDirectoryService.set` gained an optional
  execution host and `setHost`; and a workspace's directory is resolved through
  its default environment instead of a `path` field. The mirror adapters, the
  host API, the remote agent and the contract tables are updated to these shapes.
- **Follow the rc.1 Forge face.** The generated `forgePanel` descriptor dropped
  the worktree lifecycle methods (`cancelWorktree`, `continueInProject`,
  `retryWorktree`, `stopCreation`, `worktreeBases`, `worktreeCleanup`) and
  narrowed `requestWorktree` to just `sessionId`; `FORGE_PANEL_METHODS` and the
  Forge gate now match that 30-method face, and the now-unreachable archive
  cleanup receipt routing is removed. The new `environment/change` Session event
  is classified as bookkeeping.
- **Close the remaining rc.1 contract gaps.** A mirrored workspace rename now
  returns the rc.1 `WorkspaceView` (with `defaultEnvironmentId`, the environment's
  `path`, and the later of the workspace/environment `updatedAt`); the mirror
  façade Agents implement rc.1 `Agent.wake()` by forwarding `session/resumeQueue`
  to the owning host; the `sessionWorktree` projection replaces the removed
  `forgeWorktree`; and the canonical `connection:authentication` service name is
  used.
- **Route the rc.1 worktree UI to its owning host.** `worktreeUi` (where rc.1
  moved the worktree lifecycle out of `forgePanel`) is forwarded per method:
  `WORKTREE_UI_METHODS` (10 entries, checked against the installed rc.1
  descriptor by `scripts/check/check-worktree-surface.mjs`) becomes explicit
  `forward` rows served by `worktree-ui-controller` and
  `RemoteWorktreeUiPanels`, with a native `NativeWorktreeUiBridge` on the agent
  (`/sessions/:id/worktree/call|watch`, capability `session.worktree`). Native
  failures keep their code and details; missing capability, a disconnected host
  and bridge absence are named `waypoint/worktree-unavailable` refusals. Drafts
  materialize once through the shared `materializeBlank` single-flight for
  `follow`, `revisit`, `worktreeBases` and `requestWorktree`; the five control
  actions refuse on drafts; `worktreeCleanup` is routed through an in-memory
  archive receipt recorded only after a remote archive succeeded and dropped
  when the host disconnects. The local `worktrees` safety net still refuses
  misrouted mirrored calls.
- **Sync a mirrored workspace's folders and name from rc.1's Edit workspace.**
  rc.1 keeps a workspace's directories in its default environment and its
  native Edit workspace dialog reads this machine's registry, which holds only
  the mirror's empty anchor. The plugin now replaces `uiWorkspace.editProject`
  so a local workspace still opens the native dialog while a mirrored one opens
  its own dialog reading the live title and default environment from the owning
  Host through `GET /workspaces/:id/environment`; folder checks, rename and
  writes go to `POST /workspace-resources/check` and
  `POST /workspaces/:id/environment` (capability `workspace.environment`),
  driven by four local Host API routes addressed by the local workspace id.
  The local environment row and `WorkspaceView.path` are untouched, the write
  preserves the native rc.1 codes (`workspace/environment-resources-invalid`,
  `workspace/environment-not-found`, `workspace/not-found`), rename runs
  before the folder write with no rollback, and the native
  `workspace.dialogs.directoryFlow` slot stays with DSH.
- **Mirror the rc.1 session search and working-directory projection.**
  `session/searchStream` is classified `delegate` (the rc.1 index is queried
  over the stream that the real host exposes; `session/search` no longer
  exists), and the `workingDirectoryHost` projection is owned by the local host
  as a durable replay, folding `workspace-root/change` with a host into
  `{ id, cwd }` and clearing it when no host is named. Real-service tests prove
  the mirror shadow is found by the real SQLite search index and that the
  projection folds correctly.
- **Verified on 0.4.0-rc.1.** `check --probe` reports no blockers, the full
  workspace build/typecheck/test chain is green, and the plugin loads on the
  local 0.4.0-rc.1 application and against a real native3 host.

## 3.0.0

### Added

- **Mirrored operations fail closed through a unified Surface Manifest.** Gateway
  policy, refusals, ended streams, local HTTP entry policy, Session projection
  ownership, Forge methods, managed optional bundles, title/timeline write
  boundaries, and executable Host adapter rows now live in one
  `remote/surface-manifest.ts`. A descriptor-driven
  `installSurfaceEnforcement` reads live Typert descriptors to find the real
  Cordis service key and implementation alias, extracts the addressed Session or
  Agent, and refuses addressable mirror operations with no active adapter or no
  policy. Adapter claims let the guard stay underneath a live adapter and take
  over again when that adapter withdraws. `remote/surface-executor.ts` installs
  every Host adapter from its manifest row with the typed `SURFACE_HANDLERS`
  registry; the old `namespace-policy.ts` and `projections-policy.ts` tables and
  the scattered `installChecked`/`inject` installer list in `index.ts` are
  removed.
- **Real native3 acceptance covers the same build on both ends and the mirrored
  export guard.** The `native3-mirror-acceptance` scenario provisions an
  isolated `/tmp` DSH home with `autoProvision`, proves the plugin archive and
  remote agent share one build, verifies the manifest-driven file and
  working-directory routing are active, mirrors a remote workspace and Session,
  and checks that an unauthenticated export is refused with 401 while an
  authenticated owner request for a mirrored Session is refused with 403
  `mirror/unsupported`.
- **Real browser acceptance covers continuable subagent continuation and Stop.** The
  `subagent-continuation-ui` scenario stages a mirrored parent with one completed
  turn and a real continuable child on the isolated host, opens that child from the
  native Session panel activity list (the isolated profile now installs DSH's own
  subagent UI plugin), sends a browser-authored
  continuation, and clicks the native Stop control. Remote durable logs prove the
  child received the marker and started a new turn while the parent did not receive
  it and was not interrupted (a completed child-lifecycle notification turn is
  allowed); the scripted model endpoint proves the held child request was cancelled.
- **Workspaces and all their Sessions live in a top-level Settings card.** A single **Workspaces** card
  below Hosts groups workspaces by host; clicking a workspace row expands every Session it accounts
  for, with active Sessions normal and remote-archived ones gray and tagged **Archived**. Active rows
  offer **Archive** (remote archive, then delete the local shadow); archived rows offer **Unarchive**
  (remote unarchive, then rebuild a shadow when mirrorable). The panel loads on demand and never
  writes the local archive set.

### Changed

- **Mirrored projections never present a local fold as remote authority.** When
  the owning host is unavailable, lacks the projections capability, or answers
  null for a materialised mirror, `host-process-only` keys (`plan`,
  `permissions`, `timeline`) and unclassified projection keys are removed from
  mirrors instead of falling back to the local fold. `durable-replay` and
  `local-view` keys remain local authority.
- **The mirrored HTTP guard fails closed on authentication and parse errors.**
  `/timeline/edit`, `/open-in-app/open`, `/api/session.markdown` and
  `/api/session.export` require authenticated owner admission on the
  `webServer` + `connection.authentication` scope. Missing or failing
  authentication answers 503, a refusal answers its 401/403, and malformed URL,
  JSON, or `sessionId` input answers an explicit 400/RPC failure; none of these
  fall through to the stock export/edit/open handler. Only a proven local target
  reaches `next()`.
- **Forge forwards mirror calls even when the local controller lacks a protocol
  method.** Missing native methods no longer skip installation; the mirrored
  call still reaches the remote Host, while a local call fails with the same
  `TypeError` it would have without the patch.
- **Acceptance host health probes negotiate protocol 2.** `host.wait-connected` and
  `host.connect` now send the protocol version both ends accept and require a healthy
  payload with `protocolVersion: 2`; the previous protocol-1 probe could keep polling
  after the real host was already connected.
- **Forwarded subagent activations are kept until they can be released.** The host no
  longer evicts a running DSH activation handle when its 256-receipt table is full:
  only terminal receipts are evicted, and when no terminal receipt is left a new start
  is refused before DSH creates the child (`subagent/refused` with
  `reason: RECEIPT_LIMIT_REACHED`). Settled or closed activations leave a bounded
  terminal tombstone, so a repeated `dispose` is still the accepted no-op DSH promises,
  while a truly missing handle stays `subagent/unknown-child`. The new
  `subagent.receipt-lifecycle` capability is advertised with `subagent.start`/`control`
  and required before a forwarded start; older agents are reported as outdated.
- **Subagent model selection on a mirrored child uses the host's user-authority path.**
  The dedicated child route passes the durable parent and child and returns the
  host-normalized selection only after DSH confirms persistence. All local picker
  entry points share that forwarding path without writing a local `model/selection`;
  the selector shows the normalized receipt. An unconfirmed host answer clears the
  old display and surfaces a dedicated non-retryable error rather than claiming the
  old model still runs. Older hosts without `subagent.model-selection` fail closed.
- **A mirrored subagent's Agent façade now uses subagent control instead of ordinary
  Session routes.** Prompt, steer and stop on a mirrored child go through the owning
  host's subagent prompt/interrupt routes, never the generic Session prompt/cancel
  routes that DSH refuses for subagent-owned Sessions; successful calls append no
  local events and failed interrupts surface a visible notice.
- **The reverse credential proxy forwards downstream disconnect to a streaming provider.**
  Cancelling a remote child closes its held upstream model stream instead of leaving
  that work running after the tunnel has gone.
- **Acceptance can exercise real child model turns without a provider key.** The
  scripted Messages peer supports multiple models, request rules and held responses;
  the isolated native3 e2e now covers a completed parent turn, seeded `fork` child
  and disposing the running child through the normal proxy. Its production
  credential-backed mode remains an opt-in smoke.
- **Subagent mirror identity comes from `origin`, not workspace attribution.**
  `listSessions` normalizes `workspaceId` to `null` for subagent summaries and excludes
  them from workspace-filtered lists. Local mirroring uses one placement classifier for
  periodic sync and on-demand `ensureMirrorFor`, anchors children under their parent
  even when a workspace registry lists them, converges arbitrary-depth parent chains in
  one pass regardless of summary order, warns on cycles, missing parents and malformed
  `origin: 'subagent'` summaries, validates record/header roles before reuse, and prunes
  children whose parent record is gone. `#deleteShadow` still cascades to descendants.
- **Cancelling a forwarded subagent start or failing to mirror it disposes the child
  through the dedicated activation route.** `forwardSubagentStart` accepts the
  caller's optional `AbortSignal`: a pre-aborted start makes no remote request, a
  cancellation while the host is starting the child waits for its id and then calls
  `disposeRemoteSubagent` (not a Session cancel), removes any local shadow created for the
  child, and reports `AbortError` (with `cause.cleanup: 'failed'` if disposal failed).
  Mirror-start failures, whether the child mirror returns nothing or throws, first remove
  any recorded local shadow and then report compensation as `disposed` or `failed` (with
  the original mirror failure as the error's `cause`) instead of cancelling an invisible
  Session. Local `stopForwardedSubagent` maps `subagent/unknown-child` to the new
  `subagent/release-unconfirmed` error (with `error.subagentReleaseUnconfirmed` copy)
  rather than claiming success; `awaitForwardedSubagent` keeps `subagent/receipt-lost`.

- **Mirrored terminals now run on the remote DSH instance's native terminal controller.** The waypoint
  agent becomes a thin proxy (`terminal.native`) over the process-local `typertGateway` and
  `terminalController`: PTYs, serialized screen snapshots, `ack`/`inputWindow`, writer ownership,
  quotas and `retain`/idle reclamation are native. Each browser attachment gets its own native
  attachment and ordered input queue; `terminalIdleTimeoutMs`, the agent's `@lydell/node-pty`
  dependency and the self-managed PTY/history/sweep code are removed. Locally-initiated Agent
  terminals for mirrored Sessions are refused; the remote Agent's own native terminals remain
  listable and attachable. The old `terminal` capability is retired, so mixed-version terminals fail
  closed until both ends are updated.
- **Model credentials are two per-host modes, with no profile-level seed.** Hosts that never chose a
  source now use the hardcoded `DEFAULT_MODEL_SOURCE = 'proxy'` (local proxy), so `DEEPSEEK_API_KEY`
  stays on this machine by default; configuring a local key is required before a local-proxy host
  connects. **Remote direct** now means only the remote host's own credentials: the plugin no longer
  copies the local key into the remote service environment or publishes a provider overlay for it.
  The `credentialProxy`, `copyModelKey`, and `remoteModelBaseUrl` profile keys are removed and rejected
  by `resolveConfig`; hosts that explicitly chose a source keep it.
- **Manual "Sync to this machine" now rebuilds every kept workspace from the remote.** It asks for
  confirmation, then runs **Restore mirror** for every workspace that is not removed locally or hidden,
  discarding unsent drafts and local view state. It reports rebuilt workspaces and Sessions instead of
  net additions, skips only removed and hidden workspaces (never locally archived Sessions), and the
  periodic reconciliation remains incremental. Starting a session in an unmirrored workspace now mirrors
  only that workspace instead of triggering a host-wide rebuild.
- **The tested DSH baseline moves to `0.3.0-rc.5`.** The CI target, installer/agent defaults, example
  configuration and README support matrix follow the tested runtime; no protocol version changed.

## 2.2.3

### Changed

- **Remote provisioning is smaller and stops guessing.** The installer uploads the agent package over the
  same configured `ssh` binary instead of `scp` plus an SFTP probe (`--scp` and `scpBinary` are removed);
  pnpm is used when it answers or prepared through corepack when its link exists, instead of resolving
  symlinks; Node.js is discovered through the account's login shell or nvm, never from a hard-coded
  version-manager directory list; automatic Node.js installation uses only nvm's official `install.sh`
  (no git clone path). Install and restart select `systemd`/`nohup`/`none` once at the start and record
  it in `waypoint-agent/deployment`, so a failed systemd start no longer falls through to nohup and a
  restart follows the recorded deployment. The profile lock is checked once: a dead lock is removed, a
  live holder makes the install fail immediately with `install/profile-locked` (now a permanent failure)
  instead of reclaiming processes or waiting 60 seconds. Most bootstrap failure codes collapse into the
  generic `install/failed` (exit 24), with the cause kept on stderr; only Node/npm preconditions, the
  profile lock and `install/runtime-missing` keep their own codes and localized UI. The
  `host-plugin-lock-reclaim` acceptance scenario and its fault verbs are removed with the reclaim rule.
- **README and npm metadata now lead with the product's search terms and a quick start.** The root
  READMEs and npm package README add a search-oriented hero, quick start, use cases, comparison table,
  and contents; npm keywords and GitHub topics cover AI coding and remote debugging. A 1280×640 social
  preview asset is generated by `scripts/release/draw-og.py`.

## 2.2.2

### Changed

- **A mirrored approval or question always appears in both UIs, and the `dualAnswer` setting is gone.**
  The remote Web UI used to be handed a claimed request only when a `hasLiveClient` probe said an
  owner browser was already attached, so a browser opening after the remote agent started never saw
  question cards, and the `local` escape hatch kept a second exclusive behaviour around the same
  decision. Both remote-agent bridges now always continue the waterfall after the local subscriber
  gate; the Gateway keeps the pending event for a later browser and replays it, and the local card
  can still answer first without leaving an unwithdrawable remote copy. A local `ApprovalBridge` now
  also reconciles its on-screen cards against the reconnected stream's closing `snapshot`, so a card
  the restarted host forgot closes silently instead of waiting on an answer the host rejects as
  `not pending`.
- **Native open, reveal and "open with" actions refuse paths owned by a mirrored host.**
  `installMirroredPathOpening` now patches the host-level `desktopFiles.open` and `.applications`
  surface (not the retired `sessionController` path methods). Both throw the same named refusal
  naming the owning host; `applications` no longer answers an empty list that would read as "no
  associated app". Ownership uses the shared `mirror/path-owner` rules, local paths pass through to
  the stock opener unchanged, and local paths plus local application queries keep working.
- **`release-preflight` distinguishes an unreachable registry from a retryable failure.** Its
  registry check now reads the three-state `readRegistryVersion` answer from `scripts/lib/registry.mjs`
  and exits with `UNVERIFIED_EXIT` (3) when a lookup went unanswered, matching `publish-local.mjs`.

### Fixed

- **The acceptance harness no longer leaves throwaway remote agents behind or needs a real model for the two card scenarios.** `run.mjs` now cleans an `autoProvision: true` `/tmp/waypoint-*` remote home after the run, stopping only `dsh web` processes whose `DSH_HOME` is under that root and fault stand-ins whose command line names it; pre-provisioned `autoProvision: false` homes stay untouched. The host driver gives a cold provisioning connect the same 600 s budget as the scenario's wait step and picks a loopback port Chromium will open instead of letting the OS choose a restricted one. `session-question-card` and `session-approval-card` drive the scripted model fixture's `tool_use`/`tool_result` path without `--allow-model`, and the fixture reads `tool_result` blocks structurally so `toolResultErrors` is no longer a substring guess. The shared test listener also rejects undici's port 6679, which had made the file-references test flaky.
- **The shipped bundle patch no longer advertises the removed `provisionRetryLimit` key.** The loader
  schema silently accepted and ignored it while `reconnectWindowMs` was the real budget; the dead key
  and its stale comment are removed, and a test pins every bundle config key to the live schema.
- **The documentation gate rejects bare line-number citations such as `` `:123` ``.** The rule always
  promised both spellings were forbidden; only the `file.ts:123` form was matched. Inline code that is
  exactly a colon-line or colon-range is now refused, while IP:port, clock times and `name:number`
  forms stay accepted.
- **The test-project gate now checks that library test projects include `src`.** A `tsconfig.test.json`
  with only `test` in `include` compiles tests without the module augmentations they rely on; each
  `src/**/*.ts(x)` file must now be in the resolved program. The `cordis` and `schemastery` peer ranges
  are pinned alongside the DSH range, and the dialog tests drive the `remote.directoryPicker`
  fallback for success, cancel and failure.
- **`fault.restart-remote` reads process environments through `ps eww` on macOS.** The Linux `/proc`
  reads remain; on Darwin the missing `/proc` previously left the replacement without its inherited
  environment and made the duplicate-process scan always report zero.
- **Internal mechanism pages and source comments match the current tree.** `session-events.md`
  describes `PollGatePool`'s per-host lanes and `#settleColdRemote`'s `openTurnStartSeq` check;
  `connection.md` and the `discovery.ts` JSDoc reference `isAgentReachable` and `MAX_LISTED_ENTRIES`;
  comments that pointed at the deleted `testing.md` or `fileUploads.upload` were corrected.

## 2.2.1

### Changed

- **The Security capabilities settings card is quieter and comes last.** The
  card now sits at the bottom of Remote development, each switch's consequence
  text is available from a focusable help hint instead of a permanent paragraph,
  and the profile-wide warning copy is removed.

### Fixed

- **Retiring a replaced mirror projection no longer leaves a header-only shell
  behind.** Reseeding still archives the old local id (reporting a refusal at
  warn) and also detaches it from its owning local workspace, whose raw
  accounting otherwise keeps the old shell through restarts; the old artifact
  stays on disk and no remote state changes.

- **An active workspace below a locally removed ancestor directory keeps its
  mirrored Sessions.** A remote Session attributed to a known workspace now
  follows that workspace's own active or removed state instead of having its
  `cwd` tested against every removed record. The `cwd` fallback remains only for
  unattributed Sessions and workspace ids with no local record.

## 2.2.0

### Added

- **A scripted tool-use acceptance scenario covers the rc.4 Bash change.**
  `bash-omitted-description` drives a mirrored Session through a model response
  whose `bash` tool call carries no `description`, asserts the durable tool call
  and successful result in the remote log, and checks the mirrored transcript
  and a screenshot.

- **Optional Security capabilities switches.** Settings → Remote development now
  exposes three profile-local switches for publishing remote port forwards,
  opening remote PTY terminals, and providing local model credentials to
  remotes. All default to the existing behaviour; turning one off stops its
  current activity, and the Settings page explains what remains enforced by
  configuration.

### Changed

- **The tested DSH baseline moves to `0.3.0-rc.4`.** The CI target, installation
  defaults, support statements and lockfile follow rc.4; Cordis stays on `4.2.1`.
  The adaptation probe now measures every replaceable service's stock shapes,
  compares built `lib/` packages through their dependency roots with a non-empty
  comparison count, and refuses shape mismatches before installing a patch.
  Acceptance scenarios no longer pin a literal DSH release, so a baseline move
  cannot turn unchanged scenarios into environment-invalid failures.

### Fixed

- **Mirrored Sessions with replayed references no longer fail to open.**
  Remote sequence numbers embedded in event payloads (title `messageSeqs`,
  compaction shadow ranges, image-offload targets, `command/done`
  `sourceEventSeq`) are translated to local sequence numbers through one
  `replay-references` module shared by seed, live replay and compaction
  backfill. The exact local `seq` returned by `Session.append` is recorded so
  synchronous local appends such as title pins cannot shift the mapping, and
  DSH's own reference oracle and V4 restore validator guard the contract.

- **Cold mirror mappings whose persisted local Session id is occupied now
  re-seed under a fresh id.** When DSH still holds header-only logs under the
  old local id after a restart, the rebuilt mirror keeps its remote binding,
  stores the new local id in the mapping, and archives only the old local
  projection once the new mirror has mounted. Cold ids that are not occupied
  stay unchanged.

- **New sessions no longer fail with `gateway/internal: cannot get property "tools" without inject`.**
  DSH's built-in Timeline listener reads `agent.ctx.tools` for every registered
  Agent on `agent/created` and `tools/change`. Mirror façades now mint their
  scopes from the AgentLoop service context—the same parent a native Agent
  uses—so they inherit DSH's agent dependency API (`tools`, `systemPrompt`,
  `llm`, `sessionProjections`, `sessionData`, `agents`, `sessions`) instead of
  this plugin's narrower `inject` list. The plugin declares `agentLoop` in its
  `inject` list so the runtime is available before the first façade is created.

## 2.1.0

### Added

- **A forwarded subagent start can carry an `image` part.** The part is admitted
  on the owning host through `attachments.admitPromptContent`, which mints the
  normalized reference the child's first content block cites; the `file` path
  stays on `fileUploads.uploadStream`. A separate `subagent.images` capability
  is advertised only when the host can start subagents and its attachments
  service exposes the admission, so a client refuses an image before sending to
  an agent that predates it instead of after the local transcript accepted the
  child.

- **Mirrored Sessions now forward child prompts and interrupts, and message and
  Session feedback.** New parent-addressed routes
  (`/sessions/:id/subagents/:childId/prompt` and `/interrupt`) carry the
  browser's complete request to the host's own `subagents` service; the host
  checks the child's durable parent before delivering, admits images itself and
  refuses `file` parts. Feedback writes (`/message-feedback`,
  `/message-feedback/delete`, `/feedback`) pass the host's business result
  through unchanged, including `version-conflict`; replayed
  `feedback/message-*` events rewrite `data.sessionId` to the local Session id
  so the local fold keeps them, and the client no longer blocks the feedback
  dialog or `/feedback` while `/export` stays refused. Each verb advertises its
  own capability and a host that lacks it is reported as outdated instead of
  falling back to a local write.

### Fixed

- **Records written by another build no longer block a mirrored workspace.**
  A readable `mirrors.json` / `mirror-windows.json` from a different
  `MIRROR_VERSION` is archived with its replay sidecar under
  `$DSH_HOME/waypoint/discarded/` and rebuilt from the remote catalogue with
  fresh local Session identities; only projections below the plugin's own
  anchors root are retired. Damaged records stay refused and unmodified, and a
  mapping is pruned only when both memory and the persisted Session archive
  lack the local Session.

- **A Schedule task can no longer be routed out of its mirrored workspace on
  Windows.** `relativeBelowAnchor` in `remote/schedule.ts` resolves and
  POSIX-normalizes both paths before testing containment, replacing the
  `..\\`-vs-`..\` string check that let `path.win32.relative` output escape the
  anchor and map a task's `cwd` to a directory outside the remote root.

- **A compaction backfill that fails mid-append no longer leaves half a card.**
  The already-appended prefix stays mapped and accounted for (record watermark
  and a proved range ending before the failed seq), and the checkpoint is
  dropped instead of being placed over a partial span.

- **A mirrored Session mounted over an open turn reports `running` immediately.**
  The seed does not pass through `#appendEvent`, so `#mountRuntime` now reads the
  local `turnBoundary` projection once; a seeded open turn no longer shows idle
  (or lets `whenIdle()` resolve) until the next poll.

- **A compaction checkpoint whose replace span lies outside the mirror window
  is rebuilt as a card.** `#projectEvent` now backfills the missing span through
  `event-page` under the projection lock, bounded by `mirrorMaxEvents`, before
  `#appendEvent` decides placement. The whole span is validated and appended
  atomically without moving `lastSeq` or the running state; an incomplete,
  over-budget or failed fetch drops the checkpoint as before and never stalls
  later events. Proven historical ranges are kept in `backfilledSpans` so the
  restored window is not stretched backwards.

### Changed

- **Missing agent capabilities are refused instead of silently replaced or locally
  emulated.** Catalog, command and skill reads propagate remote failures rather
  than falling back to the local registry; missing attachment, change, queue,
  archive-list, model-catalog, approval/question stream and file-attachment
  capabilities return the named outdated-agent refusal or propagate to the
  arrival path that records the event as skipped. Archive and unarchive both
  refuse when the paired capability is absent. Required wire fields are
  tightened too: `RemoteWorkspace.archivedSessionCount`,
  `ListSessionsResult.archivedSessionIds`, `HostInfo.modelRouteIds`,
  `RemoteFileStat.type` and `RemoteGitResult.timedOut` must be present, with
  malformed responses rejected by validation. Upstream installation and
  migration references are removed from the project documentation and metadata;
  the upstream copyright notice stays in `LICENSE` for MIT attribution.

- **Compatibility shims and historical current-state prose are removed while the DSH 0.3 line stays supported.** The retired `mirrorSessions` config key is rejected with a message naming `mirrorRemote`; `workspaceFiles.search` is part of the required host contract; plugin-record writes go through an injected writer instead of probing Session shape; and connected agents missing unconditional capabilities (`session.event-page`, `session.pending`, `subagent.control`) are refused as outdated instead of silently degrading. The remote agent now advertises `session.preset`, and current internals/usage docs describe only the present implementation.

- **Two non-support decisions are now recorded as final, not pending.** Windows
  remotes are explicitly unsupported, and a mirrored Session deliberately does
  not forward live tool results: its transcript already replays persisted
  `tool/result` events for the tool cards, while `sessionToolResults.watch` is a
  trajectory-inspector view over process memory that is neither durable nor
  history.

## 2.0.0

### Changed

- **Schedule tasks from every connected Host now share the stock Schedule
  manager.** Each task stays in its owning Host registry; the browser merges
  catalogs, routes edits and runs by a synthetic task id, clears ended tasks
  remote-first, and takes the largest new-session interval across registries.
  `schedule/changed` from a Host refreshes the merged view, and Schedule
  validation refusals keep their original codes across the tunnel.

- **Breaking: the plugin supports DSH 0.3 only.** `engines.dsh`,
  `dsh.compatibility.dsh` and every DSH peer now carry the single range
  `>=0.3.0-rc.1 <0.4.0-0`, with `0.3.0-rc.2` as the tested target. The 0.2 line
  is no longer supported; the compatibility shims and their documentation are
  gone. The supported baseline moves three coupled peers together (DSH packages,
  `cordis` 4.2.0, `schemastery` 3.20.0).

- **The `@` menu, terminal hand-back, tool switches and Session construction
  follow the 0.3 service faces.** The file-reference adapter patches
  `fileReferences.remoteList`; terminals forward `handBack` and implement
  `release()`; tool switches re-register through `restrict({ deny })` instead of
  a per-registration `when` predicate; Session creation uses `sessionData.create`
  → `Session.fromData` → `sessions.enter` → `sessions.announce`; `appendPluginRecord`
  is imported from `dsh-session-store`; and the agent route declares
  `auth: 'anonymous'` while trusting its own bearer-token check.

### Fixed

- **A truncated seed no longer replays inbox splices whose queue state precedes the window.**
  DSH validates a seed's `inbox` projection as one log folded from empty queues; a truncated
  window that kept a removal splice without the insertion it removed rejected the whole
  Session. `seedableInboxEvents` now folds the remaining splices against the queue the window
  can prove and drops only those that cannot apply (`mirror-seed-window.test.ts`,
  `mirror-queued-input.test.ts`).

- **Waiting for a new session to become addressable is no longer shortened by an unrelated
  Session appearing.** `awaitBlankVisible` shared one wake subscription across every attempt,
  so the first list change of any kind resolved it once and made every later attempt fire
  back-to-back; each attempt now waits for its own target id or interval
  (`blank-visibility.test.ts`).

- **The remote Web UI opens through a same-host handoff.** Every tunnel and
  forwarded endpoint has its own loopback authority (`ssh/loopback.ts`), so its
  `dsh-auth-*` cookies stay out of the shared `127.0.0.1` jar and each tunnel is
  reached on `localhost` when a host refuses every `127/8` alias. `host/web-url`
  returns a handoff page on that same host (`ssh/handoff.ts`) whose fragment
  carries the tunnel root and launch token, making the hop to the Web UI
  `same-site` for DSH's browser-trust fence.

- **Open remote Web UI requires a published launch link.** `GET /web-url` returns
  a root path with exactly one non-empty `token`, published through
  `webserver/entry-url`; without one it fails with
  `503 web/launch-url-unavailable`. The Settings action reports that failure
  instead of opening the remote sign-in page, and the previously returned bare
  `/` path is gone.

- **Agent packaging and dev installs prove which agent they ship.** The packer
  refuses an agent bundle older than its sources, the plugin packer checks its
  embedded agent matches the built asset, and `install-local.mjs` reads the
  installed plugin and embedded agent back from the profile and fails when they
  differ from the staged tarball.

- **A new mirrored session is published, not just stored.** DSH 0.3 split local
  Session construction in two, and the mirror called only the first half:
  `sessions.enter` puts a Session in the store, while `sessions.announce` is what
  emits `session/created` and lifts its read-only state. Nothing else called
  `announce` anywhere in this repository, and the two halves are separate on purpose,
  so the omission looked fine. It produced two failures that named neither cause. The
  browser's Session list is built from `session/created`, so a new blank never reached
  it: opening the draft answered `sessions.retain: unknown session <id>`, and
  archiving that row failed too. And every `append` before the announcement throws
  `cannot append before session/created completes` — for a promoted draft the first
  append is a projection, which the poll path catches and logs, so the visible symptom
  was a transcript that simply stopped growing. `#createSession` now enters, announces,
  and detaches before rethrowing when a `session/created` listener vetoes the creation,
  so a refused Session leaves no entry that can never be appended to or listed
  (`session-announcement.test.ts`).

- **A new session opens without racing its own notification, and a failed open no
  longer claims the session was not created.** `host/session/blank` answers when the
  host has announced the Session, while the browser's list learns the same id from
  `api-session/added` on a second delivery — and `openSession` resolves through
  `sessions.retain`, which **throws** for an id the list has not published. The
  adapter navigated on the strength of the answer alone, so a healthy creation was
  reported as a failure to create one. `startBlankSession` now waits, briefly and with
  a `refresh()`, for the id to be addressable (`client/blank-visibility.ts`), and the
  two failures are reported apart: `toast.openSessionFailed` for a Session that exists
  but could not be shown, `toast.createSessionFailed` for one the host refused. The
  adapter also no longer archives the draft when opening fails — the draft is real, it
  carries the preset the click asked for, and the next `+` reuses it, whereas the
  cleanup produced only a misleading notice and an unremovable row.

- **A pending draft can be archived again.** Archiving a draft that has no remote
  Session yet answered `undefined` from `archiveRemoteFor`, which the archive
  interposer read as "nothing was archived anywhere" — the same value it uses for a
  genuine remote failure. So the refusal fired, the local archive never ran, and the
  draft stayed in the sidebar while every attempt to remove it produced "check the
  remote connection and retry". Eleven such drafts accumulated in one real profile.
  The answer is now four-valued (`RemoteArchiveOutcome`): `no-remote-session` and
  `not-mirrored` continue to the local archive, only `failed` refuses, and
  `session-archive.test.ts` proves it through the shipped interposer rather than the
  service alone.

- **A host stops reporting itself as stopped while its listener is still up.** Two
  `dsh web` processes on one `DSH_HOME` both write `agent.json`, and the startup
  guard only stopped the second one from *starting*: a process that exited while an
  older one kept serving still wrote its own ending on the way out — `port: null`,
  its own pid, a `stoppedAt` note — straight over the survivor's record. Discovery
  then answered `agent/stopped` for a host whose port every connected client was
  still dialling, so it restarted the remote `dsh web` and dropped the run's tunnel,
  which reads as a host that dies on its own at random intervals. `dispose` now reads
  the file before writing and leaves alone a record that names a *different* owner
  with no `stoppedAt` (`stateOwnedByOther` in `packages/remote-agent/src/state.ts`);
  a record that says its owner stopped, or one that names this process, is still
  replaced, so an ordinary exit keeps announcing itself.
  `agent-state-ownership.test.ts` drives both sides through a real
  `RemoteAgentService` and its own state file.

- **Creating a remote workspace works for a directory that does not exist yet, and
  says why when it cannot.** `POST /workspaces` handed the path straight to DSH's
  `workspaceRegistry.create`, which only accepts one it can `realpath`: a missing
  directory threw a plain `Error`, the route layer flattened it into `internal`,
  and the Settings page rendered that as "the remote agent is unavailable" — so
  the one thing a person does at that field, naming a folder they have not made
  yet, was the one thing that could not work. The agent now resolves the path
  first (`workspace-path.ts`): `~` is expanded against the account's home, a
  missing directory is created with `mkdir -p`, a path that is a file is
  `workspace/not-a-directory` (404) and one the host cannot create is
  `workspace/directory-unwritable` (500), each carrying `details.path`.
  `workspace.test.ts` proves all three against the real registry shape, including
  that a literal `~` never reaches it.

- **A wedged remote profile lock no longer needs a person to clear it, and our own
  `dsh plugin add` can no longer leave one behind.** Three hosts were stuck on
  `agent/unavailable` at the same time — native1 for 1 h 09 m, devcloud 1 h 16 m,
  native2 **20 h 16 m** — all on the same fault: `dsh plugin add` waits on
  `profiles/<profile>/package.json.lock` with no bound of its own, and the lock
  named a `dsh plugin` whose `pnpm add` child had stopped moving (every thread in
  `epoll_wait`, no connection, a zero-byte `pnpm.log`). So killing the pid the lock
  named fixed nothing: the pnpm kept the file. Two changes answer it. The add now
  runs under `timeout` (`PLUGIN_ADD_TIMEOUT_SECONDS`, 300 s), which signals the
  whole process group, so a pnpm can no longer outlive the script that started it;
  that path fails with the new `install/plugin-add-timeout` (`exit 32`) and says a
  retry is safe. And before waiting, the bootstrap reclaims a holder it can prove
  is wedged — pid alive, command is a `node`/`pnpm`/`dsh` process, lock older than
  `STALE_LOCK_MINUTES`, cumulative CPU unchanged across two samples — by stopping
  that pid **and** the one `.plugin-manager/run.json` names. Anything it cannot
  judge it does not touch: a holder that is working, a lock that is young, or a pid
  that is some unrelated process leaves the old behaviour exactly as it was (wait
  60 s, then `install/profile-locked` naming the pid). The rule lives in
  `packages/installer/src/profile-lock.ts`; `profile-lock.test.ts` proves both
  sides against real processes, and `host-plugin-lock-reclaim` proves recovery on a
  real host.

## 1.6.0

### Added

- **`reconnectWindowMs`: the reconnect budget is a duration, not a count.** `provisionRetryLimit` measured the
  wrong thing — three tries at 1 s / 2 s / 4 s is about seven seconds of backoff, which is shorter than one cold
  `dsh web` start on every host this plugin has been measured against, so a host coming back from a reboot gave
  up while the process it was waiting for was still binding a port. The window (default 120 000 ms, `0` = never
  give up) is measured from the **first failure of one fault segment**, not from the last healthy moment, so a
  host that flaps all afternoon without one successful connection is one outage rather than several. The attempt
  cap survives as an opt-in that can only shorten the window and is off by default. The rule lives in
  `packages/local-plugin/src/reconnect-policy.ts` as a pure function with the cases that were wrong written down
  beside it. Requires no scenario special case: `host-restart-recovery` no longer has to set
  `provisionRetryLimit: 8` to survive its own restart.
- **A spent window leaves a watcher, not a dead end.** When the budget runs out the host moves to a new
  `waiting` phase and a low-frequency probe keeps asking SSH whether discovery now describes a live listener. It
  never provisions and never spends budget; it is the difference between "gave up automatically" and "will never
  notice the host came back". `waiting` is its own phase rather than `error` because nothing is wrong that a
  person must fix — and because a host parked in the previous `connecting` claimed an attempt no timer was
  making.
- **A forwarded subagent start can carry a file.** `SubagentPromptPart` was text-only, and the start route
  refused bytes with `mirror/unsupported` — honest, but a wall: a delegation that had to hand over a document
  could only describe it. The blocking assumption was that a receipt is the only way bytes reach a host's
  attachment store, and a receipt cannot cross machines. That was the wrong half of the answer. A start's prompt
  becomes a child's first `ContentBlock`, and a `file` block cites the *content-addressed reference* admission
  stored — not the wire-level receipt `sessionController.prompt` resolves. So the remote now admits the bytes
  through the same `fileUploads.uploadStream` call the prompt route makes and hands DSH the reference, while the
  prompt route keeps the receipt. The local side reads the staged file out of its own store and enforces
  `MAX_FORWARDED_FILE_BYTES` before anything crosses. Gated by a new `subagent.files` capability rather than
  folded into `subagent.start`: an agent one release behind has the route and rejects the bytes inside it while
  still advertising `subagent.start`, so only a separate name lets a client refuse the file before sending. An
  `image` part is still refused — its block needs the *normalized* reference `admitPromptContent` mints, which is
  a different admission call.
- **`host-restart-graceful`: the acceptance scenario for the bug the fault harness used to dodge.** `SIGTERM`
  makes a dying agent rewrite `agent.json` with `port: null` and a `stoppedAt`, and that state was read as "this
  host was never provisioned", so recovery ran a full `npm install` against a host whose only problem was that
  nothing was listening. `fault.restart-remote` hard-killed precisely to avoid measuring it. The graceful path
  now has its own verb (`fault.stop-remote-gracefully`) and scenario, and asserts `pidChanged` together with
  `agentVersionUnchanged`: the process was restarted, not reinstalled.

### Changed

- **Discovery distinguishes four facts instead of one.** `discoverAgent` reported every failure as
  `agent/unavailable`, which the connect path reads as "never provisioned here"; `#resolveAgentEndpoint` now
  branches on the fact. `agent/stopped` (installed, `port: null` / `stoppedAt`) is answered by restarting the
  remote, `agent/state-unreadable` (torn read) by letting the next probe answer, and only
  `agent/unavailable` (no state file at all) installs. `autoProvision: false` still means this plugin performs
  none of those writes.
- **A second `dsh web` on one `DSH_HOME` is refused at startup.** Two processes share `agent.json` and overwrite
  each other's port, so discovery reports a listener whose owner has exited — the failure that made this
  repository's first acceptance host look like it was dropping at random, and one the local plugin cannot
  prevent because it never learns about the second process until the file is already wrong. The agent now reads
  the recorded pid, checks that it is alive and still looks like `node`/`dsh`, and refuses to start with a
  message naming it (`describeLiveSquatter` in `packages/remote-agent/src/state.ts`). A dead pid, a recycled
  one, or an unreadable `/proc` does not block a start: a host wedged over a stale record is worse than two
  processes a person can clean up.
- **An acceptance run now refuses a host whose remote agent is not the build this checkout packed.** The rule
  was written down twice — in `AGENTS.md` and in `docs/contributing/testing.md`'s "the desktop app overwrites
  the agent you are testing" — and enforced by nothing, so it held exactly as long as the operator reread the
  page before every run. What it costs when it slips is a run that measures this checkout's plugin against an
  agent another DSH client pushed, where a protocol drift between the two halves reads as a product defect in
  whichever half reports it. `certify()` now reads the version of
  `$DSH_HOME/waypoint-agent/agent-package.tgz` on the host and compares it with the agent the plugin archive
  this run installs carries — the `package/assets/dsh-waypoint-agent-*.tgz` entry inside the newest
  `packages/local-plugin/*.tgz`, not the `packages/local-plugin/assets/` directory beside it. The archive is
  the authority because `pnpm build` refills `assets/` while only `release-plugin.mjs` packs a plugin around
  it, so a checkout that rebuilt without repacking ships the previous agent, and comparing against `assets/`
  would call exactly that build clean. A mismatch is `environment-invalid` before any step runs. The
  comparison is the *package*, not `agent.json`: the state file records what was installed and other clients
  rewrite it on reconnect, so a state file naming something else is a warning beside the package's verdict.
  The requirement is filled by `run.mjs` rather than written into 44 scenario files — a scenario may pin an
  older build, or opt out with `false`, and either shows up as a `scenarios.lock.json` diff. A checkout with no
  packed plugin cannot be compared against anything, so it refuses instead of passing on an empty comparison,
  and a scenario declaring `pluginConfig.autoProvision: true` downgrades a stale package to a warning: that
  run reconciles the agent to this build on connect anyway. Every verdict also carries the comparison as a
  `package.agent-build` check, so a passing run can answer "same build?" without reopening `env.json`.
- **The acceptance harness can assert a refusal, so the half of each rejection path that begins with "the host
  said no" is testable.** `run.mjs` recorded every thrown step as a scenario failure and then stopped, which is
  right for a driver defect and wrong for the behaviour: a model the remote will not serve, an archive the host
  declines, and a rename the far end rejects all *are* the exception. A step may now declare `expectError`
  with the same comparison dialect `expect` uses, against four flat observations — `code` (this side's
  taxonomy), `remoteCode` (the code the host put on the wire), `message`, and `uiKey` (the key the browser
  renders). The block is optional, and the two readings it must not blur are pinned by tests: a step that
  declares `expectError` and *returns* is a failure, because "it stopped refusing" would otherwise pass by
  comparing nothing; a step without one still fails and stops the run on a throw. `code` alone is not enough
  for a refusal that crossed the tunnel — `agent/error` is what the plugin calls nearly every remote failure,
  and `remoteCode` is what distinguishes a host's refusal from a transport fault — so the observation reports
  both. `drivers/host.mjs` grew `HostApiError` to carry them: it used to flatten the route's envelope into one
  string, which was enough to report a failure and useless for asserting which refusal it was.

- **A model the remote cannot serve is refused as that refusal, and the choice is not recorded.** The forward
  half — the host accepts a pick, `selectionSeq` grows and `promptCount` stays 0 — was covered by
  `model-catalog` and `session-model-first-turn`; the refused half had no path at all. `model-selection-refused`
  drives `host/session/model` with a provider this host does not advertise and asserts the refusal down to the
  wire code (`session/model-unavailable`) and the key the client renders (`error.modelSelectionFailed`), then
  reads the remote log back to prove nothing was written for it. `selectionFailed` now carries that wire code
  on `details.remoteCode`, for the reason `refusals.ts` reads it elsewhere: without it a declined model and a
  dropped connection are the same `agent/error`.
- **`session.prompt-identity`: a prompt keeps the identity its caller gave it, all the way to the host that
  writes the message.** A client mints one id per submission and settles its own pending echo — and retires
  the uploads it bound to that id — when a durable `user/message`, or an inbox row, comes back carrying the
  id as `source.rpcId`. `POST /sessions/:id/prompt` now accepts an optional `requestId` and records it as that
  message's `source.rpcId` instead of minting one; a caller that sends none still gets an id of the host's
  own, which is the shape a plain route caller has always used. The capability is deliberately **not** folded
  into `session.prompt`: an agent that predates the field accepts the route and the unknown key alike,
  silently mints its own id, and the caller then never sees its own id again — so a client that could not see
  this capability would send a prompt whose echo it can never settle. The two failures look nothing alike,
  which is why they are two names, and a mirror that cannot see it refuses the prompt instead of sending one
  it cannot settle. An empty or non-string id is refused (`request/invalid`) before anything is written: it
  would be recorded as `source.rpcId` and then match nothing, which reads as a prompt the host silently lost.

### Changed

- **A "make one remote route fail" switch is deliberately not built — and no longer needed.** The
  archive-failure half of `session-archive` — the remote declines, and the row stays where the user can see it —
  is now covered by `session-archive-refused`, which produces the decline by **disconnecting the host** rather
  than by injecting one. The injection would have put a diagnostic switch into the production agent, consulted on
  a hot path and answering "no" on every request of every ordinary run, and to keep an older agent from reporting
  a *false pass* the agent would have had to advertise the capability: a name in `hostInfo`, in the protocol
  table and in the export-inventory gate. `host.disconnect` / `host.connect` cost none of that: every forwarded
  operation already checks the connection first, so the refusal is the product's own. See
  `docs/contributing/acceptance.md`.

- **A draft's permission preset, approval policy and model pick are recorded on the draft, not written into its
  log.** All three used to be appended to the blank Session's own log, on the argument that no remote Session
  exists to address yet — which is true, and which answered the wrong question. Materialization *reuses* that
  log as the mirror's transcript, so each of those nodes survived as a fact the host never wrote, and
  `#transcriptBeyondRecord` then read it as remote content and raised the replay floor to the snapshot cursor:
  remote events silently skipped, plus a hole recorded where there was none. The values now live on
  `PendingBlankSession` and travel with the first prompt — the preset as the host's own `/permission <preset>`
  command, the policy through `POST /sessions/:id/approval`, the pick through the one operation that owns model
  choices — before the prompt itself, because a turn started under another preset, policy or model is a
  silently different conversation. The forwarding methods answer `forwarded | draft | not-mirror` instead of a
  boolean, which is what exposed a second defect: the approval adapter only handled a rejection, so a draft's
  policy change resolved `false`, read as success, and went nowhere at all. The cost is visible and accepted —
  an empty composer shows the deployment default until its Session exists.
- **Remote `plugin:*` records are replayed instead of discarded, and the mirror's own records are told apart by
  namespace.** `eventRole` treated the whole `plugin:` prefix as "this side wrote it", which was true when the
  only records in a mirror's log were this plugin's `log-gap` and `routing-miss` markers. A remote host commits
  its own (`plugin:worktree/created` among them), so the seed path dropped them as `local-only` while the live
  path re-appended them through a bare `session.append` — an envelope with no `ignorable` marker, which is what
  DSH's `pluginRecordOf` requires before it will read a record at all. The two mechanisms differed and the
  symptom did not: the `worktree` projection stayed empty forever, with nothing reporting it. `plugin:dsh-waypoint/`
  is now `local-only` and every other `plugin:` type is replayed as remote bookkeeping, `ignorable` travels on the
  wire (`RemoteSessionEvent.ignorable`, copied by `toWireEvent`) and onto the seed, and the live path commits
  through `appendPluginRecord` so the marker and the type grammar match what DSH itself would write. Because
  `MIRROR_LOCAL_APPENDS` now excludes foreign records, a remote one in the transcript is *detected* by
  `#transcriptBeyondRecord` rather than being mistaken for bookkeeping — the direction that costs a visible
  warning instead of a silent replay hole.
- **Renaming a mirrored workspace reaches the host that registers it.** The sidebar's rename resolved to
  `workspaces.rename`, which for a mirrored row changed only this machine's registry; nothing corrected it later,
  because `#retitleWorkspace`'s drift check fires on a *remote* title change. `remote/workspace-rename.ts` now
  interposes `workspaceController.rename`, forwards to `POST /workspaces/:id/rename` for a mirrored workspace and
  leaves the local title untouched when the host refuses, so a failure names itself instead of diverging.
- **An Agent-preset switch on a materialized mirror is refused rather than written locally.** `agent-preset/selected`
  is a Session-log fact and the log belongs to the host; the switch could never take effect there (the preset is
  fixed at creation) and the local node would outlive the mount as a fabricated fact. The blanket `delegate` was
  justified by DSH's `agent-preset/locked` refusal, which is decided from this process's view of a Session while a
  mirror's "has it started" is a replay of the host's — a guard that fires only when the two agree. A draft keeps
  the stock method, because its preset is consumed by `createSession` and is the one place the choice still means
  something.
- **The queue dock reads the host only while it is connected.** `runtime.pending` is the last answer the host gave,
  and nothing on this side could date it: a queue the host had since drained kept rendering as current input with no
  sign it was a copy. The stale-copy field `pendingAt` (written, never read) is gone, and the dock falls back to the
  replayed `inbox` projection when the host is away. A queue *mutation* still forwards and still fails loudly with
  `host/not-connected` — a write answered against a row this machine merely remembers is the divergence the
  forwarding exists to remove.
- **A permission-preset switch the host refuses now says so.** `permissionPresets.set` is synchronous in DSH's
  contract, so the refusal cannot be thrown at the caller; it stopped at a warning in the log while the picker
  reverted. It now queues a `mirrorPermissionFailed` notice carrying `{preset}`, which the claim heartbeat delivers
  to the page's own toast.

### Fixed

- **The plugin now supports DSH `0.3.0-rc.1`, and four of the surfaces it patches moved under it.** The
  baseline moves with three coupled peers at once — every `@deepseek-ai/dsh-*` package to `0.3.0-rc.1`,
  `cordis` to `4.2.0` and `schemastery` to `3.20.0` — because the new line peers `~4.2.0` and `~3.20.0`:
  moving the DSH packages alone leaves the lockfile resolving a cordis the release does not support.
  Each break below is quiet rather than loud, which is why they are one entry.
  The `@` menu's provider renamed its service from `sessionFileReferences` to `fileReferences` **and** its
  Remote implementation from `list` to `remoteList`. The Gateway resolves that *implementation* name off
  the instance, so patching `list` installs an adapter nothing calls, and the browser keeps reading the
  stock method that walks this machine's tree under a remote path. `terminalController` gained
  `handBack`; unpatched, a mirrored Session's hand-back runs against a PTY this machine does not have.
  `SessionOrigin` grew `side` and `rewind`, and the protocol's `origin` guard admitted only `subagent` —
  so one side conversation anywhere in a host's list failed the whole `session.list` answer, not just that
  row. The guard stays closed (an unknown value is still refused) through a new `oneOf` field kind.
  The Agent-tools group switches rode `register(definition, { when })`, which this release removed; they
  now re-restrict the calling scope on change, which is what `restrict({ deny })` is for.
  Also in step: `fork` stopped being `async` while still returning a promise (a declared
  `returnsPromise: true` reported a shape mismatch on every start and left mirror forking disabled),
  `SessionStore.create` split into `sessionData.create` plus `sessions.prepare`, `appendPluginRecord`
  moved to `dsh-session-store`, cordis removed `ctx.root` in favour of `{ global: true }`, and
  `AgentTerminal` requires `release()`.
  Two surfaces were re-read against the release rather than assumed. The workspace-delete copy patch
  still matches: both `delete.desc` fragments — `Its sessions will appear under Ungrouped.` and
  `其会话将显示在“未分组”下。` — and the curly quotes around `{name}` are byte-identical in
  `0.3.0-rc.1`. The terminal face grew to thirteen methods, so `files-and-terminals.md`'s "the twelve
  methods / nine map directly" counted a fact that had already drifted; it now points at
  `PATCHED_TERMINAL_METHODS` instead of restating a number.
- **A disconnected host is not an outdated agent, and the archive path said it was.** `canArchiveRemote` read
  the runtime's cached health document, which a disconnect clears, so "cannot reach this host" and "this agent
  cannot archive" were the same `false`. Two consequences, both reading as nothing happening: archiving a mirror
  on a disconnected host was refused with `error.remoteArchiveUnsupported` ("update the remote agent") and queued
  no notice at all, so the row did not move and nothing explained why; and unarchiving one took the *other*
  branch — "this agent cannot restore" — and unarchived the local Session alone, leaving the remote archived and
  still rejecting every model step, which is exactly the restored-but-dead mirror the remote-first order exists
  to prevent. The answer is now three-valued (`ArchiveSupport = 'ok' | 'not-connected' | 'unsupported'`):
  `not-connected` forwards the archive so the real `host/not-connected` refusal carries
  `error.remoteArchiveFailed` ("check the remote connection and retry") and the matching notice, and it fails
  closed on unarchive. `remote/workspace-rename.ts` had the same confusion — a disconnected rename told the user
  to reinstall the agent — and now asks `hostInfoFor` before `supportsAgent`. The same three facts are pinned by
  `session-archive-remote-first.test.ts` and `workspace-rename-remote-first.test.ts`.
- **A failed archive no longer detaches the mirror it failed to archive.** `archiveRemoteFor` detached the local
  mirror before asking the host, so a refusal left a row that was still in the list with no façade Agent behind
  it: clicking it answered `resume failed … SessionPersistenceNotFoundError`, and the retry the refusal asks for
  was against a conversation that could no longer open. The detach now happens only after the host accepted.
- **The acceptance harness's duplicate-process check could never fail, and a missing `python3` was reported as a
  dead agent.** `fault.restart-remote` ends by counting `dsh web` processes that share the restarted host's
  `DSH_HOME`, and `core.exclusive` is the assertion every fault scenario leans on: another DSH client that sees
  the host die will start its own process, which is the two-processes-one-`agent.json` condition the check
  exists to name. It compared each process's `DSH_HOME` against `$DSH_HOME` — the spelling the *plugin* uses for
  its own variable, and one that the `bash -s` script never assigns — so every process was compared against the empty
  string and the count was always zero. Two fault scenarios now declare `requires.singleProcess`, which turns
  "close the other client first" from an instruction in the docs into a refusal at certification, and
  `fault-verbs.test.mjs` pins the comparison by generating the script and reading it back: that is the only
  shape that catches a wrong variable name without two cooperating clients and a host. Separately, the harness
  reads `agent.json`, calls the agent's routes and restarts the host through `python3` heredocs, and `run.mjs`
  calls `readAgentState` before certifying — so on a host without the interpreter the read yielded an empty pid
  and `requires.agent` reported "agent.json records pid 0, which is not running", a confident diagnosis of a
  defect that was not there. That is now a certification refusal naming `python3`, and `requires.python3` is
  gone: it was never a per-scenario need.
- **A host's mirrors survive its removal, and a prompt's end frame can arrive late.** `HostsService.remove()`
  dropped the record, the runtime and the tunnel, and stopped there: `mirrors.json` still named the host, so the
  sidebar kept drawing workspace and Session rows that nothing could open — mounting one looked the host up, found
  nothing, and returned `false` with no error. The registry is now reconciled every pass, the way poll gates
  already were: a mirror whose host is absent is retired through the same path a workspace deleted on the host
  takes, keeping the record so that re-adding the same destination — `hostIdFor` is a hash of it — restores the
  history instead of rebuilding it. An empty roster is treated as "not read yet" rather than "every host left",
  because `HostStore.load` skips malformed entries instead of throwing.
- **A waiting assistant end frame outlived the mapping it was waiting for.** `pendingAssistantEnds` was emptied
  only by `#flushAssistantEnd`, which returns early when the seq has no mapping — so an entry whose seq the mirror
  skipped stayed for the life of the mount, and a later re-adoption of that number could emit an `end` for a turn
  that had already finished. Adoption now drops the entries above the new position alongside the mapping it
  already pruned, a skipped seq drops its own entry, and the table is bounded.
- **`writeStreamEnd` wrote a position it had just argued against.** The outer request handler closes a stream that
  failed after its headers went out, and it passed `0` — which under the documented contract means "replay the
  whole log" — one line below a comment explaining why `0` is a fabricated position. The third argument is now
  `number | null`: that caller passes `null`, and a client reads it as "re-read the snapshot".
- **Two installer codes were missing from the structural check, one of them permanently.** `installerCodeOf` falls
  back to reading `installerCode` off the error when the installer is loaded twice, and that fallback consulted a
  hand-written list of eight codes while the installer defines ten. `install/service-still-running` is in
  `PERMANENT_INSTALL_CODES`, so a double-loaded failure reporting it read as transient and re-ran the whole
  bootstrap forever. The list is now derived from `BOOTSTRAP_EXIT_CODES`, and both codes have card text.

### Changed

- **`mirrorSessions` is now `mirrorRemote`, because it never only covered Sessions.** Turning it off also
  stops the reconcile timer and `syncHostNow()`, so workspace rows disappear too — the name promised a
  Session-only switch that the code never had. The old spelling still works and logs one deprecation warning;
  `mirrorRemote` wins when both are set. It has to keep working rather than be dropped: this schema is not
  `.strict()`, so an unknown key is silently discarded, and a profile that had opted out would come back
  mirroring at the default `true` with nothing said. What the rename does **not** add is "workspaces but not
  Sessions" — that needs the Session half of `#syncHost` gated separately, which is a feature, not a name.

### Removed

- **The `/sessions/:id/sandbox` write route, end to end.** A preset switch travels as the host's own
  `/permission <preset>` command, which left the route with no product caller: `grep -rn setSandboxMode` found only
  its own implementation, its protocol client method, its remote-agent handler, test doubles and one end-to-end
  script. Both directions are covered by `pnpm typecheck` (an unused export and an unreferenced `AgentRoute` member
  stop compiling) and by the route-contract tests — `ROUTE_PROBES` in `packages/remote-agent/test/http.test.ts` is
  `satisfies Record<AgentRoute['kind'], …>`, and `packages/protocol/test/protocol.test.ts` asserts every
  `SESSION_ROUTE_SUFFIXES` key has a builder the matcher maps back to its kind. The end-to-end run keeps its
  remaining half: a cold Session still accepts `/permission <preset>`.

- **Switching a permission preset on a mirrored Session reaches the host that enforces it.** A preset is three
  durable keys — `permission/preset`, `sandbox/mode`, `approval/policy` — and the picker applies all three by
  calling the bare log appenders, which only append. On a mirror that produced a permission state the host
  never adopted: the picker showed one preset while the host enforced another, and because `sandbox/mode` is
  what decides whether a tool may write, the visible lie had consequences. The approval half was no better:
  `set` calls `setApprovalPolicy` directly rather than `approval.setPolicy`, so the forwarding adapter never
  saw it. The host already owns the operation — `/permission <preset>` is the command its own picker submits,
  and a mirrored Session's commands execute in the process holding its log — so the switch forwards that line
  and the replay brings all three events back. A refusal, an unparsed line and a disconnected host all throw
  with a `ui` key (`error.mirrorPermissionPresetFailed`), and nothing is written locally. The listener that
  turned any local `sandbox/mode` append into a remote write is gone with it: it existed to carry this
  preset's sandbox half, and it was the last place a value this machine had merely replayed could become a
  write of its own.
- **`reportedTruncations` is bounded.** The set that keeps a re-listing panel from repeating "this directory
  was cut" had no cap, while the miss set beside it has had one all along: a panel left open on a moving tree
  added an entry per path it ever listed, for as long as the process ran. Same `REPORTED_MISS_LIMIT`, same
  reason — deduplication needs a bound the panel's lifetime cannot outgrow.
- **Archiving a mirrored Session reaches the remote first, and a failure leaves the row where it is.** The
  local archive used to be written first and the remote call forwarded afterwards, with a failure swallowed
  into a toast. The two halves are not independent: hiding the local row is exactly what makes the mirror
  impossible to retry and impossible to see, so a failed remote call left a conversation that looked archived
  here and stayed live — possibly still running a turn — on the host, with no way back and a message the user
  could do nothing with. The remote now decides and the local row follows; a failure keeps the conversation
  in the list, which is the truth, and refuses rather than returning successfully. The notice stays, because
  the sidebar renders a refusal only for running work (`workspace/session-active`) and logs every other one:
  it carries the `error.remoteArchiveFailed` reference, so what a person reads says nothing was archived
  anywhere instead of the old "archived locally, but the remote archive failed". An agent that advertises
  `session.archive` without `session.unarchive` is refused the same way (`error.remoteArchiveUnsupported`)
  rather than archived locally — that was the same divergence spelled as "supported".
- **A prompt no longer carries a model selection; the choice is forwarded once, by the operation that exists
  for it.** The remote's `promptSession` re-runs its own `selectModel` whenever a request names a provider and
  model, so a prompt-carried selection made every single message a second writer of the Session's model. The
  value it wrote was whatever this machine had last replayed, which is stale after another client picks a
  model and stale after a restart: a conversation whose model had been changed elsewhere silently went back
  to the old one on the next message, and nothing on either side reported it. Prompts now travel with text,
  content, `mode` and `requestId` only, and `provider`/`model`/`reasoningEffort` on a prompt body are refused
  (`request/invalid`) rather than ignored — a caller that still sends them would otherwise believe the pick
  had been applied. `RemoteMirrorService.installSelection` is the one path that tells the host about a model
  change, and a materialized mirror no longer writes a local `model/selection` at all: the host records it
  and the replayed event is what this side reads back. The picker still shows the choice immediately, out of
  `pendingSelection`, which is cleared when the host's echo lands. A draft keeps its local `model/selection`
  — it has no remote Session to address — and materialization forwards it once, before the first prompt.
- **A refused model pick is reported to the person who made it, in their language.** The failure used to be
  swallowed by a prompt-path fallback that silently resent the message without the selection, so a model the
  remote could not serve turned into a turn running under a different model than the one on screen. It now
  throws with a stable `ui` key (`error.modelSelectionFailed`) that the model directory's commit path renders
  through the selector's own transient toast; nothing is recorded locally, and the trigger keeps the model it
  was showing. The machinery the old behaviour needed is gone with it — `#forwardWithSelectionFallback`,
  `#selectionUnavailable` (the catalog pre-check), `rejectedSelections`, `handlingSelection`, `selectionKey`,
  `isSelectionRejection`, and the three fixture knobs that drove them.
- **Mounting a mirrored Session no longer pushes this machine's sandbox mode over the remote's.** On
  every mount and re-attach the mirror compared its local `sandboxMode` projection with the newest
  remote `sandbox/mode` event and, when they differed, wrote the local value to the host. That
  projection is this machine's fold of whatever it last replayed, so the "repair" was a second writer
  for a fact the remote log already owns: a mode another client had just switched was silently put
  back the next time this machine opened the Session, and nothing on either side said so. The remote
  log is now the only writer, and the four symbols that existed only to read the two values apart
  (`#localSandboxMode`, `latestRemoteSandboxMode`, `sandboxModeState`, `ProjectedSandboxMode`) are
  gone with it.
- **A rename an agent cannot store on the host is refused, and nothing is written on either side.**
  `sessionController.rename` on a mirror used to fall back to the stock method when the agent did not
  advertise `session.rename`: the sidebar changed, the call reported success, and the next replayed
  `session/title` overwrote the name — the exact failure this interposer exists to prevent, one layer
  down. The capability check now lives in `renameRemoteFor`, where the Session is known to be a mirror
  (the interposer has to let drafts and ordinary local Sessions through, so it cannot refuse without
  first deciding which kind it holds), and a disconnected host is answered separately (`host/not-connected`,
  retryable): a capability lookup answers "no" when there is no health document, so the two must not
  collapse into "reinstall the agent" for a machine that is merely offline. A draft the user named makes
  the same check *before* the first prompt creates the remote Session — an agent that cannot take the
  title would otherwise spend the user's first message on a conversation the host's own titler renames
  on its own schedule — so nothing is created, the prompt is not forwarded, and the draft keeps the name.
  Once a remote Session exists the hand-off stays best effort and reports what it could not do, because
  refusing from there on would strand that Session live and invisible.
- **A title this machine pinned is no longer read as remote content the record lags behind.** Pinning is
  how the local title service is made to stand down on a mirror, and a pin is a `session/title` this
  process appended. It was not in `MIRROR_WRITES_TOO`, so `#transcriptBeyondRecord` read the next
  re-attach's pin above `localSeqAtLastSeq` as remote content the record did not account for, raised the
  replay floor to the snapshot cursor — silently dropping every remote event that arrived in between —
  and recorded a `record-behind` gap where there was none. The same hole opened for a draft renamed
  locally and then materialized, because the record materialization creates starts with nothing
  accounted for. `session/title` and `session/title-llm-request` join the set; the cost of being wrong
  the other way is only a missed detection, since a *remote* title the record lost replays a second time
  and a repeated title folds to itself. The pin stays: DSH's `onUserMessage` and `ensureFallback` stand
  down only on a user-sourced title, and `rename` is the only entry that writes one, so deleting it would
  have the local title service write titles and spend model calls for a conversation this machine does
  not own.
- **Cancelling a mirrored turn writes nothing and stops nothing; the host's own `turn/end` is the end.**
  `cancel()` used to answer on this side: it appended a synthetic `turn/end` and set the local Agent idle,
  and the remote's own `turn/end` then had to be filtered out of the replay so the same turn was not
  closed twice. That made the local log a second writer of the one fact the remote owns — a synthetic
  event is the same type as a real one, so no later consistency pass can tell it apart — and it needed
  `closedTurns` to remember which ends it had invented, while the stop button disappeared from a turn the
  host was still running. `mirror/recovery.ts` and `isClosedTurnEnd` are gone, and `turn/end` leaves
  `MIRROR_WRITES_TOO` for the same reason `user/message` did: above the recorded floor it is now exactly
  what it looks like. The backstop `abandonedTurnEnd` protected — a prompt the remote accepted and never
  started leaving `running` true forever — survives as a *report*: a caught-up cold remote whose
  projection shows no open turn can no longer be running, so the mirror stops reporting it and stops
  following. That is reversible and writes nothing. A prompt cancelled while in flight is no longer
  reported as a failed prompt, and `awaitingTurn` is no longer cleared by a cancel: an end for an older
  turn arriving afterwards must not be read as the awaited turn's end.
- **A prompt is recognised by the identity it carries, and the three tiers of resemblance are gone.**
  The mirror appends no prompt of its own, so what remained of the pairing was a guess: `pendingUsers`
  matched the replayed `user/message` by text, then by an attachment signature (`type:mediaType:name`),
  then by the ordered *kinds* of the non-text parts. Every tier existed because a local copy had to be
  matched back, and every tier was a guess about what the remote is entitled to change — it re-encodes an
  image on admission, it sanitizes a display name — so a strict tier missed and a loose one claimed a
  message another client had sent: a cancelled prompt's leftover entry swallowed the next same-text
  message. The forwarded `requestId` is now the whole of it, and `attachmentSignature`,
  `attachmentShape`, `promptSignatureFromRemote`, `promptShapeFromRemote`, `promptTextFromRemote` and
  `pendingUserIndex` are gone with the local copy. `user/message` also leaves `MIRROR_WRITES_TOO`: it
  was listed for the optimistic append that no longer exists, and keeping it there would read a real
  replay gap as the mirror's own bookkeeping. A prompt the host accepted now leaves no entry behind at
  all, so the table cannot grow with every message ever typed.
- **The queue a mirrored Session shows is the remote Agent's, not a local copy.** Enqueueing, editing,
  removing and steering a pending message used to be answered by this side: `createMirrorInbox` appended
  its own `agent/inbox/spliced`, `turn/end` flushed that list to the host, and `updateQueue` edited it in
  place. The reason recorded for not forwarding the mutation was that "the remote has no such item to
  find" — which was circular, because the id was minted here only because the queue was kept here. A
  queue written locally cannot be the queue the remote will run: a restart forgot it while the dock kept
  showing it, nothing could edit or send it, and two clients disagreed without either being wrong.
  The host now owns it. `POST /sessions/:id/queue` forwards the mutation to its own
  `sessionController.updateQueue` (so the item id is one it minted), and `GET /sessions/:id/pending`
  reports the queue plus a plan selection that is waiting for its next pre-step — that half never reaches
  the log at all, so no replay could produce it. Both ride new capabilities, `session.queue` and
  `session.pending`; an agent without them falls back to the replayed projection for reads and refuses
  the write rather than editing a local copy. `agent/inbox/spliced` is now replayed as bookkeeping
  instead of dropped, which is what makes that projection the queue's durable history. The costs are
  stated in `docs/internals/sessions.md` rather than glossed: one round trip per enqueue, and the queue
  is only as fresh as the last poll when the host cannot be reached.
- **`compaction/start` and `compaction/end` are replayed, and the "noise" role is gone.** They were
  dropped on the argument that a local copy would claim a transaction this log cannot run and leave the
  Session answering `busy` forever. Half of that is right — `start` *is* a lock, and DSH scans backwards
  for an unmatched one — but the lock is inert in a mirror, which never compacts: automatic compaction
  rides `agent/pre-step`, which only `dsh-agent-loop` dispatches, and a mirrored `/compact` is forwarded
  through `session.command` rather than run here. Dropping the pair also cost something nobody had
  traced: the client's `trajectory-compaction` and `stats-compaction` folds both need `start` as their
  start role, so every mirrored compaction was missing from the trajectory and stats panels while the
  chat card rendered. The half-pair worry does not survive the writer either — a failed compaction closes
  its own lock in its `catch`, so only that `end` append itself failing leaves an unmatched `start` (a
  disk fault), and a snapshot is a contiguous slice of one log both ways. One consequence is recorded
  because it is surprising: desktop profiles mount `product-analytics`, which reports a
  `context_compression` event on `compaction/start`, so a replayed start double-counts the *remote's*
  compaction in analytics. `isMirrorNoise` is renamed `isInjectedContext` and now only drops injected
  model context, because that is the one drop that remains and it is about an event's source, not a
  class of types.

### Fixed

- **A queued approval whose host had already answered it reopened a card that could never be accepted.** The
  approval queue was append-only: it had no `snapshot` frame at the end of its replay, no reconciliation, and no
  ceiling, where the question bridge has all three. So an approval the remote Web UI answered first — or one the
  host lost when it restarted — stayed queued, and the next mount flush opened a card whose answer the host
  rejects as `not pending`. The stream now ends its replay with the ids the host still holds, the bridge keeps
  only those, and `MAX_PENDING_APPROVALS` bounds what one Session may hold before it mounts. Cards already on
  screen are untouched: those are closed by the replayed `approval/decided`, which carries the reason a
  membership check cannot.
- **A notice about one Session was destroyed while the user was reading another.** `takeNotices()` returned the
  whole queue and cleared it, and the client then showed only the entries matching the Session on screen. The
  rest had already been removed, so a "remote archived" or "rename failed" line for conversation B was lost the
  moment a claim was made from conversation A — before the 60 s TTL or the five-entry cap could mean anything.
  Delivery is now scoped to the Session the claim names.
- **Disconnecting a host left it counting down a reconnect that had been cancelled.** `disconnect()` cleared the
  error but not `retry` or `detail`, and the card renders `retry` first — so a disconnected host kept showing
  "retrying, attempt N" and then the stage it stopped in. `#scheduleReconnect`'s give-up branch already cleared
  both together; disconnect now does too.
- **A failed restart parked the host in `error` instead of retrying.** `provision`, `upgrade` and the
  model-source switch each schedule a reconnect from their catch; `restart` did not, so a transient failure —
  an SSH hiccup during the script, a host slow to come back — left the card waiting for a person. That is the
  one outcome a restart button exists to avoid.
- **A host whose provisioning is suppressed said only that it had failed.** A permanent installer failure is
  remembered rather than retried, correctly — but the card showed the original error and nothing else, so a
  user who had just fixed the host pressed Connect, saw the same sentence, and had no way to learn that the
  retry had been suppressed rather than failed. `HostRuntime.installBlocked` carries the code and the card
  explains it, naming the two actions that clear it (a reinstall, or a successful remote Node.js install).
  Removal drops the record too: the id derives from the SSH destination, so re-adding inherited "do not retry"
  from a host the user had just changed something about.
- **Poll congestion on one host delayed mirrors on every other one.** `MAX_CONCURRENT_POLLS` was a single
  process-wide FIFO, so forty mirrors on a slow host occupied every lane and a healthy host's mirrors waited
  behind them. The symptom points the wrong way — the *second* host looks slow, and nothing suggests a poll
  limit — and the obvious fix (raise the number) is the one the limit exists to prevent. Polls now take a lane
  from their host's gate first (`MAX_CONCURRENT_POLLS_PER_HOST`, 2) and the process gate second (4, unchanged,
  because the event loop and the hosts' log reads are shared).
- **An operation nobody classified on a mirrored Session ran on this machine.** The namespace policy table was a
  transcription of what the adapters do, not an input to them: `policyFor()` had no production caller, and a
  method no adapter took fell through to the stock local implementation — a write the host never sees, driving
  local behaviour until somebody notices days later. It is now refused with a named `mirror/unsupported`.
  Deliberately untouched: a slot an adapter already took, a namespace no adapter has ever classified, and
  anything not Agent-addressed.

### Changed

- **Six more replaced Host services are shape-checked, and five say why they cannot be.** `installChecked` has
  compared a method's arity and async-ness since it was written, but only `workspaceFiles` passed a table; every
  other adapter was name-checked, which is half the contract — a shifted parameter list or a synchronous method
  made `async` leaves the replacement installed and silently wrong. The shapes come from
  `scripts/dev/capture-stock-shapes.mjs`, which fetches the pinned release. `fs`, `subprocess` and `sandbox`
  export an `abstract class`, whose members emit no runtime property at all, and `workingDirectory` and
  `workspaceChanges` are composed as plain objects: `UNMEASURABLE_STOCK_SHAPES` records that per service, so
  "no table" does not read as "forgotten".
- **`mirror/service.ts` gave its record file and its seq decision a single owner each.** `mirrors.json`'s format
  is `mirror/record-store.ts` now — the class keeps what to persist, not how — and the four copies of "is this
  event next?" are one `#projectEvent` returning `duplicate` / `past-gap` / `projected` / `skipped`. The
  coupling check's `#hosts` budget was 34 while the measured value had been 31 since the last narrowing; it is
  31 now.
- **`MAX_LISTED_ENTRIES` and `MIN_TOKEN_LENGTH` are declared once.** Both were literals on each side of the wire
  — the local listing cap and the remote agent's independent `2_000`, the local token check's `< 16` and the
  agent's named constant — and the local comment claimed "both read this value so the cap cannot drift" while
  the agent read nothing of the sort. `scripts/check/check-limit-duplication.mjs` keeps them converged, and it
  compares **names** rather than values: the first version compared values and reported six unrelated
  coincidences such as `STEADY_MS = 500` against `MAX_DIRECTORY_ENTRIES = 500`.

- **Archiving a mirrored Session reported a missing feature on a host where it worked.** `session-archive`
  and `session-unarchive` addressed "some Session row" —
  `[role="treeitem"]:has(button[aria-label^="会话"])` plus `.first()` — and in a workspace holding more
  than one Session that is a different row, so `Ctrl+Alt+A` archived a neighbour while the assertion
  watched this run's: `contains` stayed `true`. Measured on a host cleaned of 370 leftover test Sessions
  (19 in the workspace): the keypress raised "会话已归档，可撤销或筛选已归档会话", the listed count fell
  21 → 20, the archived set grew 7 → 8, and this run's Session was untouched.

  Three separate faults, each of which alone produces that false red, measured one at a time:

  - **A collapsed workspace group renders no rows**, and `data-row-key` is a document-wide selector, so
    the wait succeeds as soon as *some* group is open. The expansion now addresses this scenario's own
    workspace by state rather than `:has-text("dsh-waypoint-")`, which matches every leftover test
    workspace on the host and expands whichever renders first.
  - **The selection lags the DOM by a frame**: pressing the shortcut immediately after the click acts on
    the previously selected Session. One screenshot between them settles it.
  - **A Session with a live turn is not archived.** The wait stopped at `user/message`, which the host
    writes when it accepts the prompt — a whole turn before the model answers. Both now wait for
    `turn/end`.

- **Two goal scenarios asserted a round count the model chooses.** They created a goal, waited for
  `turn/end` — by which point that round had already run — and then asserted `goalRounds: 0`,
  `goalRoundsStarted: 0` and `goalPhase: "active"`, i.e. "just created, nothing happened". Across four
  runs `goalRounds` was 1, 1, 2, 1: the numbers move because they count the rounds the model decided to
  take. `goalRoundsStarted` is not the same quantity either — it is read from the last `goal/change`, so
  a `create` change names 0 however many rounds have run since (measured `goalRounds: 2,
  goalRoundsStarted: 0`), and asserting it `>= 1` asks the host for a field it never claims. The
  invariant these scenarios exist for is directional: a change may not claim more rounds than the
  transcript holds goal-sourced messages for (`goalRoundsShort: false`, true on every one of those runs).
  The assertions now state that, plus `goalRounds: { min: 1 }` so it is not vacuous.
- **A mirrored Session's goal banner froze permanently and never recovered.** The replay filter dropped
  every `user/message` whose source was not a human, on the theory that a non-human source means
  injected model context. That held for every producer that existed when the rule was written and for
  none added since — and DSH's goal continuation appends exactly such a message for each round, which
  is the only thing that carries the round counter. With it dropped, a `goal complete` declaring
  `roundsStarted: 1` reached a strict fold still reading `0`, which latched
  `goal complete does not preserve the current counters and timestamps` and then answered every later
  goal event with the same state. What made it expensive is that nothing looked wrong: the frozen value
  is a valid-looking goal, so the banner kept claiming the goal was running while the host had finished
  it, every edit or clear was refused on the host as a stale revision, and reopening the Session
  re-derived the same failure from the same log. The filter is now an explicit allowlist of injected
  context rather than an exclusion rule, so a source this build has never heard of is kept — an extra
  card is visible and harmless, a dropped event is unrecoverable because the replay floor has already
  passed it — and a dropped conversation message now warns once per Session instead of logging at debug.
- **A mirrored Session's prompt no longer exists twice over its own lifetime.** `#sendPrompt` appended
  the user's message to the local log *after* awaiting the forward, so the bubble the user was looking
  at was a local fact the host had not confirmed — a second copy of a message the remote owns, kept in
  the same log the replay writes into. Everything expensive about it follows from that one duplication:
  the echo had to be matched back to it by text, then by an attachment signature, then by a looser
  attachment shape, because the remote is entitled to re-encode an image or sanitize a filename; a
  cancelled prompt could leave an entry that claimed the next message; and when the echoed
  `turn/start` arrived during the send, the local order became prompt-then-turn-start, which no
  `turnOutline` can read a preview out of. The mirror now appends nothing before the host answers. The
  message the user sees is the replayed one, in the position the remote wrote it, and the wait is a
  round trip — accepted, because the alternative is two writers of one message and a reconciliation
  problem that cannot resolve itself.
- **A loopback address in a transcript never published its port.** The interceptor resolved its anchor
  with `event.target.closest('a[href]')` from a `document`-level capture listener, and a transcript
  renders inside a shadow root: the click arrives **retargeted** to the host element, so `closest()`
  walked the host's own ancestors and found nothing. The handler returned at its first guard and the
  browser followed the anchor's `target="_blank"` to the raw remote address — nothing on this machine.
  It is now resolved through `event.composedPath()`, with `closest()` kept for synthetic events. Why it
  survived is worth more than the fix: every case in `link-forwarding.test.ts` constructed its event
  with the anchor in `target`, a shape a real click never produces, so twenty passing cases covered a
  feature that did not work.
- **A `keep-alive` gate did not leave its application running.** The one acceptance check that needs a
  person — a native file picker, because the preload's `pathFor` bridge answers only for a file the
  operating system handed the application — stops on a gate that is supposed to leave the app open.
  Three independent reasons it did not: the child's output was piped to a stream this process owned and
  died of EPIPE when the gate exited; the child was not detached on Windows and was killed with its
  parent; and `--resume` had no step loop, so the post-gate steps could never run and the gate recorded
  no endpoint to re-attach to. The log now goes to a file descriptor the child owns, the child is
  detached on both platforms, and a resume re-attaches to the same window.
- **A killed pnpm no longer makes every later install fail before pnpm starts.** `dsh plugin add`
  refuses to run while `.plugin-manager/run.json` names a package run it believes is alive, and it
  decides that with `kill -0 <pid>` alone. Once the recorded pnpm is killed and the kernel reuses its
  pid, that test answers "alive" forever, so each retry returned "process N … is still running" and
  never spawned pnpm — one observed host had failed this way since 19:13. The bootstrap now judges the
  record the way it already judges `web.pid`: a pid that is gone, or whose command is no longer
  `node`/`pnpm`, is cleared before the add. A record whose pid cannot be named (no `ps`, or an empty
  answer) is left alone rather than deleted, so a live run is never unguarded.
- **A run that fails after removing the provider overlay no longer leaves the host unbootable.** The
  bootstrap and restart scripts removed `waypoint-agent/model-routes.json` near their top and only
  rewrote the launcher near their bottom, so any failure in between — a failing `npm install`, the
  remote profile lock, a timeout — left a systemd unit that passed `--patch` on a file that no longer
  existed. `dsh` makes a named overlay compulsory and aborts startup, and `Restart=always` turned that
  into a restart every 3 s: one observed host cycled 41 times and never reached the step that would have
  repaired it. The overlay is now always written, with "publish nothing" expressed as the empty patch
  list `[]`, and written to a temp file that is renamed into place, so an interrupted run leaves either
  the previous overlay or the new one. A failed write stops with `exit 31`
  (`install/overlay-write-failed`) before the start block instead of starting a host that cannot boot.
- **The systemd unit stops after five failed starts instead of retrying forever.** `Restart=always` with
  no ceiling hid the one error line under hundreds of restarts; `StartLimitIntervalSec=60` /
  `StartLimitBurst=5` ride out a transient failure and leave a real misconfiguration in `failed`, where
  its log is readable.
- **"Restart remote DSH" failed on every container host, and told the operator to reinstall.** The
  button ran `systemctl --user restart dsh-waypoint-agent.service` over SSH. That command is correct
  only for a `systemd` deployment, and a machine with no reachable user manager — a container, most
  commonly — is a `nohup` deployment the install path had already fallen back to: `daemon-reload` was
  what failed during the install, so the unit was never the thing running. The restart then exited with
  a bare `4` whose only advice was "use Reinstall or restart the remote DSH manually", which is minutes
  of `npm install` to restart a process that is running the whole time.

  It now goes through the installer's own restart script (`RemoteProvisioner.restartRemote`), the same
  one a model-source switch uses: that script decides from the deployment actually on the host —
  rewriting and restarting the unit where there is one, re-running the nohup launch where there is
  not — and installs nothing either way. `packages/local-plugin/src/remote/restart.ts`, whose whole
  content was that one command, is gone; a second hard-coded copy of the start policy is how the two
  paths drifted apart in the first place.

  The restart also re-publishes the model environment and the provider overlay. Both are read only when
  the process starts, so a restart that dropped them brought the host back healthy and unable to answer
  a single prompt. And the 90-second readiness poll after the script is now a margin rather than a
  second wait: the script already waits for the state file the new process writes, so a second wait
  could only time out where the first had already succeeded — which is exactly what `remoteStart: none`
  did, since that mode starts nothing at all.

- **A mirrored Session whose goal projection froze now says so, and recovers by being reopened.** The
  strict fold latches its first failure for the life of the log, so no appended event is ever read
  again: the banner keeps showing a valid-looking value while the host has moved on, and only a fold
  built from a fresh log gets past it. The cause was this side's replay filter, not the host's log —
  which is what makes recovery ordinary: a mirrored Session holds no persisted log, so reopening it
  re-seeds from the host snapshot, and the corrected filter then folds it cleanly. A mount and a poll
  therefore report the latch once (`toast.mirrorGoalLatched`) and otherwise leave the Session alone.
  Nothing is rebuilt behind the user's back: the remedy already exists, costs one click, and does not
  replace the conversation they are reading with a Session under a different id.
- **The goal banner now offers Resume for a mirror whose automation is armed on the host.** `activation`
  exists only in the process running the conversation, and a *replayed* `goal/change` always folds to
  `disarmed` — deliberately, since it is what keeps this side's round driver from treating a mirror as
  drivable. The banner reads it through a new `host/session/goal` route instead of the local fold, so a
  goal whose rounds are being driven remotely no longer looks paused here. The in-process read keeps
  its synchronous local answer, because the three callers that hold it (`dsh-tool-goal`'s completion
  authority, the `/goal` command, and the round driver) depend on that shape and on seeing *this*
  process's activation.
- **The acceptance harness covers the surfaces a person clicks, not just the routes behind them.** The
  suite had eighteen scenarios, nine of them `ui`; it now has thirty-seven, twenty-seven of them `ui`,
  and every one runs against a real host in a throwaway `DSH_HOME`. The new scenarios are the host card
  (expand, disconnect and reconnect, the overflow menu and its two-click removal, the Node.js probe, and
  a restart on a `nohup` deployment that replaces the process), the Settings panel (Agent tools toggles, the
  armed-but-unapplied model-source switch, removing a host), workspace creation **through the real
  dialog**, Session rows (rename, unarchive, stop, two turns, a model selection travelling with the
  first turn), the remote file panel, typing into the remote terminal, and the create dialog with no
  host connected at all.
- **`state.view`, `ui.count`, `ui.attr`, `ui.ensure`, `ui.popup`, `ui.keyboard` and `remote.write`**, and
  `requires.noHost`. Each exists because a user-visible fact had no observation: the plugin's own state
  document flattened for assertion, a count (the only honest way to assert an absence), an attribute (a
  toggle's `aria-expanded` is the answer, not a screenshot), a re-open for a container DSH re-mounts, the
  window a click actually opened, real keystrokes for a terminal, and a fixture file on the host so a
  file panel can prove it reads the remote disk.
- **`session.snapshot` answers `title`, `model`, `selectionSeq` and `promptCount`.** The first three are
  Session-log events a mirrored row renders but never shows as text of its own; `promptCount` counts
  what a person typed, because `userMessageCount` also counts the three `<system-reminder>` messages
  DSH injects per turn — one prompt answers 4, and a scenario asserting `=== 2` against that field was
  asserting the reminder count.
- **A mirrored Session's approval and question now appear in both UIs, and either may answer it.**
  `approval/request` and `user-questions/request` are Cordis waterfalls: the first listener to settle a
  request vetoes every later one, and this plugin's bridge is `prepend`ed so it runs first. Claiming the
  request therefore took it away from `dsh-api-remotes` — the listener that forwards it to the host's
  own browser — so exactly one UI ever showed the card, and opening the remote Web UI showed nothing at
  all. A mirrored Session is a *view* of a conversation running on the host, so a pending decision holds
  in both places and nothing here can know which window the user is reading; `dualAnswer: both` (the new
  default) claims it **and** fans it out, and the first answer wins. `packages/remote-agent/src/fanout.ts`
  owns the race; three details carry it. The request's `signal` is replaced with a child controller
  *before* `next()`, because `dsh-api-gateway` projects that field and aborting the parent would cancel
  the tool call instead of withdrawing the remote card. `next()`'s rejection is handled on the spot,
  because a withdrawal rejects the forwarded event and an unhandled rejection is a process exit. And a
  `next()` that answers `unavailable` immediately is *not* a decision — with no owner Client the chain
  fails closed, and treating that as a refusal would revoke a card a human was looking at. Closing the
  other side needed no new protocol frame: DSH already records the outcome in the Remote Session log
  (`approval/asked` + `approval/decided`, or the `tool/result` that closes a question), the mirror already
  replays both, and `#noteRemoteAnswer` closes the local card from that — at the cost of up to one poll
  interval (`mirrorPollMs`, 1.5 s by default) when the browser answers first. `dualAnswer: 'local'`
  restores the previous exclusive claim, and a Host whose Gateway offers no `hasLiveClient` probe falls
  back to it automatically. Plan review is covered by the same change: `EXIT_PLAN_MODE` asks through
  `userQuestions` with `intent.kind === 'plan-review'`, so both renderers draw their plan panel.

## 1.5.1

### Added

- **A `--driver desktop` scenario runs in the real DSH Desktop application.** The acceptance harness
  could only ever render a page in Chrome: `startHost` booted `dsh web` and navigated a browser at it,
  so "which driver" and "which host renders the page" were the same question, and the desktop shell —
  whose `window.open` is refused outright — had no automated coverage at all. `drivers/page.mjs` splits
  that decision out of the host lifecycle, and `drivers/desktop.mjs` supplies the other half: an
  **isolated** application, with its own `DSH_HOME` (which decides the profile, via
  `resolveDesktopPaths`) and its own `--user-data-dir` (which decides the Electron instance, via
  `requestSingleInstanceLock`), so a run never touches the operator's application. Both facts were
  measured rather than assumed. The plugin reaches that profile through `install-local.mjs`, the
  documented path for a profile the CLI refuses.

- **`ui.open-web-ui` asserts the consequence each host actually has.** A browser opens a popup
  Playwright can see; the shell refuses every `window.open` and turns an http(s) navigation into
  `shell.openExternal`, which no process here can see. The verb therefore requires a navigation with
  the right URL on `desktop` and a popup with *no* navigation on `web` — both directions, because
  "the other carrier was used" is the shape of the defect: before the fix the action produced neither.

- **`"gate": "keep-alive"` stops a run without closing the host.** A gate normally tears the host down
  first, since `finish` exits and `process.exit` skips the cleanup. The one check that needs a person —
  a native file dialog `setInputFiles` cannot reach — needs the application they are about to click
  in, so this variant leaves it running and records `keptAlive.home`/`logPath` in `resume.json`.

### Changed

- **`desktop-check.mjs` is gone, and its two halves are scenarios.** The record/verify pair used to be
  hand-run around a native pick; `desktop-attachment` is now one scenario with a `keep-alive` gate
  where the person works, and `ui.composer` plus the existing `session.snapshot` fold the verdict. The
  shipped page `docs/internals/desktop-vs-web.md` is gone too: its capability table moved to
  [adapting-to-dsh-releases.md §7](docs/contributing/adapting-to-dsh-releases.md), where it is
  re-checked on every baseline move because the facts live in `app.asar`. What remained became
  executable instead of prose.

### Fixed

- **A ctrl-click on a loopback link did nothing inside the desktop app.** This is the same carrier bug
  as the Settings action below, on the transcript's path: a click that asked for its own tab skipped
  the sidebar and steered the window it had claimed, and the shell refuses every claim. So the click
  published a forward, got `null` back, and opened nothing at all. `deliverForwardedUrl` now routes
  the new-tab case through `deliverNewTab`, which still prefers a delivered claim and falls back to
  the shell's navigation — the one carrier that needs no window.

- **"Open remote Web UI" did nothing inside the desktop app.** The action resolved the tunnelled
  URL, then steered a window it had claimed before the request — correct in a browser, where
  `window.open` is only legal while the click's activation survives. The desktop shell, however,
  installs a `setWindowOpenHandler` that answers `{ action: 'deny' }` for every URL and routes
  http(s) to `shell.openExternal` instead, so the claim **always** answered `null` and the whole
  action boiled down to closing the placeholder it had just been refused: the button spun, stopped,
  and no tab appeared. It had worked before v1.4.0, when the code simply called `window.open` with
  the final URL; the claim-then-steer rewrite that fixed the browser case left the shell with no
  carrier at all, and nothing in the suite noticed because every case ran under a plain browser
  double.

  A refused handle is not the same as no carrier. The shell's main window cancels any http(s)
  navigation that is not the app's own origin and hands it to `shell.openExternal`, which is the
  same external tab the claim would have opened — and `location.assign` needs no transient
  activation. `open-browser.ts` now exposes that as `navigateToShell`, gated on
  `desktopShellPresent` (the `dshDesktop.browser` product bridge, which only the shell's main frame
  has) because in a browser profile the same call would replace the DSH page with the forwarded
  address. Both the Settings action and the transcript's loopback links use it, as a last resort
  after the sidebar and the claimed window.

### Added

- **The desktop shell's capability gap is written down.** Two bugs of the same
  shape — a browser behaviour the desktop shell does not have — were each found by a user rather than
  by the suite, because the client's test doubles model a browser where the popup is allowed. The page
  tabulates which capabilities actually differ (read from `app.asar`) in
  [adapting-to-dsh-releases.md §7](docs/contributing/adapting-to-dsh-releases.md), names the one reliable
  way to detect the shell, and states the double each new case needs: a browser double whose `open` succeeds,
  one whose `open` is refused, and a shell double, because only the third can regress this class.

- **The host doubles are a shared fixture rather than a copy per suite.** `test/support/host-double.ts`
  defines "a browser profile" and "the desktop shell" once and exports them in the two shapes suites
  need — sandbox surfaces for a suite loading the built bundle, globals for one importing source.
  `open-web-ui.test.ts` now runs each case on a stated host instead of a hand-assembled `window`, and
  covers the shell for the first time: the claim is *attempted* before the URL lookup on both hosts,
  steering happens only in a browser, and a navigation happens only in the shell.

- **A local folder pick is covered on the desktop path.** `pickLocalDirectory` tries the shell's
  `__DSH_DIRECTORY_PICKER__` bridge, then `uiWorkspace.pickDirectory`, then the Host-side picker; only
  the middle one was reachable from the suite, so deleting the desktop bridge left everything green.
  Four cases now pin each path, the cancelled pick, and a failing picker reaching the dialog.

### Fixed

- **"Copy path" said nothing when the clipboard refused the write.** Two menu entries copy a value and
  they had drifted: **Copy remote Session id** reported a refusal through a toast, **Copy path** passed
  the rejection to a handler with an empty body, so the entry's only visible result was nothing — which
  reads as a dead menu item. Both now call one `copyText`, and both report the same way. The refusal is
  not hypothetical on either host: a browser rejects the write outside a secure context or after a
  denied permission, and the shell grants everything except `media` but can still refuse.


## 1.5.0

### Added
- **The three checks `docs/contributing/dead-code.md` promised now exist.** The page's whole
  value is that it licenses deleting something a reference search cannot see — "find its entry
  and name the check that still covers it" — and three of those checks were not there. Its
  dot-class entry credited `discovery-panel.test.ts` with asserting every `dshwp-dot-*` class
  when that file asserts two of the six, so deleting `.dshwp-dot-connected` left the suite
  green. Its patch-contract entry claimed a method quietly dropped from an installer "must
  still fail", which `checkPatchContract` cannot do: it reads the *live service*, so a dropped
  assignment leaves the Host method untouched, the contract reports `active`, and that one
  method serves the local implementation with no log line. Its peer table stated a count in
  prose, and had already been wrong once. `panel-class-coverage.test.ts` compares the stylesheet
  against `HOST_PHASES` and `MirrorWorkspaceState` in both directions — a phase without a rule
  fails, and a renamed phase's leftover rule fails too, with `disconnected` recorded as a
  deliberate fall-through rather than an accident. `patch-contract-coverage.test.ts` installs
  every adapter against a double and requires `replaced ∪ kept ∪ added === REQUIRED_*`, so the
  dropped-assignment case is now a failing test naming the method; it also pins the three
  distinct behaviours a missing method produces (refuse, decline, throw), which a single
  assumption would have frozen wrong. `peer-partition.test.ts` declares the eight peer-only
  entries and the two non-optional peers as sets. The page was corrected rather than trusted:
  the client-proxy entry now says plainly that "there is no proxy" is a **review judgement**
  with no test behind it — no test can prove an absence — while keeping the two tests that do
  prove the host-side adapter hands back bytes, and dropping the two that only stub `readBytes`.
- **A protocol response shape is declared once, and its guard is generated from that
  declaration.** Each composite type was written twice — an `interface` in `types.ts` and a
  field-by-field guard in `validation.ts` — with nothing connecting them. Adding a field to the
  interface compiled, the guard kept accepting payloads without it, and a call site that types the
  field as present read `undefined`; the symptom is a host card missing a column, found by comparing
  two files by eye. `schema-fields.ts` now holds one table per shape and `guardFromShape` builds the
  guard, and `schema-fields.test.ts` reads the interface through the TypeScript compiler and compares
  both directions, so "added it to the interface only" is a failing test rather than a bug found a
  quarter later. Deliberately not `@deepseek-ai/schemastery`: it is already a dependency of two
  packages and would do this, but `@dsh-waypoint/protocol` has no runtime dependencies and is imported
  by all three others, so it would reach every consumer's bundle for four kinds of check.
  `HostInfo` and `RemoteWorkspace` are converted; shapes whose guard carries a cross-field rule stay
  hand-written and say why.

- **The installer's generated shell is now parsed, and optionally linted, before it reaches a host.**
  `packages/installer` builds ~500 lines of bash out of TypeScript literals, and nothing had ever
  executed or parsed the result: six test files asserted on the rendered *text*, which proves a line
  was written and says nothing about whether the script is a script. `check-rendered-shell.mjs` runs
  from `pretypecheck` and puts every produced script through `bash -n`; CI adds a `shellcheck` report
  on the same artifacts. The two are deliberately different strengths — `bash -n` catches a template
  that lost an escape, and the report catches the behavioural class it cannot see (the `&&` list that
  aborted a `set -e` script was syntactically perfect). `renderSystemdUnit` is excluded because it
  produces a unit file, not shell.
- **`check-test-projects.mjs` covers every package, not just `local-plugin`.** The gate asserted the
  world split for one package and left `protocol`, `remote-agent` and `installer` with
  `"include": ["src"]` only, so **36 test files were compiled by nobody** and their fixtures could
  drift from the services they double without failing anything — invisible because `tsx` strips types
  at run time. Each of the three now owns a `tsconfig.test.json`, the gate requires its program to
  cover every `*.test.ts`, and it requires the package's own `typecheck` to execute that project: a
  config nothing runs is the same green lie as no config. Six real fixture drifts surfaced the day it
  was added and are fixed here.
- **`ClientClaimState` owns the three tables a client claim reads.** Visible Sessions, queued notices
  and pending open-claims answer one heartbeat and nothing else, so they move out of
  `RemoteMirrorService` into `mirror/client-claim.ts`. The boundary is the table, not the feature
  name: `reportVisibleSession` keeps its approval flush, remount and archived-notice warning in the
  service because those are behaviour, while this class only answers "is it visible". The public
  surface is byte-for-byte unchanged (71 members).

- **One function decides which namespace a directory name belongs to.** `classifyDirectory(cwd, platform,
  world)` in `mirror/anchor-path.ts` answers `anchor`, `remote` or `unknown`, and it matches the local anchor
  **first**: on POSIX an anchor is itself an absolute path, which is why the copy that tested a leading slash
  first sent a client directory to the host in 1.4.0. `remote/fs.ts`, `remote/subprocess.ts`,
  `remote/working-directory.ts`, the forwarded subagent start and the `@`-reference gate all call it now, the
  four inline anchor comparisons are gone, and the platform is a parameter — so the POSIX shape is provable
  from a Windows machine, which is the machine this repository is developed on.
- **`pnpm typecheck` refuses a raw `/`-prefix path test outside that module.**
  `scripts/check/check-path-decisions.mjs` scans the session mirror and the remote adapters, names the file
  and line, and fails when its own allowlist entry stops being used, so the next copy of the defect is a
  build error rather than a release note.
- **CI runs the local-plugin and remote-agent suites on macOS.** Neither the maintainer's Windows machine nor
  the ubuntu `verify` job can speak for the third platform, so a `/var` symlink or a pty prebuild difference
  had no run that could see it.
- **The mirror's coupling gate now measures the class, and what it measured is a released fact.** The
  check `scripts/check/check-mirror-coupling.mjs` was written to catch the defect that made seven
  refactor attempts undo themselves — a body that moves to another file but still needs the same three
  fields has not been split, and the size of the file says nothing about it. It is worse than useless
  while it under-measures, and it under-measured four different ways, each of which made every count
  **smaller**: a getter and its setter shared one `Map` key and lost half their fields; a member written
  on one line was never swept; a getter read without parentheses was not counted as a call; and the
  brace scan that fixed the second defect began on the declaration line, truncating every member whose
  wrapped signature carries braces in its *parameter types*. "Measured no problem" is satisfied by
  measuring nothing, so the suite stayed green through all four. The parser separates methods from
  fields, counts `readonly #field`, normalises CRLF, starts a body at the parameter list's closing `)`,
  and the real-file case asserts what was measured — more than a hundred methods, a widest reach past
  thirty fields — so a measurement of nothing fails. The verdict is separated from the measurement,
  and the four hubs are pinned as budgets rather than described, at `#ctx` 4 / `#hosts` 34 / `#state` 2 /
  `#runtimes` 27: lowering one is a diff that has to name what it removed.
- **The class holds named seams instead of the composition root.** 88 call sites read
  `this.#ctx.logger.warn(…)`, four emitted through a `this.#ctx.emit as unknown as …` cast whose
  receiver had to be the composition object, and fourteen passed the whole root into a helper that
  needed one service — each is a reason a method can never be moved out, and each is the mechanism
  seven earlier splits ran into. Logging is one captured field, the event bus is one seam answering
  `on`/`rootOn`/`emit`, the host roster answers the two questions that need no tunnel, three getters
  answer one table of the durable record each, and the projection and attachment readers declare the
  narrow source they actually consume. `#ctx` holders went 72 → 25 → 4, where the four that remain are
  the constructor and the two Agent constructions (`createScope(ctx, this)` needs a real composition
  object) plus one method that has to ask for the attachment store.
- **An accessor is not a holder, and counting it as one left the metric blind to the change it was
  written for.** A method that names `#ctx` to reach one service is coupled to the composition root; a
  getter whose body *is* that lookup exists so nobody else has to name it. Counting both read `#ctx` at
  28 before and after a commit that removed six couplings. Accessors are excluded, and the exclusion is
  itself covered — disabling it reds both the fixture case and the real-file case.

### Fixed

- **A member's body starts after its parameter list, not at its name.** Counting braces from the
  declaration line truncated every member whose wrapped signature carries braces in its *parameter
  types*: `async forwardFork(request: { readonly atSeq?: number }, …)` closed the count before the body
  opened, so `forwardFork` measured 3 lines of 78, `#promoteNativeDraft` 2 of 75 and `startBlankSession`
  3 of 27 — and a truncated member reports no fields and no calls, so every holder count above it read
  low. Rebaselining is the proof it was wrong: the hubs returned to 34/27, the values the check
  reported *before* an earlier "correction" that had been published as a fix and then used to reason
  about three methods' `async` keywords. That reasoning happened to be right; the evidence for it was
  this bug. ([#5](https://github.com/wooyang2018/dsh-waypoint/pull/5))
- **A published release's download check could not tell "not propagated yet" from "the registry never
  answered".** `tarballIsDownloadable` is the other half of the three-state publish lookup, and it had
  no test: the loop read a failed `npm view` as "not propagated yet", so a refused connection burned
  the whole ten-minute wait and then reported a healthy release as broken. A failed lookup aborts with
  the raw reason now, and a case drives it.
- **An `@` path this machine cannot read was forwarded as text instead of being refused.** The rule
  ended with `(await readLocalFile(path)) === undefined` — "unreadable here, therefore the host's" —
  which turns every mistyped path into a silent forward, and derives a host from a path, the one
  inference `docs/internals/mirror-host-resolution.md` forbids. A path the remote `@` menu produced is
  the host's, and `remote/file-references.ts` now records each candidate it hands out; everything else
  keeps the local reading, so an unreadable local path is a refusal that names it. The contradiction
  this resolved was only visible on POSIX: on Windows `isLocalAbsolutePath` filters a `/…` spelling out
  of the candidate list before anything is decided, which is why two suites encoded opposite
  expectations and both passed.
- **The publisher treated "could not ask the registry" as "not published", and published again.** npm
  refuses to overwrite a version, so an operator learned about a transient network failure after the
  dangerous step. `classifyViewFailure` already told a 404 from a failure to ask; it lived in the
  preflight and the publisher never used it. It moves to `scripts/lib/registry.mjs` and answers three
  ways, and `unknown` aborts with the raw stderr and a distinct exit code — 1 means "run it again",
  and this is the one state where running it again is exactly what must not happen.
- **scp put the remote path into the spec unquoted, and whether that was safe depended on the local
  client's version.** Legacy `scp -O` hands the path to the remote login shell as one string, so a
  space splits it and an apostrophe fails outright; SFTP carries it in a length-prefixed field and
  splits nothing, and quoting it would corrupt that. Measured on a real host: `-O` exits 0 on a host
  with no sftp subsystem, which is exactly why a silent fallback is worse than a refusal. The upload
  now probes the subsystem and refuses with the reason.
- **A missing client bundle read as nineteen broken cases.** The guard was already right — it compares
  mtimes, names the source file that is newer, and prints the build command — but a correct diagnostic
  repeated nineteen times is, in a summary, indistinguishable from nineteen failures. `fail 19` was read
  that way twice, by an agent and by its lead. The check now runs at file scope, so the suite reports
  one setup error naming the stale bundle.
- **The systemd case verified a template, not the unit a host receives.** `renderStartBlock` emits the
  unit through an unquoted heredoc, so `$DSH_HOME` is expanded by the installing shell and
  `renderSystemdUnit`'s return value legitimately does not verify — which is what CI printed
  (`Missing '='`, `WorkingDirectory= path is not absolute: $DSH_HOME`) while the same case passed on a
  developer machine. It expands the template the way the install shell does, and keeps a negative
  control so it cannot pass by verifying nothing.
- **A mirrored workspace rooted at `/srv/project` claimed `/srv/project-backup`, and the test that
  should have caught it only tested the helper.** `f4a1a7c` fixed this same confusion in
  `contextForPathOnHost` by extracting `remoteRootContains` — and, in the same commit, dropped the
  trailing-slash normalisation from `#longestEnclosing`, leaving a bare `path.startsWith(root)`.
  `remotePathClaimants` is what every adapter asks before it touches a remote path, so a sibling
  directory with a shared prefix was attributed to the wrong host, silently, and only for that one
  spelling. `remote-root-contains.test.ts` tested the helper in isolation and passed: the helper was
  never the broken part. The regression now asks the question at the call site, with two records whose
  roots share a prefix, and the pre-fix answer is `['host-a']` where `[]` is correct.
- **A full disk ended a mirror stream permanently, and nothing re-armed it.** `#followStream` awaits
  `#save()` inside its try block, so a failed record write threw out of the loop and ended the SSE
  subscription for good — the only symptom was messages that stopped arriving. `#save` is now split
  into `#saveCritical` (the record is unusable) and `#saveAdvisory` (a sidecar window file could not be
  written), `runtime.persistDegraded` records the second case, and `#detectDivergence` reads it so a
  degraded persist is not later reported as a remote cursor that went backwards.
- **A queued prompt the host had already accepted was reported to the user as failed.** In
  `#deliverQueued`, `#reportPromptError` ran one line *before* `if (accepted) return`. `#sendPrompt`
  can still throw after its `onAccepted` callback for three local reasons, so a prompt already running
  remotely produced a "Cancelled" toast — the exact reading the method's own comment says it exists to
  prevent. The guard moved above the report, and the accepted path leaves a debug line so the fault is
  still traceable.
- **`pnpmVersion` was the one configured value interpolated into shell without quoting.** It landed
  inside six double-quoted strings in the bootstrap prelude; a value containing a quote rendered six
  executable `curl` lines. It goes through `shellLiteral` like the other five values, and the five
  later sites read the single quoted assignment.
- **`migrate` used Node's exit code 1 for "nothing to do", which is also what Node returns for every
  uncaught error.** A corrupt manifest therefore read as a clean tree and the install proceeded beside
  the stale entry. The sentinel is 3, which no failure path shares.
- **The Chinese panel rendered the SSH side's English sentence verbatim, one line below a banner that
  was already localized.** `discovery.error` crossed the wire as a bare `string`; it is now
  `{ code, params }` and goes through `ERROR_CODE_KEYS` via a `localizedCode` helper the panel and the
  banner share.
- **Enter in the workspace path field started a second create while the first was running.** The
  button beside it was disabled on `busy`, but the field cannot be disabled without losing the draft
  the user is typing, so the guard belonged in `add()` — the panel's single busy slot is its one lock
  and the button was only its visible half.
- **`settings.hostsUnit` was an empty string in English, leaving a dangling space, and no check could
  see it.** The i18n test compared the two dictionaries by key set only. It now compares placeholders
  in both directions and refuses an empty value; the key became a counted template,
  `settings.hostsCount`.
- **A remote tool call that needed approval hung forever when the local plugin was disconnected.** The
  approval bridge registers a `prepend`ed `approval/request` listener, so returning without settling a
  request is not a "no" — it claims the request and starves the chain's own answerer (the remote
  browser carrier), and `approvalTimeoutMs` defaults to 0 because DSH itself has no timer. With no
  local bridge attached, nothing could ever answer. `#askApproval` now checks `hasApprovalSubscriber()`
  first and returns `next()` when nothing is listening, which is what `QuestionBridge` had done from
  the start. `streamApprovals` registers the stream it opens and unregisters it on close, so
  attaching is what makes the bridge claim again. `bridge-subscribers.test.ts` pins both bridges in
  both directions — delegating with no subscriber, claiming with one, and returning to delegating
  after the last stream detaches.
- **A poll and an SSE stream could project the same remote event twice, and write `lastSeq` back to a
  smaller value.** Both arrival paths decide "this seq is unprojected", `await` a change-summary fetch
  and an attachment fetch, then record the position — and nothing serialized those three steps, so the
  second loop could slip into the await, project the same event, and advance past it; the first loop
  then resumed and wrote its stale value. Two symptoms, both silent: the transcript gains a duplicate
  event, and the next pass re-reads a range it had already consumed. `#detectDivergence` cannot see it,
  because its question is whether the *remote* log went backwards. The tables now have one owner
  (`mirror/event-projector.ts`: the seq map, its proved range, the skipped set, the change-announcement
  map) and one lock per mirror (`mirror/projection-lock.ts`) that covers the whole
  decide → fetch → append → record unit rather than just the append, because the awaits are where the
  interleaving happened. Both paths share `#advancePosition` and `#skipEvent`, so they cannot diverge on
  what "consumed" means. `mirror-projection-lock.test.ts` fails without the lock — with three remote
  messages in a two-message conversation — so the regression is pinned rather than described.
- **A cold Session was read as "the turn finished" and had a `turn/end` written for it that the remote
  never sent.** `snapshot.live` reports whether the *remote* keeps an in-memory log, which after a
  restart is false for every Session — including one still running there. The poll treated that as
  proof the turn was over, closed it locally and set `running` false. The write is irreversible, and
  because it carries the same event type as a real one, `#restoredMapping`'s pairwise check accepts it,
  so no consistency pass can find it afterwards; the user sees a finished transcript and no stop
  button while the remote keeps working. The local end is now written only when the mirrored log's own
  `turnBoundary` reports no open turn, and a cold Session with one open says so instead of ending it.
  The backstop stays: a prompt the remote accepted but never started must not leave `running` true
  forever, so a cold, fully-caught-up Session whose log shows no open turn is still closed. Note
  `openTurnStartSeq` is `number | null`, not optional — a guard written against `undefined` passes
  every test and decides nothing, which is what the first version of this change did.
- **A remote `@` path outside the mirrored workspace was refused as an unreadable local file on POSIX.**
  `#isRemoteReference` decided ownership from `localPossible`, but that is a statement about
  *spelling* — on POSIX every `/…` could be a local name, so it was true for a remote directory too
  and excluded nothing on the platforms this product targets. A path the remote `@` menu offered from
  outside the workspace was then read here, the read failed, and the whole prompt died with
  `mirrorLocalPathUnavailable`. The decision now asks whether this machine can actually hold the file:
  a real local file is still read and forwarded as bytes, and a remote-only path travels as text for
  the host to resolve. The platform is now a constructor seam (`RemoteMirrorService(ctx, hosts,
  config, clock, localFiles, platform)`), for the same reason the clock is one — the POSIX arm of a
  path decision is otherwise unprovable from the Windows machine this repository is developed on, and
  the first version of this test passed against the bug for exactly that reason.
- **A dismissed workspace dialog still reported its finished create.** The create and
  cancel controls are parked while a submission runs, but cancel stays live on purpose — a
  remote create can wait on a slow host — so the request can finish after the user left.
  `report.settle()` is the claim that makes exactly one outcome reach the flow owner, and
  `local-created` and `remote-created` called it and then reported anyway: a surface
  already told "cancelled" heard a second terminal callback, and the legacy path opened a
  Session in the sidebar for a workspace the user had abandoned. Both branches now honour
  the refusal. `submitWorkspace` and `DialogReport` are exported so the claim is testable
  without driving a fake modal; `workspace-add-cancel.test.ts` asserts both directions —
  silence after a dismissal, and a single report while the open still owns it.
- **The Settings panel's "this is gone" assertions could not fail.** Five `settings.*` keys
  were deleted from both dictionaries when the manual SSH-target form, the header refresh and
  the rediscover action were removed, so `assert.equal(rendered.includes(key), false)` was
  true no matter what the component did — it had stopped proving anything in the release that
  removed them. The render-based absence checks are replaced with the replacements they
  should be asserting (the discovered section and its hint, the rescan control), and a
  `retired settings copy` suite now checks the claim where it is decidable: the key stays out
  of both dictionaries and out of every `src/client` file.
- **A live stream frame advertised the wrong cursor.** The follower has two ways to
  produce an `event` frame, and only one published the position *after* the event. The
  replay path calls `cursor.accept(event)` and then reports `cursor.next`; the live path
  reported `cursor.next` as it stood before accepting, so the frame named its own event
  instead of the position following it. A client that resumes from the cursor — the mirror
  does — re-requested the event it had just received. The duplicate is filtered locally, so
  nothing broke loudly; the cost was a wasted round trip per live event and a resume point
  that disagreed with the replay path for the same log.
- **A git child lost `HOME`, so a remote `commit` could not find its identity.** `childEnv`
  started from a four-entry constant instead of this process's environment, so Git could not
  read `~/.gitconfig`: `commit` and `merge` — both on the allowlist — failed with
  "Author identity unknown" on a host where the same command works from a shell. `PATH` was
  missing for the same reason, which hides Git's own helpers. The base is now the ambient
  environment with `GIT_ENV` applied over it; `CLIENT_LOCAL_ENV` still filters the *forwarded*
  overlay, because those two rules are about different sources and conflating them is what
  produced the empty base. `childEnv` takes the ambient environment as a parameter so both
  halves are provable without depending on the running machine.
- **`plan` now prints the script `install` would really run.** It assembled the tarball
  path from the configured `dshHome` while `install` names the location after the remote
  shell expanded `~`, so the two strings differed whenever `dshHome` was not already
  absolute — the normal case. `plan` asks the host once (`printf` on the configured
  directory) and renders from that answer; a failed probe **throws** rather than falling
  back to the old guess, because a preview that silently approximates is the problem it
  was meant to solve. `renderPlanScript` is split out so the rendering is testable
  without a host. This changes `plan` from offline to requiring a reachable target.
- **The client bundle test no longer depends on the directory the runner started in.**
  `client-bundle-fixture.ts` resolved `lib/client.js` from `process.cwd()`, so running a
  suite from the repository root looked for `<root>/lib/client.js` and died on a bare
  `ENOENT` naming a path nobody recognised. It anchors on the fixture's own location now,
  and a missing bundle says `Run pnpm -F dsh-waypoint build` instead of naming a file.
- **`workspace-delete-copy.ts` was rewritten around what it actually assumes.** The
  sentence it corrects is DSH's `delete.desc`, and there is no supported override: that
  package's `locale/*.json` holds only `meta`, and `dsh-client-locale`'s `register()`
  throws when a namespace already has the locale. Both facts were read out of the
  installed application bundle rather than assumed. The rewrite records the assumptions
  in one `DSH_COPY` table, matches the sentences DSH really ships — the Chinese claim
  previously differed by one character and never matched — replaces a whole sentence with
  a whole sentence (the old code left the subject in place and produced "Its sessions Its
  sessions will be archived…"), and documents the upgrade checklist in
  `docs/contributing/adapting-to-dsh-releases.md`.
- **The Settings and delete-copy suites no longer build their input out of the
  implementation.** Both asserted on text assembled from the module's own exported
  constants, so changing one byte moved input, expectation and implementation together
  and the suite stayed green while the real UI stopped matching. Inputs are now the
  verbatim strings DSH ships, and the retired Settings keys are checked where the claim
  is decidable — the dictionaries themselves.
- **`process.platform` is a parameter of the path-decision adapters.** The POSIX arm of
  every namespace decision is unprovable from the Windows machine this repository is
  developed on, which is exactly where the historical defects live. `installRemoteFileSystem`,
  `installRemoteSubprocess` and `installRemoteWorkingDirectory` now take the platform, and
  `apply` passes one value to all three so they cannot disagree. Two reads are deliberately
  left: `ssh/command.ts` asks what the running kernel does with a shebang, and
  `anchor-path.ts` only resolves through a link when the injected platform is this
  machine's.
- **A directory named by its local anchor reaches the host translated.** `workingDirectory.set` forwarded the
  caller's spelling verbatim, so a `cwd` taken from the Session's own header — the anchor — asked the host to
  change into a directory that exists only on this machine. It is now classified first and translated; an
  anchor belonging to another host is refused instead of being sent to the wrong machine, and a relative or
  local-only spelling still travels verbatim for the host to validate.
- **`canonicalPath` resolves through a link even when the last components do not exist.** `realpathSync`
  answers for a whole string or not at all, so a path that no longer exists returned its unresolved spelling
  and was then compared against a *resolved* anchor. A child of an anchor therefore stopped matching the
  anchor itself as soon as the two spellings differed — macOS (`/var/…` is a symlink) and any Windows
  junction are the shapes that exist. The longest existing prefix is resolved now and the tail appended.

### Changed

- **`client.ts` sent only the fields it listed, and `body` was typed `unknown`, so a new request field
  was dropped in silence.** The earlier schema work fixed the *response* side, where a guard returns
  `value is X` and the compiler never learns which fields that boolean checked. The request side
  looked covered because each parser's return type *is* the interface — true for a required field, but
  `PromptSessionRequest`, `ForkSessionRequest` and `StartSubagentRequest` were also re-enumerated by
  hand in `client.ts`, where nothing type-checks the object literal. Adding a field compiled, was
  omitted on the wire, and no test could see it: an unsent field cannot fail a `deepEqual` on what was
  sent. All three now spread the request and delete what must not cross, so a new field is sent by
  default, and the regression iterates the interface through the TypeScript compiler rather than
  restating it.
- **The agent's HTTP layer dispatched 53 route kinds from two `switch` statements and a set, and a new
  kind shipped as HTTP 405.** `AgentRoute` had grown past what three hand-kept structures could track
  in step; a route added to the union but not to the switches fell to `default: methodNotAllowed`, so a
  correct implementation answered "wrong method" — which reads as a client bug, and the log said the
  same thing for a genuine 405. One `satisfies`-checked table replaces all three, making an unhandled
  kind a compile error, and a test enumerates every kind and fails if any refuses its own method.
- **The bootstrap generator was one 809-line module holding eight jobs.** Shell quoting, the systemd
  unit, three shell preludes, the model-route and proxy-environment blocks, config validation, the
  268-line bootstrap script, and the start blocks all lived in `bootstrap.ts`, so a change to the
  prelude and a change to the unit diffed against each other. It is now `shell.ts`, `unit.ts`,
  `prelude.ts` and `script.ts` behind an 84-line façade, verified as a pure move: every block is
  byte-identical to its base line range, and every rendered artifact hashes the same from both trees.
- **`replaceMethods` checked method names but not their shapes.** `patch-contract.ts` verified that a
  service still exposed the methods being replaced, so a DSH release that changed a signature without
  renaming anything would displace the adapter with one that takes different arguments — every patched
  call silently misaligned, and the upgrade checklist the only defence. Adapters now declare arity and
  whether a method returns a promise; `checkStockShape` compares that against the live service and
  leaves a mismatch unpatched with a log line naming it, and a test asserts the declarations against
  the installed prototypes so a `DSH_TARGET` bump that moves a shape fails the suite.
- **Event classification lived in two tables and a third hand-written filter, and they had drifted.**
  `MIRROR_LOCAL_APPENDS` and `isMirrorNoise` described overlapping sets, and the seed filter spelled
  out `event.type !== 'request/header'` because neither table expressed it. `eventRole()` is one total
  function returning `'remote-surface' | 'local-only' | 'noise' | 'bookkeeping'`, both predicates and
  all four call sites read it, and the exhaustiveness test enumerates `SessionEventMap` so a new event
  type cannot be silently defaulted.
- **Widening casts had no backstop.** 41 `as never` / `as unknown as` in nine files, concentrated where
  a fixture or a service double is forced into a shape it does not have — the failure mode the
  repository's typed fixtures exist to prevent, reintroduced one cast at a time.
  `check-type-assertions.mjs` runs from `pretypecheck` and grants permission **per file**: an unlisted
  file with a new cast fails, and an allowlisted file that no longer contains one also fails, so a
  permission cannot outlive its reason.
- **The rendered-shell gate's `SHELLCHECK_BLOCKING` switch changed a word, never an exit code.**
  Findings were collected into a separate array that only produced a message; the blocking list came
  from `bash -n` alone, so setting the constant to `true` would have been a no-op.
  `renderedShellOutcome()` now decides both, the 27 findings this tree produced were fixed to zero —
  four genuine and one documented false positive on a file downloaded after render — and the switch is
  on. The semantic half still only runs where shellcheck is installed, which CI guarantees and this
  machine does not.
- **Three GNU-only tools would have failed on macOS, and nothing had ever run the installer tests
  there.** `sort -V`, `readlink -f` and `base64 -d` in the bootstrap and node scripts, with
  `verify-macos` running only the two package suites. `portable.ts` provides `dsh_version_sort`
  (awk-derived numeric keys plus plain `sort`), `dsh_real_path` (a bounded POSIX `readlink` walk) and a
  probed base64 flag; the CI job runs the installer suite now, and the regression uses BSD shims so it
  fails on Linux rather than only on the platform that lacks the tools.
- **The client's largest file had no test on its dialog, and the promotion poll had none at all.**
  `workspace-add.ts` (1195 lines) opens the create-workspace modal and the directory browser; both were
  reachable only through `installWorkspaceAddMenu`, which nothing imported. The poll that promotes a
  newly created workspace had the same shape of gap in `index.tsx`. Both are covered now, without a new
  test harness: the dialog uses the mutable fake-DOM pattern `client-workspace-loading.test.ts` already
  established, and the poll was extracted into `promotion-poll.ts` so its scheduler and document are
  injectable.
- **The i18n suite compared key sets and nothing else.** A key whose English value was empty passed, so
  `settings.hostsUnit` shipped as `''` and rendered as a dangling space; a placeholder present in one
  language and renamed in the other passed too. The check now compares placeholder names in both
  directions and refuses an empty value.
- **`settle(renderer, () => true, 10)` waited for nothing in particular.** The predicate was a constant,
  so "wait until this holds" had degenerated into "spin ten ticks" — enough on a fast machine and a
  coin flip under load. It polls the real condition now, and a timeout fails with the last rendered
  tree instead of silently continuing.
- **The client-bundle fixture now refuses to test a stale bundle.** 62 suites load the gitignored
  `lib/client.js`; when it lagged `src/client`, the tests measured code that was not in the tree.
  `loadClientBundle` compares the bundle's mtime against the newest client source and fails with the
  build command, which caught a `HostActionMenu.tsx` change during the same session that made it.
- **`forward-transport.test.ts` asked the machine's real `ssh` whether a closed port was closed.** The
  assertion was `instanceof Error`, which cannot distinguish a refused connection from a missing
  binary, a bad config, or a host that answered. It uses a stub now and asserts the `code`, the copy,
  and the stderr, with a separate case for spawn failure.
- **The documentation is grouped by reader, and the pages describe only the current
  implementation.** Twenty-one flat files under `docs/` became `docs/usage/`,
  `docs/internals/`, `docs/contributing/` and `docs/design/`, because a reader who wants to
  operate the plugin and a reader who wants to change the mirror were both scrolling the
  same list. `docs/specs/` became `docs/design/`: the two records keep their reasoning —
  the rejected alternatives and what each would have cost — and drop the version stamp,
  the requirement numbering and the implementation slices, which described a plan that no
  longer exists. Every page also drops its change history: a paragraph that explained what
  the code used to do now explains why the current shape is the one to keep, since a reader
  arriving today cannot act on the former and the CHANGELOG already records it.
  `check-docs-links.mjs` follows the move, and the two READMEs name the new paths.

- **`MirrorClock` moves to the leaf that already documented it.** `attribution.ts` and `client-claim.ts`
  each imported `service.ts` — the largest module in the package — for a two-member interface, and
  together with `agents.ts` that formed a type-only cycle of three files. The cycle cost nothing at run
  time; the declaration was simply in the wrong place, and `types.ts` had already named this clock as
  the reason the `contracts.ts` half could not close. `service.ts` re-exports it, because three test
  files reach for it in the same statement as `RemoteMirrorService`.
- **The four longest methods were long because they are decision sequences, not because they reach a
  lot of state.** After the hubs came down they had not shortened by a line; measured, each names at
  most three private fields but calls six to twelve named steps, so extracting a block into another
  file would immediately need that sibling chain. `#poll`, `#sendPrompt`, `#mountRuntime` and `#syncHost`
  each gave up one named step — `#settleColdRemote`, `#forwardWithSelectionFallback`,
  `#enterAgentScope`, `#mirrorSubagentDag` — and the sequence they represent is now the thing a reader
  reads. Two of the four had no coverage at all: deleting `#settleColdRemote` outright left the suite
  green, which is what added the two cases that now assert `running` and `stopped` rather than the
  absence of a write. Where a block had no test that would bite, the commit says so instead of implying
  one.
- **The line-count budgets are gone, because they served a goal the project no longer holds.** Three of
  the five budgets existed to make `service.ts` smaller, and chasing the number produced concrete harm:
  comments deleted to fit lines, twice, and "extract a named step" fighting "keep the method" on cost
  rather than readability. What remains is measurement without a verdict — every method's reach and
  every field's holder count are still printed — plus the four hub budgets, which are the one number a
  reader cannot get by scrolling.
- **`mirror/service.ts` now marks its seven sections.** The module header promised a list of what the
  file covers "in file order" and the file had not one section marker in 7,300 lines, so a reader found
  the attribution code by scrolling. Seven banners name why each section exists and which methods are
  its entry points; the header points at them instead of repeating the list, so the two cannot drift.
  This came with `danglingCitations`, which fails when a comment cites a `` `#member` `` the class does
  not declare — three such citations had accumulated, and writing the gate immediately found a fourth.
- **The documentation names symbols instead of line offsets.** 152 `file.ts:NNN` citations and the 37
  bare `:NNN` offsets that referred back to them are gone, because nothing verified them: `check-docs-links`
  reads headings and files, not numbers, so a refactor moved the code and left the citation pointing at
  whatever took its place. Measured before the change, 38 of the 57 citations under `docs/internals/`
  no longer named the symbol beside them and one was 168 lines off. The remap was the previous change
  and it was the wrong repair — it buys one commit of accuracy and re-earns the debt on the next
  refactor. The symbol name is the part that survives a move, and the path the reader needs is already
  there. `check-docs-links.mjs` fails on either spelling now, `CHANGELOG.md` excepted, because an entry
  saying where a bug lived describes the tree at that release.
- **`architecture.md` records the work that was evaluated and deliberately not done.** A `reports/`
  directory of working notes was deleted once its work landed, and two things in it could not simply go:
  a code comment that pointed at a report section for its reasoning, and five "not done" items whose
  measurements existed nowhere else. They become §4.1, next to the table of things that are like this
  by design — `reports/` and "cannot be done" look identical in code, and the only thing separating them
  is the number that was measured at the time.

## 1.4.1

### Fixed

- **A mirrored Session's subagent started nowhere on POSIX hosts.** The directory a forwarded start
  hands the host went through a "starts with `/`" test before the workspaces were asked which local
  anchor owns it, and on POSIX an anchor is itself an absolute path — `/tmp/…/anchors/<host>/<workspace>`
  — so the `cwd` a caller had taken from the Session's own header reached the host unchanged. The host
  then tried to start the child in a directory that exists only on this machine, and the child's
  directory setup failed with nothing in the error naming the translation that never happened. On
  Windows the same spelling begins with a drive letter, which is why the suite covering this stayed
  green there while CI, on Ubuntu, has been red since the route landed: the failing shape exists only
  on POSIX, and the local run that declared the round green could not produce it. The anchor match now
  runs first, so the "already remote" fallback only answers a path no anchor claims — the case it was
  written for. A second case pins that pass-through, so neither half can be reordered back into the bug
  without the other failing.

## 1.4.0

### Added

- **A mirrored Session starts its subagents on the host that owns it.** Delegation from a mirrored
  Session used to die before the child existed: DSH's subagent manager created the child here, derived
  its directory from the parent's *remote* one, and `workingDirectory.set` refused it — the child
  inherits the local anchor in its header and has no mirror record, so the adapter read it as a draft
  that had no remote Session yet. Refusing the local child was right, because creating it here gives it
  an empty directory and none of the parent's tools; the missing half was that nothing created it
  anywhere else. `subagents.startActivation` is now intercepted: a start under a mirrored parent travels
  as `POST /sessions/:id/subagents`, the host resolves its own live Agent — waking a cold Session the
  same way every session-scoped write does — starts the child in its own `subagents` service, and the
  returned child is mirrored under the mirrored parent, where the client can open it. The caller
  receives an activation addressed locally, with both of its verbs forwarded to the process that owns
  it: `childId` is that mirror, `result` is the host's own `SubagentResult` — observed through
  `GET /sessions/:id/subagents/:childId`, not re-folded from the mirrored log, because DSH's value is
  computed at teardown and carries a staged `structured` payload a projection never holds — and
  `dispose` closes the activation itself (`POST …/dispose`), which is legal on a finished child, unlike
  the Session cancel it used to be. A host that no longer holds the handle (it restarted) answers
  `subagent/unknown-child`, which reaches the caller as a failed result rather than an invented one.
  A backend the host's profile never composed is refused by name (`subagent/unknown-provider`), because
  no retry fixes it and "that host mounts a different set" is the only useful answer; an agent older
  than the route is the reinstall case every other forwarded route reports, and a child the host started
  but this side could not mirror is closed instead of left running invisibly. The prompt is text-only
  on purpose: an attachment is admitted through the prompt route's upload staging, which this route does
  not have, so bytes are refused rather than silently dropped.
- **A mirrored Session's row menu can copy the id the remote side answers to.** The menu's own
  "Copy Session ID" copies the id the row is stored under on this machine — the local projection —
  because that item cannot tell the row is a projection at all, and that id means nothing to the
  Session running on the host. Pasting it into a request for `remote_session_snapshot`,
  `remote_session_prompt` or `remote_session_cancel` asked the Host about a Session it had never
  heard of, while the id the caller needed was the one the menu could not offer. A second item now
  sits beside the native one, appears only on rows backed by a materialized remote Session, and
  copies that value; a local Session and a draft (host known, remote Session not created yet) keep
  exactly the menu they had. Nothing is replaced: the local id is still the right answer for local
  search, so both stay reachable. The label deliberately names no host —
  `host/session/mirror` answers with `hostLabel: host?.label ?? hostId`, so a removed host record
  arrives as an id pretending to be a name, and the row's workspace group already reads
  `<host label> · <title>`. A failed clipboard write is reported rather than thrown, since a
  rejecting menu action becomes a persistent error card over the UI. The path has a real-host
  scenario — `session-id-copy` — because the seam-level tests fake the menu service, which leaves the
  one premise they cannot reach unproven: that an external client plugin registers into DSH's real
  Session menu at all.

- **The four byte ceilings both sides of the wire share are part of the protocol package.**
  `AGENT_PAGE_BYTES` (5 MB, the largest page one `/files/bytes` request returns) and
  `AGENT_STREAM_BYTES` (8 MiB, the largest Git stream the agent collects) were each written more
  than once — in the local adapter, in the agent, and the file window again as `readBytes`'s
  default length — with nothing tying the copies together. Raising the client's page would have
  been answered by a shorter page from the agent, which reads as a truncated file; raising the
  agent's cap alone would have asked for more than the client's handle keeps. Both ends already
  agree on everything in `@dsh-waypoint/protocol`, so each constant now sits beside the wire type
  that depends on it and both sides import it. The same seam took in the two caps a prompt and a
  terminal cost, each of which was also stated twice. `AGENT_PROMPT_BODY_BYTES` (12 MiB) existed
  only as a literal in the agent's POST limits, while the local plugin's forwarding ceiling was a
  second, hand-derived literal — 9 MiB reasoned about in payload bytes against an encoded bound in
  another package, with base64's 4/3 expansion spelled out only in prose. Raising the agent's cap
  therefore left the local refusal behind, and the failure arrived as a file the prompt path still
  sent and the command path refused, reported as a wire size nobody could connect to their own file.
  The terminal buffer had the same shape: 512 KiB in the agent's history trim and again in the local
  controller's `maxBufferedBytes`, where either side moving alone silently truncated screens the
  agent still held, or let the local buffer overrun the ceiling the agent enforces.
  `AGENT_TERMINAL_BUFFER_BYTES` (512 KiB) is now the one number, and the forwarding ceiling is
  derived rather than restated — `AGENT_PROMPT_BODY_BYTES * 3 / 4`, exactly the payload cap under
  base64's 4/3 — so raising one moves the other. Tests on both sides pin the values and the
  arithmetic. The documented export inventory was recounted with them — 233 symbols, 115 of them
  contract — and `scripts/check/protocol-surface.mjs` recomputes the same numbers.

- **A remote Git timeout and a terminal this plugin closed now say so in the result.** Both used the
  only shape their contract had: a Git command killed at the agent's own deadline came back as
  `exitCode: null` with empty stderr, byte-for-byte what a caller's abort produces, and closing a
  running terminal published `state: 'exited'` with `exitCode: null`, byte-for-byte what a shell
  that ended by itself looks like. Neither reader could tell a timeout from a cancellation, or a
  user's close from a crash. `RemoteGitResult` gains an optional `timedOut: true`, set by the
  agent's deadline and never by an abort, and named in the collected stderr on the local side
  because `SubprocessOutcome` has no field for a cause. `RemoteTerminalInfo` gains an optional
  `reason: 'closed' | 'idle'`; a fourth `state` value was the alternative and is the wrong one,
  since the frame structurally mirrors DSH's own `TerminalFrame` and a value its union does not know
  would be invented inside a foreign type. Both fields are additive and optional in both directions:
  an older agent omits them, an older client ignores them, and each side reads the result exactly as
  it did before.

### Fixed

- **A failure in the first half of a bridge dispatch ended the Host.** Both bridges hand each stream
  frame to `handle()` with `void`, because the `for await` loop must not wait on a card a person may
  take minutes to answer — and `handle()` has no catch of its own. It was safe only by accident: the
  guard sits at the *end* of `#dispatch`, around the waterfall and the answer. The half before it —
  the runtime lookup, the record lookup, any service call somebody adds later — had no owner, and
  nothing awaits the promise that half rejects. Node treats an unhandled rejection as fatal, so one
  throw there would have exited the whole Host instead of logging a line, and every reconnect, flush
  or queued decision would have brought it back. All four call sites — two per bridge, the stream's
  dispatch and the flush that replays what was queued while the user was away — now chain a `.catch`
  that logs the host and the request id in the existing `dsh-waypoint:` warn style.
  `test/node/bridge-rejections.test.ts` drives each bridge's real stream with a `runtimeFor` that
  throws, and asserts both halves of that: no `unhandledRejection` is emitted, and the warning names
  the host and the request.

- **Clicking a loopback link in a mirrored Session did nothing unless the sidebar could take it.**
  The click published the port and then opened the forwarded address, and `window.open` is allowed
  only while the click's transient activation is alive — which the publish's round trip has already
  spent. The browser then refuses the tab silently: no error the page can see, nothing in a log, and
  the user reports a link that did not respond. The sidebar carrier was never affected, because the
  client creates that tab itself, which is why the failure looked like one broken link rather than a
  broken path. Without a sidebar tab, the click now claims a blank window *before* it asks for the
  port and steers it with `location.replace` once the answer arrives — a navigation that is not
  gated on activation — while the sidebar path still opens its own tab directly, because a
  placeholder it would ignore is a stray blank tab the user has to close. A portless or failed
  publish closes the claimed window instead of leaving an empty one behind, and a placeholder the
  browser itself refused falls back to whatever carrier remains: refused the same way, but the
  forward still lands on the host's `forwards` row. Whether a window is needed at all is decided
  synchronously, before the publish, from `ctx.sidebarRight`, from
  `ctx.sidebarRightTabs.get('browser')` — the registry lookup `openTab` would otherwise answer by
  throwing, which is what a Web profile does with the column present and the browser tab type
  absent — and from whether a sidebar has already taken an address in this page. A sidebar that
  reports the tab type is therefore trusted on the first click, so the steady state shows no
  placeholder tab, and the profile whose sidebar cannot take the address still gets its page. One
  case is still late, and it is the reason the claim is not made earlier: a cold mirror cache has
  to ask the Host which Session this is, so that first click can miss its activation — the poll
  warms the cache within a second of mount, while claiming ahead of the lookup would open a blank
  tab for every local Session too. The Settings page's **Open remote Web UI** action had the same
  shape around its own `host/web-url` round trip and now claims the same way.

- **A realignment's change-card clean-up could never discard anything.** `#adoptSnapshotSequence`
  drops the `remoteToLocalSeq` entries at or beyond a real gap, then built a set from that same map
  to find the `changesTurns` entries to delete; the first loop had already removed every entry the
  second could match, so it iterated an empty table while the comment beside it described a
  guarantee nothing maintained. No clean-up was needed, which is why deleting it costs nothing:
  `changesTurns` is keyed by local seq, which a Session never reuses, and the entries just dropped
  describe remote events past the gap that were never appended — so no announcement was ever keyed
  for them. An announcement that did land keeps its node, and the changed-files card for a turn the
  transcript already shows survives a realignment. The prune is gone and the invariant is written
  where it stood, and a `mirror-robustness` case pins it end to end: after the mirror adopts a
  jumped snapshot, a card whose turn already landed still resolves to that turn. The five
  `(session as unknown as { seq }).seq` casts on the same lines became one `localSeq()` helper,
  because a cast is what let the field's meaning change while `undefined` kept reading as a number.

- **The add-workspace fallback now says in the log that it fired.** A click on the sidebar's "+" has
  two routes — the directory-flow slot, and a DOM fallback that recognises the button by DSH's own
  markup — and a fallback click leaves no other trace: it opens the same dialog the slot route
  would, and nothing reports which one ran. Outside a browser, one `info` line naming the signal
  that matched is the only evidence a support report can carry, so the first intercept per install
  now logs it. The fallback inherits that markup, which means an upgrade that changes the
  `headerActions` ancestor, the `aria-keyshortcuts` attribute, the icon symbol or the translated
  label silences the line while the "+" simply stops opening this dialog — so the silence is worth
  reading as the symptom it is.

- **The suite's own artifacts no longer carry the credentials its table masked.** `suite.mjs` passed
  each row's `detail` through `redact` for the table it printed, and wrote the same document to
  `suite.json` and to stdout under `--json` unredacted — so the two artifacts people attach to a
  report carried the raw text the screen had just hidden. A row's detail is the child's
  `environment.problems` joined, which is where a probe's own error lands (`ssh <destination> exited
  255: <stderr>`), and this harness's history records a `?token=` from a `dsh web` startup line
  there — a working session credential for the Web UI — and a `DEEPSEEK_API_KEY=` from a systemd
  unit. Both writes, and the print, now run the whole document through `redactDeep`, the guard
  `run.mjs` already uses for `verdict.json`: it masks by value (key shapes, `?token=`,
  `Authorization`, environment assignments) and by key name, so a field added to a row later is
  covered without anyone remembering the line.

- **Installing into a profile builds its command line without a shell, so a path stays a path.** The
  non-desktop install ran `execFileSync(cli, argv, {shell: process.platform === 'win32'})`; a shell
  concatenates arguments into one command line instead of preserving them, so a tarball under a path
  with a space arrived as two arguments and `pnpm add` failed on a file that does not exist, while an
  `&` or `%` in the path was interpreted — measured here, `<dir>& echo INJECTED` ran `echo`. That
  shell was also why the Windows `.cmd` launcher needed one, so the script carried a third copy of
  "how to start dsh here" that disagreed with the other two; `dshInvocation()` is now the only
  resolution, its prefix arguments and environment reach `execFileSync` directly on every platform,
  and the second resolution it existed to serve, `resolveDshCli()`, is gone.

- **An acceptance filter that names no scenario is a usage error instead of a verdict.** `suite.mjs
  --only session-lzy` (a typo) selected nothing, printed `0/0 pass` and exited 0, so a suite asked
  whether a build was acceptable answered PASS without having run a scenario; the same hole swallowed
  a misspelled `--skip`, which silently ran the scenario it was meant to exclude. Both lists are
  typed by hand, so both are now checked against the scenario directory before anything runs: an
  unknown id exits 2 and prints the ids that do exist.

- **A suite whose every row was skipped is inconclusive instead of a pass.** `suite.mjs` exits with
  the worst verdict in its matrix, and `skipped` carried no weight in that fold: a run that excluded
  every row with `--skip`, or every row needing `--allow-model` on a run without it, printed
  `0/16 pass` and exited 0 — the same green the empty-filter guard already refuses, one row further
  out, and with the rows present that guard never fired. Nothing was certified, so the run is
  inconclusive (3): not a failure (1, nothing proved the product wrong) and not an environment
  verdict (2, the machine answered nothing), which is the code `run.mjs` returns for a run that
  settled nothing and the verdict the matrix already prints as `INCONCLUSIVE`. A stderr line now
  says why. A partly skipped suite is unchanged — one certified row still decides the code.

- **The screenshot capture's connect-log diagnostic reads the home the run installed into.** When a
  host never showed a connected dot, `screenshots.mjs` tailed `$HOME/.dsh/waypoint-agent/web.log`,
  spelled by hand. `remoteHomeExpression` is the acceptance harness's one place that turns a run's
  declared remote home into a shell word on a host — it exists because sites spelling `$HOME/.dsh`
  themselves printed the operator's own agent while the run used a throwaway home — and this file
  bypassed it, so a capture that ever declared another home would have attached the operator's log
  and called it the run's. The path now comes from that function, with the home this run declares
  (none, so the plugin's default) stated once beside it. Shipped behaviour is unchanged: the default
  is still `~/.dsh`, now derived from the one decision instead of spelled a second time.

- **A failed pack no longer destroys the agent tarball the last build produced.** `package-agent.mjs`
  emptied `packages/local-plugin/assets/` and then packed into it, so every later failure — npm
  erroring, a version that does not match, an `AGENT_VERSION` that never reached the bundle, a
  missing `tar` for the read-back — took the last working copy with it, and the next `pnpm build`
  failed in `release-plugin.mjs` on a checkout that had a good agent a minute earlier. The pack now
  goes to `node_modules/.cache/dsh-waypoint-agent-out`, the version and the bundle are read back
  there, and only then is `assets/` emptied and refilled (copied rather than renamed, because the
  cache and the checkout can sit on different volumes).

- **A test wait that times out fails its case instead of returning into it.** The mirror fixture's
  `waitFor` was bounded so a case could not hang, but on expiry it returned normally: every assertion
  after it then ran against a state the mirror had never reached, so a hung promotion looked exactly
  like a finished one. It throws now. With the predicate replaced by `() => false`, the old helper
  kept the two draft-archive cases green (42/42) while the new one fails both by name.

- **A refused terminal attachment reports `terminal/unavailable` instead of a protocol error.** The
  attach stream committed to `text/event-stream` before it asked the host for the terminal, so an id
  the host did not hold — the ordinary case after a reconnect — arrived as a 200 carrying a single
  `event: error` frame. No terminal frame guard accepts that frame, so the local side reported
  `request/invalid`, "remote agent sent an unknown terminal frame", for a host that had answered
  `terminal/unavailable`. The two mean different things: the first is a refusal a caller can act on
  (the controller re-creates the terminal), the second accuses the protocol of a malformed frame and
  sends whoever reads it to the wrong layer. The first frame is now pulled before the headers are
  written, so a refusal is still the JSON envelope with its own code; a failure after the stream has
  opened closes it, which is the only report the terminal frame contract has for that.

- **A malformed model catalog is refused at the boundary instead of blanking the model list.**
  `isModelCatalogResult` checked that `failures` was an array and never looked inside it, while the
  Settings card renders each entry's `id`, `name` and `message` directly. A `null` element — an entry
  this version did not expect from that host — therefore threw inside the render and took the whole
  model section of the card with it: no list, no error, on a host that answered every other route
  normally. The guard now requires those three strings, so such an envelope fails where the caller can
  still fall back to the remote default.

- **The manual installer uploads the agent package where the card does, and `plan` previews that
  path.** `dsh-waypoint-install install` wrote the packed agent to a timestamped
  `/tmp/dsh-waypoint-agent-<epochMs>.tgz` while the plugin's card wrote
  `<remoteDshHome>/waypoint-agent/agent-package.tgz`. `dsh plugin --profile add` records whichever path
  it was given in the remote profile's `pnpm-lock.yaml`, and pnpm resolves that record before it looks
  at the package a later run has just uploaded — so one manual install made every later provision fail
  with ENOENT on a file `/tmp` had already reclaimed, and the failure pointed at the plugin, which
  uploads somewhere else entirely. Both flows now resolve the directory on the host through the same
  function, and `plan` — which named the scratch file it would never use — previews the durable
  location instead. Nothing in the repository accumulates temporary packages on a host any more, so
  `docs/contributing/testing.md` no longer offers them as a way to spot an overwritten agent.

- **A queued message the host does not accept stays queued.** The queue flush records the removal
  before it sends, deliberately: a removal the log cannot persist after a successful send is a row a
  later mount would deliver a second time. But the send was fire-and-forget, so when the host refused
  it the row was already gone, no bubble had been appended, and nothing but a toast said the message
  had failed — the text could be neither recovered nor retried. A failed send now puts the row back at
  the front of the queue, which keeps the order the queue exists to express. Only a send the host never
  took is restored: a failure that arrives after acceptance — the mirror detached, or the prompt
  cancelled while the request was out — is a turn the remote already has, and re-queuing it would
  deliver that turn twice.

- **A branch taken from a message that arrived after the Session was re-opened cuts there.** The
  remote→local table a re-attach restores carries the remote range it can vouch for, and that range's
  upper end was fixed at the moment the mount replayed. Everything the mirror placed afterwards
  therefore sat outside it, so "branch from here" on a message that had arrived since the re-open was
  answered by the newest event inside the range: the child Session silently began one turn earlier than
  the message the user pointed at. A remote `/compact` whose span covered those events was dropped the
  same way, leaving the compacted messages standing beside the summary that replaced them. The range
  now grows with every event the mount consumes, one contiguous step at a time; an event that does not
  continue it — the remote log skipped ahead — still does not extend it, so a cut the table cannot
  prove is refused with a reason instead of being approximated at the nearest event it knows.

- **A Host that renamed a method this plugin replaces is named in the log instead of going quiet.**
  Five of the lists that record what the plugin substitutes were read only by the code doing the
  patching, and four of those installed their replacement without reporting anything, so a DSH
  release that renamed `spawn`, `confine`, one of the `fs` reads, `workspaceChanges.summary` or a
  terminal-controller method left the adapter inert: the Forge panel read this machine's checkout,
  the changed-files card stayed empty, and the only symptom was a wrong answer nobody could
  attribute. Every list now runs through `checkPatchContract()` at startup — the terminal
  controller's included, which a test knew about but startup never checked — and a missing method
  logs `dsh-waypoint: … is bypassed (spawn: absent)`, worded from the same report the Settings card
  renders, and says whether the name was absent or present but not callable. Nothing throws: a Host
  missing one method still serves the rest.

- **An attachment that cannot be forwarded says why, under its own error code.** A prompt carrying a
  file on an installation that composes no attachment store failed as a bare error with Chinese
  prose: `asLocalError` filed it as `internal`, the notice could only render "the message was not
  forwarded", and the reason sat in a log line in the language the panel is not supposed to show.
  The raw string also escaped through `runtime.lastError` and the `agent/error` event. It is now
  `mirror/attachments-unavailable`, not retryable and paired with
  `error.mirrorAttachmentServiceUnavailable`, registered everywhere a code lives — `LocalErrorCode`,
  `ERROR_CODE_KEYS`, `UI_TEXT_KEYS` and both dictionaries — so the notice names a local cause and
  the fix it implies: drop the attachment and send again. It is deliberately not
  `mirror/unsupported`: the mirror supports attachments, this installation has nothing to read them
  from, and the request itself is well formed. The two malformed-prompt refusals beside it moved to
  `request/invalid` with their own keys, in line with the neighbouring
  `error.mirrorAttachmentTooLarge`; `test/node/mirror-attachments.test.ts` covers the new code.

- **A remote read larger than one agent page is paged, and one over the adapter's limit is refused
  instead of cut at 5 MB.** `ctx.fs` answered a file bigger than the agent's page ceiling with the
  first 5 MB of it, and no error, truncation flag or other way for the caller to notice: `readBytes`
  clamped the requested length to one page before the paging loop, so the loop ran once, and
  `readByteRange` did not even stat first — a 40 MB range came back as 5 MB. The ceiling belongs to
  `readWindow`, which pages under `AGENT_PAGE_BYTES`; both callers now pass the length actually
  requested. Above 32 MiB they refuse with `FS_TOO_LARGE`, because a byte array has nowhere to say
  "this is truncated" and silently short output is the defect being removed. `readText` had the same
  shape in the other direction — it followed `eof` with no budget at all, assembling a large file
  into one string until the process ran out of memory — and now counts UTF-8 bytes as the pages
  arrive and refuses past the same limit. `test/node/remote-fs.test.ts` pins both the 6 MB page
  boundary and the refusal.

- **In-process work that belongs to the host no longer happens here.** The façade Agent lives in this
  process, so local services treat a mirrored Session as a local one. A generation continuation was
  dropped by the mirror's transport — a retry on a mirrored Session did nothing, silently. The title
  service appended a `session/title` for replayed user messages and, with the session-titles bundle
  the desktop composes, started a generation through the *remote* request's route on this machine.
  `sessionController.selectModel` validated a pick against this Host's catalog and then wrote this
  Host's default model. `userApproval.setPolicy` recorded a policy the host never adopted, and the
  notice it queued went to a no-op `inject`. Each now reaches the Session that owns it:
  `POST /sessions/:id/prompt` accepts `{ "continuation": true }` (and answers `session/agent-busy`
  when there is nothing to continue, which the notice surface shows), titles are pinned with the title
  service's own `rename` so both automatic paths stand down, `POST /sessions/:id/model` takes the
  selection, and `POST /sessions/:id/approval` records the policy where the host's agent loop reads it.
  Two surfaces that can only be wrong here are refused instead of served: a local answer to a question
  a host is holding, and this desktop's file manager for a path that belongs to a host.
- **"Change its directory" no longer blames a draft for a Session that is not a mirror.** The
  working-directory adapter classified a Session by its path, so a Session whose header named a
  mirrored anchor counted as a mirror even with no mirror record behind it — the exact shape a local
  subagent of a mirrored parent had. `set` then refused with "the mirrored Session has no remote
  Session yet; change its directory after the first message", which named a state the Session was
  never in and sent whoever read it looking for a draft. The two cases are apart now: no mirror record
  means this process owns the log, so the stock service writes it — its validation still reaches the
  host because `ctx.fs` routes a remote path — and only a real draft (a pending blank whose remote
  Session does not exist yet) is refused, in a sentence that says so.
- **A mirrored workspace's git panel no longer dies on an untracked file.** The remote agent refused
  `--no-index` anywhere in a Git argv, on the reasoning that it compares paths outside a repository and
  that no service asks for it. The second half was wrong: the Awesome HUD panel reaches the same
  `ctx.subprocess` the Forge panel does, and counts each untracked file's lines with
  `git diff --no-index --numstat /dev/null <path>` — plus `git check-ignore -q --no-index`. Because a
  refusal rejects the round trip instead of returning an exit code, the panel's own `await child.done`
  threw and its whole snapshot collapsed to the refusal itself:
  `git argument "--no-index" is not permitted over the remote agent`, shown over a workspace that was
  otherwise perfectly healthy. The
  argument is now accepted; `--ext-diff`, `--textconv` and `--output` still are not, and the agent's
  test asserts the exact argv the HUD sends.

- **A mirrored workspace's commit, merge and branch controls reach the real checkout.** The git
  bridge accepted only the writes the worktree service and the change recorder issue, so a status
  panel's own controls — `commit`, `merge`, `checkout`, `restore`, `clean`, `init` — were refused with
  `git subcommand "…" is not permitted over the remote agent` while the same person could run the same
  command in the terminal beside the panel. They are accepted now, which does mean `reset --hard` and
  `clean -fdx` are reachable: that was already true through the PTY, and the bridge has never been a
  privilege boundary. Commands that publish or rewrite shared history (`push`, `rebase`,
  `filter-branch`) and anything that fetches are still refused, because no installed panel offers
  them and keeping them out is what still makes such a call look like a mistake.

- **A mirrored Session keeps its remote→local numbering across a re-attach.** The table that
  translates a fork boundary, and the span a compaction checkpoint replaces, was rebuilt positionally
  when the mirror re-mounted — `local[i] ↔ remote[i]` — which only holds while both logs have the same
  length and order. They never do: the local log carries events the remote never sent, and a sliding
  window restarts the remote numbering at the window's first event, so a replayed replacement deleted
  the wrong history and a fork cut landed on the wrong event. The record now carries the contiguous
  tail of the table it actually built (`replayWindow`), and a re-attach uses it only after checking
  every pair against both logs. When the check fails, nothing is placed and no cut is expressed: a
  replacement is dropped rather than misapplied, and the fork is refused with a reason instead of
  forwarding a number from another numbering space.

- **A mirrored Session no longer replays history it already holds.** The replay floor is the record's
  `lastSeq`, and the mount path used to lower it whenever the snapshot's remote→local mapping proved
  less — including when it proved *nothing*, which is what a cold remote or a window made only of
  headers and noise answers with. `lastSeq` was then clamped to 1 and the next poll appended the
  whole remote log a second time. The cost is not a longer transcript: DSH's goal fold is strict and
  latches its first error, so a replayed `goal/change` create froze the local goal banner at
  "active" forever while the host had long since completed the goal — and every later goal mutation
  was rejected there as a stale revision, which is why the banner could not be dismissed. The floor
  is now never lowered: an over-claiming record skips events, a hole `plugin:dsh-waypoint/log-gap`
  can describe, instead of duplicating them, which nothing can undo. A record that under-reports what
  the transcript already holds (a `#save()` that never landed) is detected from the log itself and
  moved past that content, with the uncertain range marked as a hole. Both cases are covered by
  `test/node/mirror-replay-duplicate.test.ts`.

- **`pnpm test` no longer fails for a CHANGELOG carrying unreleased notes.** The two checks added
  after the 1.3.0 mis-rename — "the release section is the newest one" and "no Unreleased section is
  left at tag time" — were also asserted against the working tree, which demanded the file always
  look tagged. That made the documented workflow unreachable: recording a change under
  `## Unreleased`, exactly what `AGENTS.md` asks for, turned the suite red until the next release
  renamed the heading. The repository assertion now measures the file after that rename (the section
  is dropped first), while the checks themselves stay strict and a new case proves they still refuse
  the committed file — the mis-renamed 1.3.0 shape included. Tag time is unchanged: preflight sees
  the real heading.

- **A mirrored Session whose host is gone backs off instead of polling and warning forever.** Every
  poll failure — a host that went away, a revoked token, a Session deleted on the host — logged one
  warning and re-armed the timer at the configured interval, 1.5 seconds by default. Twenty mirrors
  on a dead host were therefore 800 requests a minute and a log nobody could read, for as long as
  the plugin ran, and a Session that no longer existed was followed indefinitely. The failure is
  now classified and counted: two consecutive `session/not-found` answers end the follow, one not
  enough because a host that has just restarted answers it once and catches up on the next read,
  and the warning names the Session it stopped for. Authentication and protocol failures keep
  polling on a doubling delay, since the repair — a reinstall, a new token — happens on the host;
  everything else doubles too and stops at 30 seconds, the configured maximum interval, so a host
  that comes back is followed again within half a minute. A repeated failure is logged once at warn
  and then at debug, and any poll the remote answers resets the count.

- **Publishing the same port twice no longer leaves a forward nothing tracks.** `publishPort` let
  two clicks on the same loopback link run at once: each stopped the previous child and started its
  own, and the second registration overwrote the first, so the orphan kept the local port bound
  with nothing referencing it and was never stopped. When it did exit, the exit callback deleted
  whatever the port published by then and rewrote the row as failed, while the child that was
  actually listening stayed up — the panel showed a dead port for a page that worked. Publication
  now runs through the same single-flight table the mirror uses, so two clicks share one child and
  one result; the exit callback is tagged with the child it belongs to and ignores an exit that no
  longer owns the port, which leaves the live row alone. A child that exits before `start` returns
  has no entry to delete yet, so its exit is recorded and the registration writes the error row
  instead. `test/node/publish-port-concurrency.test.ts` covers the interleaved cases.

- **A steer typed as the mirror detaches is refused instead of deleting the message.** The queue
  seam removed the item from the inbox and then called `prompt()`, which returned silently once the
  runtime was no longer mounted — the mirror archived, its workspace removed, or the plugin
  disposed. A steer typed in that window destroyed the only copy of the text, sent nothing, and
  answered `accepted: true`, with nothing in any log to say so. The detach is now checked before
  anything is removed and refused with `session/steer-unavailable`, the code a turn that cannot
  accept a steer already answers. `prompt()` throws for a steer against a detached runtime, and
  stays deliberately inert for a queued send: a stale Agent the Host still holds after its workspace
  was removed must not reach the remote and has no caller left to report a failure to.
  `test/node/remote-queue.test.ts` asserts the item is still queued after the refusal.

- **A goal mutation no longer exits the Host.** The goal adapter replaced the stock methods
  (`create`, `edit`, `pause`, `resume`, `complete`, `clear`, `block`, and the `remoteExportCreate`
  wire twin) with `async` functions so a mirrored Session's write could travel to the host that owns
  it. But `@deepseek-ai/dsh-goal` declares every one of them synchronous, and its callers depend on
  that: `dsh-tool-goal` reads the returned `GoalView` out of the value and learns about
  `GOAL_STALE_REVISION` by catching the throw. The wrapper moved that throw into a promise nobody
  held, and DSH's fail-loud bootstrap answers an unhandled rejection with `process.exit(1)` — so an
  Agent calling `update_goal` with a stale reference ended the whole Host instead of receiving a
  tool error (2026-12-06 13:09:09, `GOAL_STALE_REVISION`), and a duplicate `create` did the same on
  2026-11-29 (12:01:08, `GOAL_ALREADY_EXISTS`). The same wrapper broke every *successful* call as
  well: the tool received a promise where the contract promised a view, which the output validator
  reported as `value is not lossless JSON` and the round wrap-up rendered as `Objective: undefined`.
  The adapter now decides synchronously whether the Session is mirrored — a Session this Host owns
  runs the stock method and keeps the stock shape (view, or a synchronous `GoalError`), and only a
  mirrored one gets the forwarded promise. That promise carries a handler from the moment it exists,
  so a refusal is logged and still reaches the Gateway the client reads, without ever being
  unhandled; this is deliberately not a fallback to "answer with the local view", which would report
  a success the write never had. `checkReplacementShape` refuses to install the adapter at all when
  a replacement is `async` over a synchronous method, so the mistake announces itself in the log
  instead of at the next crash.

- **A preflight that could not ask the registry no longer reports the version as free.** The check
  ran `npm view <spec> version` and read any non-zero exit as "not published" — but npm exits
  non-zero for E404 and, just as loudly, for a proxy that refused, an expired token, a DNS failure
  or a machine with no network, so the one question the check exists to ask could go unasked while
  the release proceeded. Only an E404 line is a green light now; every other failure becomes a
  preflight failure naming what npm wrote. A connection, DNS, proxy or TLS failure, a registry
  authentication or authorisation failure, a registry 5xx and a missing `npm` all stop the run: a
  blocked preflight costs a re-run, and a republished version cannot be undone.

- **The release script keeps the one-time password out of its messages and out of every command
  line.** A value that was not 6-8 digits was interpolated into the refusal, and the reader of that
  refusal is usually the person who just pasted an npm token into `--otp`, so the credential landed
  in scrollback and in whatever they send when asking for help. The accepted code also travelled to
  npm as `--otp <code>` on the child's argv, readable from the process list and recorded in shell
  history. The refusal now states the required shape and never the value, the code travels in the
  child environment as `NPM_CONFIG_OTP`, and a `--otp` with nothing after it is refused at
  argument-parse time instead of running the release without its second factor.

- **A credential lookup that could not run no longer reports the variable as missing.** The Windows
  environment store answered `undefined` both when it said "not here" and when PowerShell could not
  run at all, so a locked-down session, a missing `pwsh` or a timeout produced "NPM_TOKEN was not
  found: neither the user scope nor the machine scope defines it" — a false statement about a
  machine whose System Properties show the variable. A store now answers a value, an absence or an
  error, and the publish path reports an unreadable lookup with its reason and remedy, separately
  from a variable nobody set. A value one scope holds is still returned when the other scope cannot
  be read.

- **A release body no longer ends at a heading shown inside a fenced example.** The section scan
  looked for the next `## ` line without knowing whether it sat inside a fence, so an entry
  demonstrating the heading format — the accident that cost 1.3.0 its release body — cut everything
  after the example out of the published notes, and nothing failed, because the rendered body was
  still non-empty. Fence lines now toggle a flag and are skipped, and only a `## ` line outside a
  fence ends the section; an unterminated fence runs to the end of the file, which is what a reader
  of the page sees.

- **A packed agent nobody had rebuilt is refused on its exact version.** The guard against shipping
  a stale agent bundle asked whether the built file *contains* the manifest version, and `1.2.30`
  contains `1.2.3` — so a bump to 1.2.3 passed on a bundle built for 1.2.30, and the packed agent
  reported a version its package no longer had. The `AGENT_VERSION` declaration is now matched by
  one anchored pattern, shared with the stamp a development build writes, so the text after the
  digits has to end the literal rather than continue it.

- **The export inventory counts a type-only import as the named import it is.** A specifier written
  `import { type Foo }` names `Foo` exactly as `import type { Foo }` does, but the contract scan read
  the specifier's own `type` marker as part of the name, so the same dependency scored differently
  depending on how its consumer spelled the import: 16 names were published as consumed by no other
  package while `remote-agent` imports every one of them by name. The keyword is stripped before the
  name is read, and `docs/internals/protocol.md` is recounted from the source tree — 225 exports, 110 of them
  contract.

- **The three checks that gate `pnpm typecheck` now see what they claimed to.** The workspace-lib
  gate ignored `exports`, so the `./client` bundle no `main` names could be stale with nobody
  reporting it; skipped a package with no `src/` even when it declares `lib/` targets; and compared
  timestamps only, which cannot prove the version a bundle records in its banner — a mismatch is now
  reported as `stale (built for 1.0.0, the manifest is 1.1.0)`. The test-project gate read its
  configs with `JSON.parse`, so `extends`, `exclude`, `files` and a JSONC comment were invisible,
  and it accepted any glob that began with `test/<world>/`, which a narrow recursive glob satisfied
  while reading four files out of the directory; both configs are now read by TypeScript itself, and
  coverage is judged against the compiler's file list. The link check scans `.github/` and reports
  an anchor on a document no scan reads instead of skipping it — a stale anchor was the one outcome
  it must not produce.

### Changed

- **N mirrored Sessions on one host opened N reads down a single tunnel at the same instant.** Every
  mounted Session owns its own `mirrorPollMs` timer (1.5 s by default) and each tick sent a
  `snapshot` request straight away, so the cost of following a Session grew with how many the user
  had merely *opened*: a few dozen mirrors saturated the tunnel, individual polls timed out, the
  failure ladder backed their timers off, and the mirror read as stuck rather than busy — which is
  why the obvious diagnosis, the tunnel or the remote agent, was the wrong one. There was no ceiling
  at all. Polls now queue FIFO in one process-wide `PollGate` behind `MAX_CONCURRENT_POLLS` (4): the
  limit is per process rather than per host, because the event loop and the remote's own log reads
  are shared by every tunnel, and four lanes drain a queue of dozens well inside one interval. A
  failing task releases its lane before the next one starts and its rejection reaches the caller
  unchanged, so one dead Session cannot stall the queue. `advance()` — the on-demand path `sync()`
  and the tests use — deliberately stays outside it. `dispose()` settles queued work as `undefined`
  instead of running it, because these callers are `void` timer callbacks and a rejection invented
  at teardown would be an unhandled one during a shutdown that was otherwise clean.

- **Every remote event rewrote a multi-megabyte `mirrors.json`.** Each `MirrorRecord` carried its
  replay table — up to 2,000 `[remoteSeq, localSeq]` pairs — and every remote event reached
  `#save()`, which serialized the whole catalog and replaced the file through a temp file and a
  rename: twenty mirrored Sessions meant a ~2 MB document stringified and written once per event, on
  the same disk that holds the Session logs. The poll path had already been taught not to write when
  nothing changed; the stream path had not. The tables now live in `mirror-windows.json`, still
  written whole but through a merged queue — one write in flight, and one trailing write that folds
  a burst of requests — so an event costs a record write of a few hundred bytes instead: twenty
  Sessions measure 9.9 KB where the old shape was 2.1 MB. A stale table is safe by construction,
  which is what makes the merge allowed: `#restoredMapping` verifies every pair against both logs
  before using it, and one that falls short only narrows the span a fork boundary or a compaction
  span can be *proved* against — refused with the existing "open the Session and try again" rather
  than guessed. `lastSeq` still travels with the record, written with the event that advanced it, so
  how far the mirror has got never depends on the sidecar. The table's cap also drops from 2,000
  pairs to 512, a bound on what can be proved rather than on what is correct. Where a user meets it:
  after a restart, a fork or a compaction whose span reaches past the tail the sidecar kept is
  refused, not approximated, with the message the fork path already had:
  `falls outside the remote range this mount could verify … open the Session and try again`.
  A replacement whose span reaches outside the proved range is dropped rather than partly applied,
  so a smaller window costs a retry and never a wrong result.

- **The published plugin no longer carries a sourcemap for a bundle that is not minified.**
  `build-client.mjs` built with `sourcemap: true` and the plugin's `files` list ships `lib/` whole,
  so every tarball carried `lib/client.js.map` — 445,627 bytes beside a 218.8 KB bundle a reader can
  already follow. The artifact drops from 857.9 KB to 746.8 KB and nothing changes at runtime; a
  debugger that wants the map should ask for one out of the tree rather than put it in what users
  install.

- **A long Session's change card reads the log once instead of once per listed file.** The change
  recorder's `seqOfTurn` walked the whole Session log backwards from the newest event on every
  request, and `snapshotEvents(0, end)` handed back an O(N) array each time; the recorder memoizes
  that array for the whole-log case, so the cost was the walk, and the card asks for one diff per
  file — a twenty-file turn read the log twenty times. Memory and latency therefore grew with the
  log and with the file count at once. Each Session's log is now scanned once for what was appended
  since the last scan, with the newest announcement per turn kept in a per-Session index; the first
  lookup is the same whole-log read as before, so a fresh Session behaves exactly as it did, a log
  that moves backwards starts a new index rather than answering from a history that no longer
  exists, and the index is process memory keyed by the Session, so it dies with it.

- **A poll that finds nothing new no longer rewrites `mirrors.json`.** Every successful poll saved
  the whole catalog and restamped `record.updatedAt`, whether or not the snapshot carried anything
  new. An active mirror polls about every 1.5 seconds, so an idle one rewrote the file — a temp
  file, a rename and a full serialization of every workspace and Session — several times a second
  for no state change at all, on the disk the Session logs live on; and `updatedAt` moved forward on
  every tick, which makes the field useless for the one question it looks like it answers. The pass
  now reads `lastSeq` and `remoteArchived` before the replay and saves, with a fresh `updatedAt`,
  only when one of them moved; the divergence branch keeps its own save, since that is a durable
  change on a path that returns early. `test/node/mirror-lifecycle.test.ts` compares `updatedAt` and
  the file mtime across a poll that finds nothing new.

## 1.3.0

### Added

- **A mirrored Session can be forked again — on the host that owns it.** Forking one used to be refused:
  DSH cuts the child out of the log of the process that runs the conversation, so a cut made from this
  side's replay would carry no remote Session, no remote preset composition and the local anchor as its
  working directory — a Session that looked forked and could never run. The cut now travels
  (`POST /sessions/:id/fork`, capability `session.fork`), the host's child is mirrored before the local
  call answers so the client opens a real Session id, and the boundary the client picked (a projection
  seq) is translated into the host's own numbering first: exactly where a remote event landed, at the
  last remote event the projection had shown when the point is local-only (the abandoned-turn `turn/end`
  the mirror synthesizes), and a refusal when neither exists. A host whose agent predates the route is
  refused like a disconnected one, never delegated to the local cut; a draft, whose log really is this
  machine's, still forks locally.

  The two refusals are carried as themselves. `session/migration-required` makes the sidebar offer
  "open the source Session to finish migrating, then fork", and `session/fork-unavailable` reports the
  missing completed turn; the mirror re-raises both with the structural `isDSHRemoteError` marker
  because the Host Gateway keeps an error code only for that shape, and folding them into one — or
  rethrowing the bare protocol error — turned the actionable case into no feedback at all. The UI path
  is covered by a real-host acceptance scenario (`session-fork`), and the plumbing by
  `test-e2e/session-fork.e2e.ts`, which provisions a throwaway host and pins the cut to the boundary
  that was asked for (gated on one model call, since a fork needs a completed turn).

### Fixed

- **Changing a mirrored Session's permission preset now reaches the Session that owns it.** The
  composer's permission chip submits `/permission <preset>`, which the mirror forwards as
  `POST /commands/execute` — but that route, and `/sessions/:id/sandbox` beside it, demanded a *live*
  in-memory Session and answered `session/not-live` for a cold one. A cold Session is the ordinary state
  after a remote restart or any Session nobody has prompted since, and the chip reverts on any failure,
  so the symptom was not an error but nothing at all: the local preset stayed where it was, the remote
  Session kept running tools under the old one, and syncing required opening the remote UI — which
  resumes the Session — and switching it there. Every sibling write route (goals, Team mode, rename, a
  forwarded working directory) already resumes a cold Session first, which is why only this one looked
  broken. Both routes now resolve through the same `resolveLiveAgent` the others use, so a forwarded
  command or mode change wakes the Session exactly as a prompt does. The mirror's sandbox-mode forward
  and its mount-time mode reconciliation were silently losing the same race and are fixed with it.
  Catalog reads keep answering a cold Session from what its log recorded: opening a `/` menu must not
  wake anything, while a write the user asked for must reach its owner.

- **A question asked in a mirrored Session now shows up even when that Session is not the one on
  screen.** The bridge takes the question away from the remote's own browser UI the moment its stream is
  attached, and then only published a card if a client reported that Session *visible*. A heartbeat that
  did not fire, or a user reading the remote UI instead of the mirror, therefore left the request in a
  local queue with no card, no status and no notice: the remote turn waited for an answer nobody could
  see (measured once as twelve and a half minutes, until the user interrupted the turn and the model was
  told a human had declined). A card belongs to its Session, so publishing it early is not a card
  "nobody is reading" — it is the Session list's **waiting answer** status, and it is still there when
  the user opens that Session. The queue is now only for a mirror whose runtime has not mounted, which
  the mount flushes. The same gate on `approval/request` is gone for the same reason, so a pending
  approval reports **waiting approval** instead of waiting invisibly.

  Two smaller holes in the same path are closed with it. A waterfall with no local answerer came back as
  `NO_PROVIDER` and was reported to the remote as `cancelled` — the model was told a human declined a
  question nobody was shown; it now reports `delegated`, which is what the protocol says that case
  means. And a Host with no attached Client cannot settle a forwarded waterfall at all, so the bridge
  now asks the Gateway first and hands the question back instead of parking it on a wait nothing can end.

- **A queued message now outlives the process that queued it.** The mirror's pending input lived only in
  an array inside the running plugin, while the composer's dock renders the Session's own `inbox`
  projection — the fold over the persisted `agent/inbox/spliced` events. After a restart, a host
  reconnect or a workspace re-sync the two disagreed: the row stayed on screen, `updateQueue` answered
  `session/queue-item-not-found` for the only item the user could see, and the `turn/end` flush read an
  empty queue, so the message was never sent. The inbox now reads that projection, so the row the dock
  renders is the row the mirror edits and sends.

  Two cases around a restored row come with it. An item left behind by a turn the remote abandoned, or by
  a remote that went cold, has no `turn/end` left to wait for; the mirror drains the queue when it mounts
  and when a cold poll catches up, instead of leaving the row queued forever. And a restored row whose
  prompt is already in the transcript — delivered before the removal splice was recorded — is dropped
  rather than delivered a second time; the delivery is recognised by the queued message's own id, or by
  its text and attachment signature when the remote's echo won the race. A splice the log refuses is now
  reported as a failed mutation, not applied locally as a row with nothing behind it.

- **Applying a model source restarts the remote DSH instead of reinstalling it.** Switching between
  **Local proxy** and **Remote direct** — and the per-connect reconcile that re-applies a host's
  environment — used the install path, which re-ran `npm install` and `dsh plugin add` for a host whose
  runtime and agent package were already the right ones: minutes of work, and a chance to sit on the
  remote profile lock until the card read as stuck. Both now rewrite the overlay and the unit (or the
  `nohup` environment) and restart. The one exception is a host that was never installed: the restart
  reports `install/runtime-missing` and the switch falls back to a full provision rather than
  dead-ending. A host whose runtime is gone now fails a restart with that code instead of timing out.

- **A held remote profile lock is reported instead of waited on.** `dsh plugin add` waits on
  `<profile>/package.json.lock` with no bound of its own, so one `dsh plugin` process that never exited
  kept every later install in "installing" until the ten-minute bootstrap timeout, saying nothing about
  the lock. The bootstrap asks the lock first: it waits 60 s for a live holder, then fails with
  `install/profile-locked` (exit 29) naming the pid, and removes a lock whose pid is already dead.

- **`remoteStart: none` no longer waits for an agent nobody starts.** The restart script ended with a
  60-second wait for a state file, which that mode can never produce; it now skips the wait, because
  the start block already says nobody starts the DSH web.

- **Every refusal points at the control the card actually carries.** Four Chinese sentences embedded
  the English verb (`请点击 Reinstall 更新。`), and the same four plus the attachment refusal told the
  reader to "click Reinstall", which is not the menu entry's label: it is **Reinstall remote agent** /
  「重装远端 Agent」. A reader who followed the sentence looked for a control that does not exist. Both
  languages now name the entry, and `i18n.test.ts` pins the label in each and forbids the Latin verb in
  the Chinese copy — the same assertion the Node.js install line already carried. `dialog.selectedFallback`
  says 「远端工作区」 where it said 「远端 workspace」.

### Changed

- **Remote script output is split into lines in one place.** `createLineEmitter` replaces the two
  copies of "buffer a stream, split on newlines, forward the non-empty lines" that the install and
  restart paths each carried.

- **The documentation set was rebuilt against the current code.** The 1700-line mechanism page became
  a map (`docs/internals/architecture.md`) plus one page per mechanism (`connection.md`, `workspaces.md`,
  `session-mirror.md`, `files-and-terminals.md`, `port-forwarding.md`, `model-credentials.md`); five
  `docs/specs` design records were retired after their unique reasoning moved into those pages, and the
  two that remain say so at the top. Every quoted UI label now matches the panel, the protocol page's
  error table and export inventory match the code again, and the four package READMEs no longer promise
  controls or tools the plugin does not have.

## 1.2.1

### Added

- **Agent tools can be switched off by group.** The thirteen `remote_*` tools were registered
  unconditionally, which made a capability most users never asked for part of every model request.
  **Settings → Remote development** now ends with an **Agent tools** card that names the tools and offers
  one switch each for hosts (6), workspaces (2) and sessions (5), all on by default. A switch
  persists to `$DSH_HOME/waypoint/preferences.json`, and registration conditions re-read it on
  every model step, so the next request carries the new set — an open conversation shows DSH's
  own "tools updated" note — without a plugin reload. A group that is off contributes no schema
  (about 1.5k tokens for all thirteen); mirrored Sessions, the Settings page and host operations
  are unaffected. Turning the host group off leaves workspace/session tools usable only with a
  `hostId` already present in the conversation, which the card states in warning colour.

- **The new-workspace dialog says where a remote host comes from.** Its location list can only offer
  hosts that are already connected, so with none connected it read as "local only" — and the reason,
  that a host is added and connected in Settings, was nowhere on screen. The list now ends with
  **Connect a remote host…** (**Manage remote hosts…** once it has entries), which closes the dialog
  and opens **Settings → Remote development** with that section selected. DSH exposes no client API for this: the panel's open
  state belongs to the `sidebar.settings` occupant's private store, and the one public seam — the
  `settings.launcher` slot — is a single seat the account menu already occupies, so the jump goes
  through the shell's own controls by localized accessible name and falls back to a toast naming the
  manual path when a label has moved.

- **Settings → Remote development → Workspaces now manages the remote registration, not just lists
  it.** Each row shows its mirror state — a dot for a row in sync, `Removed here` for one the user
  deleted from the sidebar, `Pending` before the first pass — and carries a `⋯` menu with **New
  session**, **Rename**, **Copy path** and **Delete**. A removed row offers **Restore mirror** on the
  row itself, because that is the only thing the row is for. The removed state is the one that answers "why does the sidebar not fill
  in": a deletion is matched by workspace id *and* by directory, so no pass will bring that row back
  and the settings page says so instead of leaving the user to conclude the sync is broken. Restore
  reuses the idempotent host registration, which clears the marker, unarchives the mirrors and re-syncs.
  Rename and delete are disabled unless the connected agent advertises `workspace.rename` /
  `workspace.delete`.

- **A manual Sync to this machine for one host, with a report worth reading.** The periodic pass has no voice, so
  a pass that added nothing looked exactly like a pass that never ran. The button runs one serialized
  pass immediately, reports what it added alongside what it skipped — removed workspaces, locally
  archived Sessions, test-hidden paths — and leaves `Last sync 12:03 · 2 new workspaces, 14 new sessions` under
  itself, because the question is asked minutes after the toast has gone. Replaces the `#syncing`
  boolean with a promise chain, so the timer tick coalesces while a person's request queues instead of
  being dropped.

- **`archivedSessionCount` on the workspace projection.** Archiving never touches the durable account,
  so the registry keeps the Session's slot while `sessionIds` leaves it out; the count is the
  difference. The Settings row draws the two counts as two icons (`🗨 N` / `🗄 M`) — the sentence the
  icons carry is "N sessions, plus M archived on the host" — and never sums them, because a single
  "N sessions, M archived" read as a total and a part of it. An agent that predates the field reports
  nothing rather than a misleading zero.

- **`POST /workspaces/:workspaceId/rename` and `POST /workspaces/:workspaceId/delete`**, advertised as
  `workspace.rename` / `workspace.delete`. A title and a registration are the host registry's own
  facts; a local-only write would be reverted by the next catalog read. Delete removes the registration
  only — the directory and every Session log stay — and answers `{ deleted: false }` idempotently for
  an id another client already removed.

- **`archivedSessionIds` beside `GET /sessions`** (`session.archive-list`). A mirror already holding a
  Session the host archived had no way to tell that from the Session being deleted, so the first signal
  was a prompt the host silently refused. The ids travel; the list itself still leaves archived
  Sessions out of every grouping surface.

### Changed

- **The remote terminal forks its shell inside the agent instead of spawning a Python helper.** The
  old implementation ran `python3 -u -c "<pty script>"` per terminal: an interpreter executing
  in-memory code that allocated a pseudo-terminal, exec'd a login shell, and read resize commands from
  a hidden fourth descriptor. That is the process shape a host's monitoring exists to flag, and it
  made the remote's `python3` a terminal-only precondition. The agent now depends on a `node-pty`
  distribution with precompiled binaries (`@lydell/node-pty`, loaded lazily from the agent bundle) and
  forks the shell directly, so the process tree is the agent's Node process and its shell child, and
  New terminal needs no interpreter. The dependency is optional: a platform without a prebuilt binary
  still installs and serves everything else, and only New terminal fails, naming the platform. The
  terminal route also hardened: `POST /terminals` now requires an absolute `cwd` inside a registered
  workspace or a Session's working directory, and a `shellPath` limited to the login shell or a
  well-known POSIX shell (`request/invalid` otherwise, with no process started); every creation,
  refusal, exit, and close is logged with its pid, cwd, and shell; and a terminal that receives no
  client input for `terminalIdleTimeoutMs` (30 minutes by default) is closed by the agent. The wire
  format is unchanged, and an older agent keeps working through its Python helper.

- **The host card keeps two headings, and the remote model catalogue folds away.** The settings rows
  — model source, the deployment switch with the remote DSH version tucked in beside it, the tunnel —
  are plain labelled fields now, because three band headings ("Settings", "Runtime", "Connection") cost more
  vertical space than the structure they added. Only Workspaces and the model catalogue keep theirs,
  since those carry an action and a disclosure. The model list sits last and folds behind
  `N providers · M models`, because a gateway advertising fifty models used to push the workspace
  list off the bottom of the card. Switching the model source now arms an inline confirmation instead
  of applying on click: it restarts the remote DSH, and a segmented button reads as a filter rather
  than as something with a cost. The tunnel row spells out both ends (`This machine :9464 → remote :37229`),
  the credential badge sits beside it as `Credentials saved` rather than reading like "ports saved", and
  adding a workspace that the host refuses now says so under the field instead of silently keeping the
  draft. The Chinese copy also writes the term as **Agent** (`Reinstall remote agent`), so the host menu no
  longer mixes a lowercase `agent` into a Chinese sentence.

- **Only Sessions the host attributes to a registered workspace are mirrored.** The target comes from
  `summary.workspaceId` alone — no `cwd` prefix matching, no bucket invented for a Session the host
  keeps outside every workspace, since the Settings page counts Sessions per workspace and the sidebar
  had nowhere to put one. This also fixes a real mismatch: a Session running in a *subdirectory* of a
  workspace used to be filed under a synthetic "ungrouped" row instead of its own workspace. Creating a
  Session from this machine's new-session flow still mirrors on demand, because the user just asked
  for it.

- **Removing a registration on the host drops the local mirror instead of re-homing it.** The host keeps
  the directory and the logs and shows those Sessions under Ungrouped there; this side does not mirror
  unattributed Sessions, so the row is removed, its mirror bindings are dropped, and the local rows they
  named are hidden (DSH has no Session delete). A later **Restore** re-seeds fresh projections from the
  remote log, which is why nothing of the mirror's local state has to be preserved. A sidebar deletion
  stays the opposite: it keeps the bindings, so re-adding reuses the existing local history.

- **No local row is invented for a Session the host leaves outside every workspace.** On-demand mirroring
  kept an `#ensureUngroupedWorkspace` fallback for `host/session/create` with a bare `cwd`, but no path in
  the app creates one that way (the model-facing tool creates on the host without mirroring). The
  fallback and the helper are gone rather than kept for old records: a Session without a workspace has
  no home here, and the rule has one shape. An `ungrouped` row an earlier release created is left as it
  is but is never re-mounted.

- **A remote rename reaches the local title without clobbering a local one.** `mirrors.json` records
  the `remoteTitle` it last saw; `#ensureWorkspace` rewrites the local row only when the *remote* title
  changed, so a title the user edited locally survives every catalog read.

### Fixed

- **Every mirrored image renders again, and one attachment nobody can read no longer paints a healthy
  host red.** The reverse sync rebuilt each attachment reference from four fields, dropping `width` and
  `height`. The host's attachment store compares those against the object it just read and answered
  `ATTACHMENT_CORRUPT`, which the agent could only report as a pruned object — so every image in a
  mirrored log failed at once while every stored object was intact, and the one visible trace was
  `remote agent: attachment is not readable on this host: Stored attachment metadata does not match its
  reference.` on the host card, which stayed connected and worked. Files were never affected: a file is
  read by digest and display name alone. The reference now travels exactly as the event log carries it,
  the pull reads through the raw agent client so a best-effort miss cannot stamp `error.agentError` on
  the host, and the agent answers `request/invalid` for an incomplete reference instead of reporting it
  as missing. The mirror tests now use a fake store that verifies references the way the shipped one
  does, which is what let this ship unnoticed.

- **A mirrored terminal reattaches to its screen instead of reporting a transfer error.** The remote
  agent's attachment snapshot announced the newest output sequence while replaying older history behind
  it. DSH's client resets the screen from the snapshot and then requires every replayed chunk to be the
  previous sequence plus one, so switching away and back failed with its "terminal stream is invalid, reconnect" message for
  any terminal that had produced output. The snapshot now names the sequence immediately before the
  oldest replayed chunk, and a test pins the baseline for a history trimmed at the byte cap.

- **A failure the panel can name now says what failed.** The browser kept its own subset of the host's
  error codes, so `port/invalid`, `port/forward-failed` and `mirror/unsupported` rendered as "operation
  failed" even though the host could localize them. Both sides now read one table, and two errors that
  reached the user as "the remote agent is unavailable" — a local DSH version that cannot be read, and a
  restart that never became ready — carry their own copy.

- **Archiving a Session on the host no longer turns into a prompt that appears to do nothing.** The
  remote keeps the log and drops the Session from the catalog, so the mirror stayed and looked healthy
  until the host's `ArchivedSessionGate` refused the next prompt with nothing actionable. Mirrors now
  carry `remoteArchived`, warn once when the conversation is opened, and refuse the prompt locally with
  `error.remoteSessionArchived` before anything is queued or drawn.

- **One workspace that cannot be mirrored no longer aborts the rest of that host's pass.** The
  workspace loop had no per-item guard, so a single failure — a vanished directory, a registry write
  racing a delete — stopped every later workspace *and* every Session of that host, with one warn line.
  Sessions already had this containment in `#mirrorOne`; the workspace loop now matches it.

- **A development install left the plugin market unable to install anything.** `install-local.mjs`
  packed the plugin inside the checkout and handed that path to `dsh plugin add`, which records it in the
  profile's `package.json` and `pnpm-lock.yaml`. The next install that has to materialise that package
  again — another store, a profile copied or reset, a pruned store — then fails on a path that can never
  come back (`ERR_PNPM_TARBALL_READ_LOCAL_TARBALL`), while the plugin already loaded keeps working. The
  user meets a market that installs nothing, and nothing in the error names the development install that
  wrote the path. The next development pack was enough to trigger it by itself, because
  `release-plugin.mjs` prunes the older `-dev-` tarballs beside the one it just wrote.

  The build is now packed into a scratch directory (`--out`) and staged at
  `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz` before it is installed, so the recorded spec names
  a copy that outlives every checkout; one fixed name per profile keeps it resolvable across rebuilds.
  The install reads the record back and fails if it still points into a checkout. A profile an earlier
  install already broke is cleared with `--repair`, which drops the dependency from the manifest before
  installing — which is also the way in on a release whose plugin manager refuses `add` for a package
  the profile already declares.

### Documentation

- **The market card, the npm listing and the repository description now describe the workflow, not the
  mechanism.** Each carried a different shortened line, and the card's was the thinnest: it named a
  host registry, a mirror and a tunnel but not what a reader gets. All three now lead with the same
  claim — SSH remote development that behaves like a local session, including on cloud and GPU
  servers — then name the parts a reader can act on: the plugin installs the remote runtime itself,
  mirrors workspaces and Sessions into the normal sidebar and Conversation UI, and serves remote
  terminals, files and dev servers over one tunnel, with multiple hosts, reconnect and an optional
  local-only key. Keywords gain the terms people and agents type (`remote-ssh`, `remote-terminal`,
  `remote-files`, `ssh-client`). The catalog entry lives in awesome-dsh-plugin, which is why the README
  screenshots added in 1.1.2 never reached the card; the entry is updated there in the same pass, and
  the package description and keywords reach npm with the next publish.

- **The market carousel now leads with the mirrored Session and its remote terminal.** All four
  images showed Settings or the add-workspace dialog — setup, not the thing the plugin does — so the
  first picture a reader saw was a form. `screenshots.mjs` now also opens a demo workspace on the
  target, prompts the remote agent once, opens the Session in the normal Conversation UI, and
  captures the right-sidebar terminal on the remote host, in light and dark. `screenshots.json` leads
  with that pair, and both READMEs use it as their hero. The run still installs and reconfigures
  nothing on the remote; it does create `/tmp/waypoint-demo` and one Session there, and the prompt is
  answered by the target's own model and credentials. The target's real workspaces are hidden from
  the throwaway profile with the test-only visibility manifest, so the sidebar in the image holds
  only the demo. A new `scripts/release/screenshots.test.mjs` keeps the manifest, the files and the
  README embeds in step without needing a host.

## 1.2.0

### Added

- `workingDirectoryRouting` in the state the Settings page reads, alongside `fileRouting`, so a DSH
  release that renames `ensure`/`get`/`set` reports "routing is off" instead of leaving every
  mirrored cwd to be validated against local disk. The page now renders either surface whenever it
  is bypassed, which is what turns that state into something a user can act on.

- **A real-host acceptance harness under `scripts/acceptance/`.** It certifies a host
  before a scenario runs (pnpm-managed profile, one `dsh web` per `DSH_HOME`, a live
  agent whose pid still exists), then drives three drivers against it: the remote
  agent's own routes, a real `dsh web` with this plugin mounted, and that host plus a
  browser. Twelve scenarios cover environment certification, session creation and
  prompting, lazy blank Sessions, the remote model catalog, dev-server forwarding over
  a real `ssh -L`, workspace removal and Session archiving through the sidebar, the
  Settings panel, a remote terminal that is genuinely a shell on the other machine, a
  file attached by dragging it onto the composer arriving as file parts in the remote
  log, and a remote restart the plugin has to recover from. `suite.mjs` runs them all
  and folds the verdicts into one exit code.
  
  Two properties make its answers worth trusting rather than convenient: a judged
  check needs a citation to an artifact that **exists** (a screenshot the run never
  took is refused), and `scenarios.lock.json` turns an expectation change into a
  reviewable diff that `pnpm test` enforces with no host.

### Fixed

- **A question expired on one host closed the card of another host holding the same id.** The local wait
  table was keyed by the remote's question id alone, while the queue beside it is keyed by host and
  Session. An id belongs to the remote that minted it, so two hosts can hold the same one — a Session log
  copied between machines, or two aliases naming one — and an expiry reached whichever card was
  registered last. The wrong card closing was not the worst of it: the abort path reports `cancelled`
  unless *its own* runtime carries the tombstone, and the tombstone was written only for the host that
  reported the expiry, so a question still pending elsewhere was answered as "the user did not answer" —
  which the model reads as a decision nobody made. The wait table and the queued copies are both scoped
  by host now.

- **A question card outlived its question after an agent restart.** Expiry tombstones are bounded and
  kept in memory, so a restart clears them together with the pending table, and a disconnect longer than
  their fifteen minutes outlives them. A bridge reconnecting after either received no `request` (the
  record was gone) and no `expired` (the tombstone was gone), so the card from its previous stream waited
  for an answer nobody would read. The question stream now ends its replay with a `snapshot` frame naming
  the ids the host still holds — written after the tombstones, so a window that closed while the bridge
  was away is still closed by its own frame with the remote's own sentence — and the mirror closes every
  card that list omits, marking it gone first so the abort does not report a `cancelled` nobody decided
  on. The frame is additive: an agent that predates it writes none and the mirror keeps its old
  behaviour. A *client* that predates it ends its stream on the unknown frame, which the agent reinstall
  on connect bounds; [docs/internals/protocol.md](docs/internals/protocol.md#71-提问) says so plainly.

- **A path only an `ungrouped` root encloses ran on this machine instead of on the host that owns it.**
  The layered rules named the Session's host for it, and the real-workspace lookup that ran next found
  no record covering the path, so `contextOf` fell through to the local provider: Git answered "not a
  git repository" for a checkout that does exist on the host, and nothing was logged or recorded. The
  same lookup also refused a directory two hosts serve whenever no sandbox-policy resolve had happened
  in the previous five seconds. Attribution now uses the producer of the string where one exists:
  `remote/fs.ts` records the host for every remote spelling it hands out
  (`noteMintedRemotePath`), at the one moment it knows both, and both callers recall that record
  (`mintedContextForPath`) after the layered rules decline and before refusing or falling back. The
  record is keyed on the path rather than on a moment in time, so the seven commands a panel refresh
  issues concurrently cannot be attributed to each other's Session. `fs.resolve` also uses the working
  directory it was given when the path falls under that workspace's own remote root, which is the only
  evidence available to a caller that resolved the path from inside a mirror. A replayed
  `working-directory/change` supplies the same pair: the remote's own `/cd` is projected with its host
  in hand, so the directory the panel rebinds its Git runner to — and that a restart's seeded
  projection answers with — is recorded rather than re-derived, which keeps a `/cd` into a directory
  two hosts serve on the Session's own host.

- **`/export` and `/feedback` no longer pretend a mirrored Session can answer them.** Both act on the
  Session log, and a mirrored Session's log is a local projection: `/export`'s browser half downloads
  from the local Host's ZIP route, which reads a *persisted* log — a seeded mirror has none, so the
  download answered `session not found`, and where one existed it shipped the projection rather than
  the remote's authoritative log. `/feedback` appended `feedback/record` to the projection only, so
  the remark never reached the remote and the next rebuild (workspace re-add, prune, another
  machine) discarded it. Both now answer with a named refusal whose text points at the remote DSH web
  UI, and the browser half intercepts the header menu's Download and Feedback items plus the bare
  `/feedback` dialog with the same hint, because none of those reach the command executor. A draft
  mirror keeps the local behaviour: its log really is this machine's.

- **Restoring an archived mirror puts its Agent back, so the conversation can be reopened.** Archiving a
  mirrored Session detached the façade Agent this plugin registers, and a mirrored Session carries no
  persisted log — `#ensureMirrorOnce` seeds it in memory from the remote snapshot. A restored Session
  therefore had nothing for the Host to resume: the row came back in the sidebar, and the first open
  answered `resume failed for session "…": SessionPersistenceNotFoundError … (gateway/internal)`, which
  reads like lost data and is not. Unarchiving now remounts the mirror before the action resolves, and the
  open heartbeat retries the mount when a client switches to a mirror that has none.

- **One unreadable remote Session no longer stops a host's whole mirror reconciliation.** The sync pass
  awaited each Session inside one unguarded loop, so a single failure — an archived remote, an agent
  error, a poison event — rejected the pass and every Session listed after it in that host's catalog
  silently stopped reconciling. Mirrors the user was about to open never got their façade back, nothing
  said why, and the symptom was a Session that stayed broken no matter how long the user waited. Each
  Session is now mirrored inside its own failure boundary, a warning names the ones that were skipped, and
  a stale façade still occupying its own Agent id is detached and retried instead of failing the mount.

- **A mirrored Session no longer accepts writes it cannot forward.** Several Remote namespaces are
  addressed by `Agent`, and for a mirror that Agent is the local façade — registered in the `agents`
  registry, so every `assertLive` guard passes and the service reads or writes *this* machine's state.
  Goal mutations, Team mode, subagent control and message feedback therefore appeared to succeed while
  the machine running the conversation never heard about them: the local banner, the continuation
  driver and the toggle were all wrong, and nothing reported it. The classification is now data
  (`remote/namespace-policy.ts`): `goals`, `agentTeams` and the job roster are forwarded over
  `POST /sessions/:id/goals`, `POST /sessions/:id/team` and `GET /sessions/:id/jobs`, so the owning
  host appends the event and the replay keeps the local projection correct; `job/kill`,
  `subagents.prompt`/`interruptByUser`, `messageFeedback` writes and `session.fork` are refused with a
  `mirror/unsupported` error carrying a localizable reason, live tool results end their stream instead
  of waiting on a process that is not here, and pinning stays local on purpose. Reads that were already
  correct — `goals.get`, todos, permission presets, plan mode, agent preset, model — are untouched. An
  agent that predates a route is refused exactly like a disconnected host — a write reports that the
  operation happened nowhere, a read reports the failure instead of an empty roster — because falling
  back to the local implementation is the silent divergence this classification exists to remove. The
  table is per *operation* (`goals/create`, `job/kill`, `session/fork`, …), not per namespace: a
  namespace-level `forward` would adopt every operation a later release adds, which is how a future
  `job/restart` would start acting on another machine's processes. Anything unclassified is reported
  at startup rather than guessed.

- **Renaming a mirrored Session now renames its remote Session.** The rename only ever wrote
  `session/title` into the local projection, so the remote Web UI kept the old name and the new one
  vanished as soon as the mirror was rebuilt — re-adding the workspace, pruning, or moving machines
  restored the remote's title. The rename is forwarded first and the projection follows the replayed
  event; a refusal leaves the old title and reports `session/title-invalid`. A draft mirror keeps its
  local rename and hands that title over when its first prompt creates the remote Session — and when
  that hand-off fails it now says so, because the rename is what *pins* the title on the remote: the
  prompt still goes out (a refused title must not cost the message), and a toast explains that the
  remote will replace the name with its own automatic title.

- **Queue edits and deletes on a mirrored Session are answered by the mirror.** A follow-up typed while
  a turn runs waits in the mirror's own inbox until `turn/end`, and the composer's edit, delete and
  steer reach it through `sessionController.updateQueue`; that call went to the Host's command, which
  is written for a local Agent's queue, so a mirrored Session depended on the stock method resolving
  the façade by accident — and on the flush continuing to re-read the array it edited. The mirror now
  answers the call itself with the native refusals and a single delivery path, and the `turn/end`
  flush reads the queue as it sends, so the remote receives the message the user left queued. Deleting
  an item also releases the staged uploads it bound (`fileUploads.retirePrompt`, keyed by the message's
  `rpcId`), as the native command does: a removed message never becomes a `user/message`, so nothing
  else would ever retire them, and every image or file it carried stayed staged for good. A promotion
  to steer keeps them, because that message is about to be sent. A message queued on a draft moves onto
  the Agent the `turn/end` flush reads when the first prompt materializes the Session: the draft and its
  materialized counterpart are different objects with separate inboxes over the same Session.

- **A mirrored Session now shows the images its remote tool results carry, and an attachment-only
  prompt no longer becomes two bubbles.** Reverse attachment synchronization was gated on
  `event.type === 'user/message'`, so the `ImageAttachmentRef` a remote `read_image` leaves in a
  `tool/result` never had its bytes fetched: the tool card drew the reference, found nothing in the
  local store, and stayed permanently blank — the same empty picture `remote/attachments.ts` exists to
  fix, reached through a second door. The gate now asks whether an event type can carry a reference
  (`user/message`, `assistant/message`, `tool/result`) and reads the field that type keeps its blocks
  in; the live stream fetches before projecting for the first time; and an image already on disk
  short-circuits before any request, so replaying a log transfers nothing. Prompt pairing compared
  only text, so a prompt carrying just an image or just a file forwarded `text: ''`, never matched its
  echo, and one attachment became two bubbles. The key is now text plus an `attachmentSignature`
  (`type:mediaType:name` of each non-text part, in order) computed by the same function on both sides,
  with text alone still deciding when it is present — and, for a prompt that carries no text, the
  ordered part *kinds* as a third tier, because the remote re-encodes an image on admission (alpha
  routing picks JPEG or WebP) and an exact signature alone would have duplicated every image whose
  media type it changed.

- **A mirrored Session's `@` menu now lists the remote project, and a remote path survives the
  prompt.** The browser's `@` source is answered by this Host's `fileReferences` provider,
  `dsh-file-reference-local`, which walks the local tree with `node:fs` — there is no `ctx.fs` seam to
  intercept — so even with the remote working directory resolved correctly, typing `@` in a mirrored
  Session offered this machine's files (or none at all) under a path that only means something on the
  other host. The query now travels to the host that owns the Session over `POST /file-references`,
  behind a `file.references` capability, and the remote runs the provider its own Web UI runs: ordering,
  ignore rules and the result cap all stay remote, and a directory candidate keeps the menu open.

  A failed read logs the host and falls back to the local list instead of answering empty, because an
  empty menu asserts the remote project has no files — a claim about workspace content that a failed
  read does not support. A path chosen from the remote menu is POSIX-spelled, and on a POSIX client it
  is the *same string* a local absolute path would be, so shape cannot decide which machine owns it:
  a path inside the Session's own mirrored workspace is left as text for the remote to resolve, and
  only a path the mirror does not own is tested against this machine's filesystem (`C:\…` and `\\…`
  anywhere, `/…` only off Windows). The accepted cost is that a Windows client can no longer `@` a
  local POSIX path, which a staged attachment still covers. A blank mirror — a remote Session that
  does not exist yet — keeps the local list rather than materializing one just to read a menu.

- **A mirrored Session's model seat no longer gets stuck on a model the remote cannot run.** The
  remote catalog advertised `agentDefaultModel` verbatim, and that value is composed independently of
  the `llm-pi-ai.providers` map: a provider overlay that mints a different UUID per machine leaves the
  default pointing at another machine's route. Every consumer compares the advertised default against
  the offered groups, so an unroutable default read as "no model is selected" — the Host's directory
  wrote it back on each refresh, the merge's fallback candidates all resolved to null, and the Remote
  section never stayed visible. The catalog now advertises a default only when one of its own groups
  lists it, falling back to the first routable model; the client applies the same rule so hosts still
  running an older agent recover without being re-provisioned.
- **A mirrored Session's working directory is now validated on the host that owns it.** The mirror
  replays the remote's own `working-directory/change`, so the local projection becomes the *remote*
  absolute path — `/data/home/user00/proj`. `dsh-working-directory` then committed `ensure()` through
  `ctx.fs`, which on this side is this machine's disk: that path does not exist on a Windows client,
  and where it did resolve it described the wrong machine. `ensure()` sits on the path of every agent
  tool that resolves a cwd, of the `@` mention menu and of the `/` skill list, so those failed
  together — and the failures were swallowed into `gateway/internal`, which is why an empty menu was
  the visible symptom rather than an error naming a directory.

  `src/remote/working-directory.ts` answers `ensure()` with one `file.stat` on the owning host and
  writes nothing. Both writes the stock service would make are wrong here: the projection append
  would be a second writer for an event the remote already owns, and a "recovery" would rewrite a
  healthy remote cwd to a local default. A Session whose projection is still its local anchor asks
  the remote Session for its cwd once (`session.snapshot`) and caches it per projection, so the warm
  path stays one call. `set()` is refused with `WORKING_DIRECTORY_REMOTE` rather than forwarded: the
  remote owns `/cd`, and a local commit would fork the two logs. Ambiguous ownership is refused, not
  guessed — the same rule the file adapter applies. A non-mirrored Session delegates all three
  methods unchanged, and a composition that mounts no `workingDirectory` is skipped entirely.

- **`file.stat` reports a path's type instead of refusing a directory.** The wire type had no `type`
  field and the agent threw `workspace-file/not-regular-file` for anything that was not a regular
  file, even though `file.list` classified children correctly — so listing a directory worked and
  stat-ing one did not. Left unchecked the local `fs` adapter answered `type: 'file'` for a
  directory, which is the one answer a file tree cannot survive.

  `RemoteFileStat.type` is optional on the wire on purpose: an agent that predates it stays readable
  and the adapter reads an absent value as `file`, so an older agent reproduces exactly the behaviour
  it had rather than failing validation. `file.stat` answers `directory`/`other` with a `version` and
  no `bytes` (no size is defined for a directory here), while `readText`/`readBytes` keep refusing a
  non-regular file — now with an explicit guard, because moving that throw out of the stat would make
  a directory read report "0 lines", which is indistinguishable from an empty file.

  Two error translations change with it. A read of a directory reaches the Host as
  `FS_NOT_REGULAR_FILE` rather than a raw protocol error — the code this repository had not used
  before, and the honest one: the path exists, and `FS_NOT_FOUND` would send a reader to check a path
  that is correct. Directory reads through `readText`/`readByteRange` now pass through the same
  translation as `stat` and `readBytes`; they previously let protocol codes through untranslated.

- **Concurrent `/` menu reads share one tunnel round trip.** `ui-commands` re-reads a Session's
  command catalog on every keystroke, and the five-second cache only answered *settled* reads: once it
  lapsed, a burst of input started one request per key while each waited on the previous one. Both
  catalog reads now run through the repository's single-flight helper, keyed like the cache, so a
  burst resolves once. A cancelled skill read rejects the shared flight, and every caller then takes
  the local fallback a timeout already takes.

- **A queue action this build does not know is refused instead of deleting the item.**
  `sessionController.updateQueue` handled `edit` and `steer` explicitly and let every other `kind`
  fall into the removal branch; a client sending a fourth action variant would have withdrawn the
  user's queued message rather than have the mutation rejected. The kind is now checked before the
  inbox is touched and answers `gateway/bad-request`.

- **A host without `attachment.read` says so once, at debug.** A replayed reference on an old agent
  leaves a placeholder in the transcript, and the sync returned `unsupported` without logging —
  the one state a user could not diagnose. The missing route is now named with the host and object,
  at the same level the pruned-object case uses.

- **A working-directory change on a mirrored Session now reaches the host that owns it.** Forge's
  worktree flow (and `dsh-experimental-worktree`'s `continueInProject`) creates the checkout and then
  commits the new directory through `workingDirectory.set`. On a mirrored Session that call was refused
  with `WORKING_DIRECTORY_REMOTE`, because a local commit would rewrite this side's projection while the
  remote Agent kept executing elsewhere — honest, but it left the flow unusable and the checkout
  stranded. The call is now forwarded over `POST /sessions/:id/working-directory`: the owning host
  resolves the path against its own directory, validates it, and appends `working-directory/change`,
  which the mirror replays, so the projection converges with no second writer. A draft mirror (no
  remote Session yet) and an agent that predates the route are still refused rather than fallen back to
  a local commit. The commit also injects a `working-directory` notice into the remote conversation;
  the mirror drops it as model context, so no duplicate bubble appears.

### Removed

- **The fake-host Playwright suite and `packages/testkit` are gone; the real-host acceptance harness
  replaces them.** The suite booted an isolated DSH Web host wired to an in-memory fake agent through a
  fake `ssh` binary, so what it measured was the plugin's agreement with a stand-in rather than with a
  machine a user has. `scripts/e2e-review/` exists precisely because that class of test had already
  passed two real defects, and a second fake layer means maintaining a description of the wire contract
  that drifts from the contract. `scripts/acceptance/` now boots the same isolated host against a
  **real** SSH destination (`drivers/host.mjs`); `pnpm test:e2e`, `playwright.config.ts`,
  `scripts/test/test-e2e.mjs` and the `@dsh-waypoint/testkit` package are deleted.

  The cost is real and is not hidden: until the `ui` scenarios land, the behaviours that suite covered —
  lazy session creation, draft isolation, disconnected-host refusal, restart promotion, approval
  bridging, the remote terminal — have **no automated coverage**. `docs/contributing/acceptance.md` lists each one
  against the scenario that will take it over.

- `scripts/release/screenshots.mjs` now captures against a real host and needs `--target <ssh-alias>`:
  a machine whose remote agent is already installed and live, plus Chrome or Edge. It cannot be
  regenerated offline, so the four committed images stand until the next run. The guard that refuses to
  capture unless discovery read only the run's own temporary SSH config is unchanged, for the same
  reason: a host falling back to `~/.ssh/config` would render every alias the operator owns into a
  published picture of one host.

## 1.1.4

### Added

- **`ask_user_question` from a mirrored Session now shows its card locally instead of silently
  disappearing.** Only `approval/request` was bridged, so a remote agent that asked a question waited
  for an answer that never arrived: the card only ever existed in the remote Web UI, which is exactly
  the context a mirror user does not have open. The plugin now bridges the second human-interaction
  seam the same way it bridges the first — the remote agent prepends a listener to
  `user-questions/request` (`#bindQuestions`), replays the pending set over the new
  `GET /questions/events`, and the local side rebuilds the waterfall through
  `scopeTarget(runtime.agent, …)` before returning the answer to `POST /questions/answer`.

  Three rules differ from the approval bridge, and each one is a failure the naive port would have
  caused. The agent only claims a question while a local stream is attached, because an approval can
  resolve `unavailable` — which reads as a refusal — while a question resolves into a tool result the
  model acts on, so "nobody was listening" must never become "the user declined". A new `delegated`
  outcome reports that no local mirror can show the question, which hands it back to the remote UI
  instead of reporting a decision a human never made. And the wire carries no `wait` field: a timed
  wait would make the local card attach to a foreground stream owned by the *local* Host's
  `userQuestions` service, which has never heard of a remote call.

  Neither bridged seam has a clock by default: `questionTimeoutMs` and `approvalTimeoutMs` both
  default to `0`, meaning wait indefinitely, because neither `dsh-user-questions` nor
  `dsh-user-approval` contains a timer. Adding one would make this plugin the only part of the system
  that decides a person has taken too long, and the thing it produces at that point is not an answer.
  A deployment may opt in; an expiring question then fails with `ASK_UNANSWERED` rather than
  `ASK_CANCELLED`, because "the question was never seen" and "the user withdrew it" are different
  facts. Both capabilities (`question.follow`, `question.answer`) are required before the local side
  opens the stream, so an older remote agent keeps its current behaviour and an older plugin keeps
  its current behaviour against a newer agent.

- `session.file-attachment` and `attachment.read` capabilities, plus `POST /attachments/read`, so a
  client can tell before sending whether a host can carry attachments in either direction. An older
  agent is refused with a Reinstall instruction rather than a silent drop.
- `session.catalog` and `session.command` capabilities, plus `POST /catalog/commands`,
  `POST /catalog/skills` and `POST /commands/execute`. Each is separate because they fail differently:
  an agent without the catalogs keeps its local answer, while an agent without command execution
  delegates execution instead of accepting a line it cannot run. Both catalog routes accept either a
  Session id or a draft's `{ agentPreset, cwd }`, so a mirrored conversation shows a populated menu
  before its first message.
- `mirrorRemoteCatalog` (default on) and `mirrorCommandTimeoutMs` (default 120 s). A command handler
  may legitimately run for minutes — `/compact` performs a summarization call — so the request timeout
  that suits a metadata read would report a failure for work still in progress.
- `RemoteMirrorService.forwardedSelection`, the model a mirror would forward for one local Session.
  It exists because the Agent façade can no longer answer that question, and it is what the
  model-selection tests now assert on.

### Fixed

- **A bridged approval no longer gives up after a hard-coded ten minutes.** The remote agent used to
  answer `unavailable` ten minutes into any approval nobody had replied to. `dsh-user-approval` has
  no such timer, and its `unavailable` outcome means "no answerer was reachable" — so the constant
  reported "nobody replied yet" in the vocabulary of "nobody could be asked". The wait is now
  indefinite by default (`approvalTimeoutMs: 0`); a deployment that wants a bound sets one and gets
  the same `unavailable` outcome, which is truthful once a timer is genuinely the explanation.

- **Archiving a mirrored Session now archives its remote Session, and unarchiving restores it.** The
  sidebar's Archive action went straight to the Host's `workspaceRegistry`, which knows nothing about
  mirroring, so only the local projection was hidden: the remote Session stayed alive and listed, the
  next reconciliation mirrored it again, and the archived conversation reappeared after every restart.
  The plugin now interposes on the registry's `archiveSession`/`unarchiveSession` — the same one-layer
  host-side replacement `remote/files.ts` uses for files — and forwards a user's archive to
  `POST /sessions/:id/archive`, restoring through the new `POST /sessions/:id/unarchive` route and the
  `session.unarchive` capability added in this release.

  Both directions ship together and are required before the plugin touches the remote at all. DSH's
  `ArchivedSessionGate` rejects every model step of an archived Session, so a remote archived by a
  plugin that could not restore it would leave a mirror that opens, shows its history, and silently
  refuses to answer. On an agent that does not advertise both capabilities the plugin archives locally
  only, exactly as before; reinstall the remote agent to get the round trip.

  The plugin's own cleanup — removing a workspace, pruning a subagent mirror, hiding a test workspace,
  abandoning a promotion — never reaches the remote, because `stopActivity` cannot express that
  distinction (the internal helper always passes `true`); those archives are marked in-process instead.
  An archived mirror is also no longer recreated on restart, which is what makes the fix hold for
  records archived before this release as well — nothing is deleted, so unarchiving still works.

- **A failed remote archive is reported instead of failing silently.** The local archive is written
  first, so a host that is offline or refuses the call leaves the row hidden and cannot resurrect it —
  but the remote Session is still live, any running turn was never stopped, and nothing retries. The
  client is now told: a short toast arrives through the heartbeat the page already polls, saying the
  remote Session could not be archived and is still running. Unarchiving stays fail-closed by contrast;
  a remote that cannot be restored keeps its local archive rather than handing back a conversation that
  silently rejects every prompt.

- **A forwarded file now reaches a Session nobody has opened yet.** An attachment is admitted before
  `promptSession` hands the prompt to `sessionController.prompt`, and that hand-off is what resumes a
  cold Session — so at admit time there was no live Agent. The agent read `ctx.agents.get()`, a
  synchronous table lookup, answered `undefined`, and refused the whole prompt as `session/not-live`
  even though the next step would have woken it. Text prompts never hit it because they need no Agent
  until that same step, which made "text works, files do not" look like an attachment bug rather than
  a resolution-order one. Admission now uses `fileUploads.uploadStream`, which takes a Session id and
  resolves the Agent itself — resuming on a miss through the controller's registered resolver — so one
  path serves cold and warm Sessions.
- The same bug affected every "cold Session plus attachment" entry, not only mirrored ones: a browser
  upload to a Session opened for the first time failed the same way. It surfaced as the generic
  "remote agent returned an error", because `session/not-live` carries no user-facing wording.
- **A prompt the mirror refuses now tells the user instead of vanishing.** The failure was reported
  through `agent/error`, which the Host relays into the client Session's `lastAgentError` — a field no
  component renders. So a refused prompt produced no visible reaction at all, and a correct refusal
  looked like a message that disappeared. The failure now also queues a notice on the channel the
  archive-failure toast already used: it rides the claim heartbeat and becomes a toast, carrying the
  localizable reference and its `{path}` parameter so the specific cause reaches the user. A cause with
  no localizable text falls back to one generic sentence rather than a raw host message.
- Notices are shown only while the Session they belong to is still the one on screen, so a failure from
  a conversation the user has left does not interrupt them or point at the wrong transcript.
- **A file picked in the Desktop application now reaches a mirrored Session.** The Desktop preload
  exposes a host-path bridge, and the composer prefers a path over an upload whenever that bridge
  answers — so a non-image file became an `@path` reference instead of an attachment, and a mirrored
  Session sent that path as ordinary text. The remote could not open it: `relativizeToCwd` strips the
  workspace root only when the path is under it, and a mirror's root is an empty local anchor, so the
  reference usually arrived as an absolute path on the *user's* machine. Images were unaffected
  because the composer short-circuits them to the upload branch first, and `dsh web` was unaffected
  because it has no bridge at all — which is exactly why the failure could not be reproduced in a
  browser.
- The plugin now resolves such a reference itself (`#resolveTextReferences`): an `@`-prefixed absolute
  path is confirmed with `stat` and forwarded as a `file` part through the channel a picked
  attachment already uses. The `@` prefix is required so prose containing `src/main/index.ts` or a
  bare `C:` is never read as a request, and `stat` — not the shape of the text — decides whether
  something is forwarded.
- A reference that cannot be forwarded now fails with the path named, instead of travelling as text
  the remote cannot open: a missing path, a directory, a file over the forward limit, or a remote agent
  without `session.file-attachment` each report their own cause.
- The rewritten text replaces `@<path>` with `[<name>]`, and the pending entry records the text
  actually sent. Pairing an echoed `user/message` is by text, so keeping the original reference there
  would have appended the echo as a second bubble.
- **The right-sidebar file panel now opens a local path instead of failing on it.** Reading a file by
  its own absolute path in a mirrored Session reported
  `remote file path is outside the mirrored workspace: C:/…/plugin.json`. The path resolver
  saw three cases — a remote absolute path, a path inside the local anchor, and a remote absolute path
  outside the workspace — and threw for everything else, which is what a Windows drive path is: absolute
  in the local syntax, impossible in the remote one. Naming the mirror was the wrong reading. Such a path
  can only exist on this machine, so it now answers "local-only" and the adapter's existing not-mirrored
  branch serves it from the stock service — the same branch that already handles every ordinary local
  workspace. The reference is not an accident either: the Desktop composer turns a picked non-image file
  into an `@<path>` reference, so a mirrored transcript holds these paths by design. The refusal that
  remains is a relative path escaping the anchor, which is a statement about the request rather than
  about the mirror.
- **A mirrored `/compact` now shows its compaction card.** The card is built from two pieces of remote
  evidence, and both were being filtered as "not the conversation": the `compaction/summary` carrying
  the text and token accounting, and the `user/message` whose `surfaceOp` replaces the compacted span.
  The second one was collateral damage — the rule that drops injected context (`source.kind !== 'user'`)
  caught the checkpoint too, although a checkpoint is a real surface replacement rather than injection.
  The summary is now replayed with its `rawOutput` reduced to the `reasoning` blocks — the summary
  text is already a projection of the rest, and the thinking is the only part with a reader (the
  trajectory panel) — while the checkpoint is replayed as a replacement, and the remote
  `compaction/start`/`compaction/end` pair is still dropped because a local copy of the remote lock
  would imply a transaction this log cannot run.
- **A replacement range crossing into a mirrored Session kept the remote numbering.** `remapRemoteEvent`
  translated `sourceEventSeqs` but passed `event.surfaceOp` through untouched, so replaying a
  replacement deleted whatever local events happened to carry those seqs. The branch had never executed
  against real data — every replacement event was filtered — which is why it was wrong for months
  without a symptom. The span is now computed over the part of the range this log actually holds, so a
  compaction whose boundary falls on an unreproduced injected message still places instead of vanishing.

- **A mirrored Session's `/` menu now offers the remote agent's own commands and skills.** The menu is
  served by Host services backed by scoped registry layers, and a mirror's Agent façade joins no Agent
  preset — so `/goal`, `/compact`, `/plan` (which the Web surface keeps off the host plane and mounts
  inside a preset) and the project's skills were simply absent. Both catalogs and command execution are
  now answered by the host that runs the Session: `commands.list`, `commands.execute` and
  `sessionSkillCatalog.list` forward for a mirrored Session and delegate unchanged for everything else.
  A draft mirror answers through its preset without creating a remote Session; executing a command
  materializes one first, because the registry logs its lifecycle there.
- **That menu no longer empties out when the remote Session is cold.** After a remote DSH restart or a
  reconnect no Agent is bound to the Session, which is the ordinary state and exactly when someone types
  `/` in a conversation they have not resumed. The read answered `session/not-live`, the local adapter
  degraded to its own list, and the menu lost every remote command and skill with only a `debug` line to
  show for it. It is now answered the way a draft already was — lease the preset the log recorded and
  resolve the directory from the same observation a resume restores — so reading a menu never wakes a
  Session. `execute` still requires the live Session, because a command appends its lifecycle to it.
- **A command run in a mirrored Session now renders where it belongs.** The remote's `command/done`
  carries `sourceEventSeq` in the remote numbering, and the chat command node adopts that value as the
  event it follows, so an unremapped citation pointed at whatever local event happened to carry that
  seq. The mirror now rewrites it into its own log and drops it when the target is unknown.
- **An attachment sent from a mirrored Session now reaches the remote Session.** A file was dropped
  silently: `promptParts` recognised only `text` and `image`, so a file-only prompt returned before
  anything was sent and a mixed prompt arrived without it. The local transcript had already shown the
  message as accepted, so the symptom was "my file is in the session but the remote never saw it". A
  `file` part now travels as its own `content` entry, and a host without `session.file-attachment`
  refuses before sending instead of losing it.
- **An image prompt in a mirrored Session was rejected as "agent busy".** Local prompt admission
  resolves the model through `ctx.llm` whenever the content carries an image, and a `direct`-mode
  host's model exists only on the remote — so resolution threw `LlmError NO_ADAPTER`, which admission
  wraps as `session/agent-busy`. Text prompts never reach that check, which is why only attachments
  failed. `RemoteMirrorAgent.model.current()` now reports no local route, which is the truth: the
  model runs on the remote Host. The composer's selectors read the remote catalog and the forward path
  reads `selectionFor`, so neither was relying on it.
- **A remote user's attachments now appear in the mirrored Session.** A replayed `user/message`
  carries durable references whose bytes live only on the remote host. Nothing fetched them, so an
  image rendered blank for the life of the Session, and a file could be seen but not opened. Both are
  now copied into the local store before the message is projected — a prefetch, because the image
  loader never retries a miss. Files are re-saved verbatim (same bytes, same content address);
  images are published byte-for-byte under the id their digest names, because an image's id covers an
  object that was already normalized remotely and re-encoding it would change the digest.
- **A local terminal no longer fails with "Terminal attachment requires a Remote invocation".** The
  gateway terminal adapter captured each stock method with `.bind(controller)`, which freezes the
  `this` of *install time*. The Typert Gateway never calls a service method on the instance: it builds
  a per-call view with `receiverContext.extend({ invocation })`, and the stock `attach` reads
  `this.ctx.invocation.uplink` from it. So the bound delegate saw a context with no invocation and
  threw — for **every** Session, local ones included, since the local branch is exactly the one that
  delegated to the stock method. The delegates now forward the call-time receiver, and restore goes
  through `remote/install.ts` so unload puts the instance back. The regression test asserts a local
  `attach` reaches an invocation-carrying receiver; it fails on the previous code.

## 1.1.2

### Changed

- **The tested DSH release moves from `0.2.2-rc.3` to `0.2.2-rc.5`.** CI's `DSH_TARGET`, the
  installer's `--dsh-version` default, `FALLBACK_REMOTE_DSH_VERSION`, the committed dependency
  baseline and the supported-version matrix all follow it. **No plugin code changed**, and no peer
  range needed widening: `>=0.2.2-rc.2 <0.3.0-0` already admits `rc.5` under both DSH's
  prerelease-inclusive check and npm's stricter one, and `@deepseek-ai/cordis` (`4.1.0`) and
  `@deepseek-ai/schemastery` (`3.19.0`) are unchanged between the two. Of the 338 DSH packages, 16
  changed; `dsh-api-terminal-controller`'s `lib/index.js` — the service this plugin patches — is
  byte-identical, and the only relevant difference (`dsh-api-remotes`) is confined to its browser
  bundle. The full suite passes unchanged.
- **The package description and keywords name what the plugin does.** The npm listing carried a
  serialized feature list ("host registry, SSH tunnels, remote workspace/session discovery, an
  authenticated Connection RPC surface, …") instead of a sentence a reader can act on, and five
  keywords that no plausible search uses. It is now one sentence — SSH remote development for
  DeepSeek Harness, mirroring remote Sessions into the sidebar with terminals, files and dev servers
  over one tunnel — with keywords for the words people search for (`ssh-tunnel`, `remote-session`,
  `remote-workspace`, `dev-server`, `port-forwarding`).

### Documentation

- **Both READMEs and the package README show the plugin.** The Settings host list and the
  add-workspace dialog were only described in prose, which left the plugin-market entry — the page
  most people see first — as a wall of text with no image at all. Each page now opens with the host
  list and the add-workspace dialog, in both themes.
- **The READMEs carry the Awesome DSH Plugin badge.** The project has been listed in
  [awesome-dsh-plugin](https://awesome-dsh-plugin.com) under **Remote & Mobile** since 2026-11-19;
  the badge links back to the list.
- **[Adapting to a new DSH release](docs/contributing/adapting-to-dsh-releases.md) is rewritten around the
  measurements that actually decide a migration.** It gains a step 0 that asks which npm channel the
  release is on, whether the plugin installs **into a real DSH runtime** (rather than into a bare
  directory, where npm invents an optional-peer resolution no profile would have), and which packages
  changed by comparing built output rather than version numbers. It also records two answers that were
  wrong until they were measured: that the plugin cannot install into a newer line because a bare
  directory reported a conflict, and that a differing package always means work — `dsh-api-remotes`
  differed only in a browser bundle this plugin never patches. It documents the npm-versus-pnpm
  prerelease divergence and why widening the peer range broke a line that installed cleanly, and ends
  with the `rc.3 → rc.5` move as a worked example to compare the next one against.
- **The DSH dependency range records what it does and does not admit.** DSH evaluates
  `engines.dsh` with `includePrerelease: true` while npm and pnpm use semver's defaults, so the
  current `>=0.2.2-rc.2 <0.3.0-0` admits the whole `0.2.2` line to an installer but not the
  `0.2.3-alpha.*` line. Widening it to cover those prereleases was implemented, measured and
  reverted in this release: npm resolves every optional DSH peer to the highest matching version, so
  admitting `0.2.3-alpha.*` pulled in `dsh-api-terminal-controller@0.2.3-alpha.2`, whose
  `@deepseek-ai/cordis@~4.2.0-alpha.1` conflicts with `cordis-plugin-include@1.2.0-alpha.1` — and the
  install then failed on `0.2.2`, which installs cleanly today. `docs/contributing/adapting-to-dsh-releases.md`
  now records that measurement, and `packages/local-plugin/test/peer-range.test.ts` pins what each
  evaluator decides for every published DSH release so the range cannot drift silently.

## 1.1.1

### Added

- **Proxy mode now offers this machine's models on the remote host.** A host using **Local proxy**
  used to advertise exactly one provider, derived from `DEEPSEEK_BASE_URL`, so a Session mirrored from
  that host could only pick a DeepSeek model even though every request was already arriving locally.
  The local `llm-pi-ai` providers are now projected onto the remote: each one keeps its own `api`,
  models, compatibility settings and headers, is published at `<proxy>/p/<provider-id>`, and reaches its
  own configured endpoint with its own key. Nothing is translated between wire protocols — the remote
  speaks the dialect its own profile names, to the endpoint that profile names.
- **`ModelCredentialProxy` takes a route table instead of one upstream.** A route with an empty id is the
  catch-all that keeps the DeepSeek path byte-for-byte identical; a named route answers `/p/<id>/…` and
  uses its own upstream base path and key. An unknown `/p/<id>` answers `404` and contacts no upstream,
  because falling back to another provider would bill the wrong account and return another vendor's
  answer.
- **`mirrorLocalProviders` / `mirrorProviderIds`.** The first turns the projection off (default `true`);
  the second publishes a subset. A provider with no `apiKeyEnv` — OAuth or cloud-metadata auth — has no
  key to forward and is skipped with a warning rather than given an invented one.
- **`HostInfo.modelRouteIds`.** The remote reports the provider routes its live `llm` registry
  resolves, so a refused or ignored overlay is visible as a different set instead of as a prompt failing
  later. The field is optional, so `PROTOCOL_VERSION` stays `1` and an older agent keeps working.

### Changed

- **Installing remote Node.js is one menu click, and the label now says so.** The host card's detail
  pane carried a **Remote Node.js** button that opened a panel, which meant the action sat behind two
  disclosures (expand the card, then open the panel) and, in the common case, answered "already
  satisfied, nothing to install". It is now `⋯` → **Install remote Node.js**,
  the same shape as **Reinstall remote agent**: the host probes, installs nvm plus the latest LTS only
  when the probe says the current runtime will not do, and reports the outcome as a status line on
  the card. The word "manage" described the panel rather than the result, and it disagreed with the
  provisioning errors, the README and the bootstrap script, all of which already named **Install remote
  Node.js**; "reinstall" would be wrong in the other direction, because the installer adds a
  version-managed runtime and never replaces the one the account has. `host/node` (the read-only
  probe) is gone with the panel that was its only caller — the verdict now travels on the host view
  as `HostView.node`, so a run that outlives a page reload still reports itself. A failed runtime
  install leaves a connected host connected instead of moving it to `error`.
- **The installer writes a profile overlay and passes it to `dsh web`.** The projection is rendered as a
  patch list (`$DSH_HOME/waypoint-agent/model-routes.json`) and added to the systemd unit and the nohup
  launcher as `--patch`. It is JSON — a subset of YAML 1.2, so a valid patch list — because hand-building
  YAML would have to escape display names, descriptions and arbitrary headers, and the first missed case
  would corrupt a provider instead of failing loudly. It reaches the host base64-encoded so no
  operator-authored byte can be read as shell syntax. An empty projection removes a previously written
  file, which is what switching a host back to direct mode needs.
- **A proxied host stops offering providers configured on the remote itself.** A patch layer replaces a
  row's whole `config` rather than merging into it, which is what makes "the remote list is the local
  list" true. `mirrorLocalProviders: false` restores the previous behaviour.
- **Publishing a dev-server port is now a click.** Settings → **Remote development** → **Remote ports**
  is gone, along with `remote_port_forward`, `remote_ports_list` and `remote_port_forward_remove`. In a
  Session mirrored from a remote host, clicking a loopback address in the transcript publishes that port
  on local loopback and opens the page in the sidebar Browser tab. A forward only makes sense on the
  machine holding the SSH connection — the same machine that draws the browser — so the tool family could
  never be called by the Session that needs the port, and the remote agent has no route to create one.
- **The published set is memory-only.** `HostRecord` no longer carries `forwards`, and a registry written
  by an earlier build still loads because the field is ignored rather than validated. A restart or a
  reconnect clears the set and the next click republishes, so there are no rows left for a user who no
  longer remembers asking. The host's expanded row in Settings lists what is currently published, which
  is also where a refused bind explains itself.
- **One `ssh` child per published port**, instead of one per host carrying every `-L`. A running `ssh`
  cannot gain a `-L`, so the old shape restarted the first port's child whenever a second was published,
  dropping any page already reading through it. That was tolerable when publishing was a deliberate visit
  to a card; it is not when it happens during ordinary use.
- **`host/ports` and `host/ports/remove` are gone**; `host/ports/add` became `host/ports/publish`, which
  takes no local port and answers with one row. `parseLoopbackUrl` accepts a scheme-less `localhost:5173`
  as well as `http://…`, because `new URL('localhost:5173')` parses as scheme `localhost:` with an empty
  host and a base argument does not change that.
- **`install-local` installs into the `desktop` profile instead of printing instructions.** It used to
  pack, print a tarball path and stop, leaving a second manual step, because `dsh plugin --profile
  desktop` is refused at argument parse time. That refusal is fed by a boolean parameter of the exported
  `runCli(options)`, so the script imports it and passes `manageDesktopProfile: true`: the install then
  runs through the Host's own `runProfilePnpm`, including the file lock, the compatibility preflight and
  the `reconcile` step that registers the bundle. Nothing is reimplemented. Two platform facts shape
  the implementation: only the application's runtime can read inside `app.asar`, so the script
  re-executes itself under it when started with plain Node; and a bare Windows path is refused by
  `import` with `ERR_UNSUPPORTED_ESM_URL_SCHEME`, so the CLI is imported through a `file://` URL. The
  packed tarball travels in `DSH_INSTALL_TARBALL` because spawning pnpm from that runtime fails on
  Windows. Quit DSH before installing: a running Host holds the plugin files that pnpm renames.
- **`install-local.sh` is now `install-local.mjs`.** A shell cannot do this portably on Windows — `node`
  need not be on its PATH, a Windows Node can lose stdout through a WSL command substitution, and the
  resulting `/mnt/c/...` path is unreadable to the Host — and the desktop install needs to become the
  application's own process, which a shell script cannot arrange for itself.
- **`test-sandbox.sh` is now `test-sandbox.mjs`** for the same reason, and it is the one documented
  command for an isolated environment. Four shell idioms each failed on Windows: `mktemp -d`,
  backgrounding with `&` plus `kill`, polling a log with `grep -o`, and a heredoc. The replacement
  compares resolved paths before adopting a `DSH_HOME` (so `~/.dsh/../.dsh` and a case difference are
  still refused), spawns the host without a shell — one would split a path containing spaces — and
  stops it on exit, including the shim's grandchild on Windows. It reports the tokenized URL it waited
  for and writes the `test-visibility.json` manifest rather than deleting test workspaces.

### Fixed

- **The changed-files card was empty for every mirrored turn.** Two independent defects, both found
  by driving the real mirror code against a live remote checkout. The prefetch that fills the card's
  synchronous cache ran *before* the append that records `localSeq -> turn`, so it looked up a
  mapping that did not exist yet, resolved synchronously, and cached nothing; and the live event
  stream never prefetched at all, so a turn produced after the mirror attached could not get a card
  even in principle. The fetch now takes the remote coordinates from the caller, and both arrival
  paths await it before projecting — which is what makes "the summary is already present once the
  event is visible" true rather than merely intended. A turn already in the cache is not re-fetched,
  so a replay costs one round trip per turn, and a host that never answers delays the event up to
  `PREFETCH_TIMEOUT_MS` and then degrades to no card rather than to a lost event.
The Forge panel could not read Git information for any mirrored workspace, and the three defects
below had to be fixed together for it to work at all.

- **The agent refused every command the panel sent.** `gitIn()` never emits a bare subcommand: it
  builds `[git, --no-optional-locks, -c core.hooksPath=…, -c core.fsmonitor=false, …args]`, and its
  diff argv adds `-c core.quotePath=false` before the subcommand. The bridge read `args[0]` as the
  subcommand, so the very first `rev-parse --show-toplevel` was refused as
  `git subcommand "--no-optional-locks" is not permitted` and the panel could only render
  **Git information could not be read**. The argv is now parsed the way Git parses it: leading
  global options, then the subcommand. `show-ref`, `config` and `hash-object` were also missing from
  the allowlist and are now allowed, which is what the branch listing, filter overrides and
  empty-tree comparison need.
- **Global options are forwarded, not just tolerated.** `-c`, `--config-env`, `--work-tree` and
  `--git-dir` now reach Git, because they carry real semantics: dropping `core.quotePath=false`
  corrupts every non-ASCII path in a diff, and dropping `--work-tree` aims a worktree `reset` at the
  wrong checkout. The agent's own `-c` for hooks and the filesystem monitor comes after the caller's,
  so its settings still win.
- **The allowlist no longer pretends to be a security boundary.** It gained `check-ref-format`,
  `worktree`, `reset` and `add`, so the worktree service and change recorder work on a mirrored
  workspace instead of throwing. Narrowing argv never contained anything: the agent already exposes a
  full PTY, and a repository's own `.git/config` runs programs through an ordinary `git diff`
  (verified on a real host — a `.gitattributes` rule plus `filter.<name>.clean` executes), so the
  gate is about clear errors, not safety. `env` likewise drops only client-local path variables
  (`PATH`, `HOME`, `TMPDIR`, …) that cannot mean anything on a Linux remote, and forwards the rest.
- **A repository without `.gitattributes` failed every diff.** The Forge panel reads that
  optional file inside `try/catch` and tolerates only `FsError` + `FS_NOT_FOUND`, while the
  adapter rethrew the protocol's `workspace-file/not-found`. The result was a changed-files view
  that worked only on repositories that happened to have the file. `stat`, `lstat` and the stat
  `readBytes` performs now map that code, and a failure that is not "not found" still propagates.
  Found by driving the Forge panel's own code against a real remote checkout
  (`scripts/e2e-review/`); the unit tests only ever read files that exist.
- **Path interception only knew the local anchor.** The first inspection canonicalizes the paths Git
  printed, so from that point on the panel works in the *remote* namespace: its runner's `cwd` is the
  remote checkout and each changed file is read relative to it. `subprocess.spawn` did not recognize
  that `cwd` and fell back to the local provider, `fs.resolve` handed the panel a local path for
  `--show-toplevel`/`--git-common-dir`/`--git-dir`, and `sandbox.confine` did not treat the remote
  root as mirrored. `RemoteMirrorService.remoteContextForRemotePath` is the remote-namespace lookup
  all three now consult alongside `remoteFileContext`.
- **A remote path no longer decides which host owns it.** The remote-namespace lookup above matched
  the first workspace whose `remoteRoot` was a prefix of the path, which is not the same question as
  "which host owns this". A host that once ran a Session from a home directory keeps an `ungrouped`
  workspace rooted at that whole directory, so it encloses every checkout on every host. The
  changed-files card then vanished for a mirrored workspace: its `forkPoint()` command is the only one
  in an inspection that starts from the remote path rather than the anchor, it was attributed to the
  enclosing host, and `git` cannot start in a directory that host does not have — reported as
  `spawn git ENOENT`, which reads like a git failure but means the process never started.

  Attribution now has three layers, and each removes a different false answer:

  1. **`ungrouped` workspaces never answer it.** Their root is the directory a Session happened to
     start in, not a checkout, so `/data/home/user00` no longer claims every project beneath it. They
     still host Sessions and still count for confinement, which asks a different question.
  2. **An exact `remoteRoot` beats an enclosing one**, which is the shape that matters: `forkPoint`
     passes the canonicalized checkout root verbatim, so the workspace it belongs to matches exactly.
  3. **A genuine tie between two real workspaces is settled by the Session that asked.** Two hosts
     really can serve the same absolute directory, and then no string is decisive. A mirror Session's
     `header.cwd` is its anchor, and an anchor maps to exactly one host, so `subprocess.spawn` —
     which carries no Session of its own — reads the anchor recorded when Forge resolved that
     Session's sandbox policy, one synchronous step earlier.

  `remoteContextForRemotePath(path, hostId)` still takes the host as a required input;
  `resolveHostForRemotePath` narrows a path to a single host, and `ownsMirroredRemotePath` answers the
  separate "does any mirror claim this" question confinement needs. A path that survives all three
  layers still raises with the directory named, rather than falling back to another host or to the
  local provider — the fallback that used to make "which host?" look like "not a mirrored workspace".
  See mirror/path-owner.ts and mirror/attribution.ts for the current rule.

## 1.1.0

### Added

A mirrored workspace now answers the two native review surfaces, with no UI change.

- **Forge panel — Local changes.** The panel runs every Git query through `ctx.subprocess` and reads
  file contents through `ctx.fs`; both now route a mirrored workspace to its remote checkout, so the
  branch/fork-point view, the changed-file list and per-file diffs describe the remote repository
  instead of the empty local anchor. `remote/sandbox.ts` returns argv unchanged for those commands
  because a locally confined argv names a wrapper the remote host does not have.
- **Changed-files card.** `workspaceChanges.summary` is synchronous and addressed by the local event
  sequence, while the record lives in the remote process; the mirror now fetches the summary just
  before it appends the announcing event, so the card has its data the moment it renders. `diff`
  round-trips on demand.
- The remote agent gains two capabilities, `git.exec` and `workspace.changes`. `git.exec` is a
  read-only Git bridge with a subcommand allowlist, **not** a general remote exec: a non-`git`
  `argv[0]` is refused locally, and the agent refuses anything outside its allowlist. An agent that
  predates this change reports `error.agentOutdated` and Settings offers **Reinstall**.
- Summaries are not persisted. Cross-restart behaviour matches the local experience exactly, except
  that a local restart while the remote DSH still runs keeps its change cards — a case the local
  workspace cannot offer.
- Open a remote dev server in the right-sidebar browser. The native browser renders pages on this
  machine, so `http://localhost:5173` typed there reaches a server here, not on the remote host — and
  unlike files and terminals there is no Host service to shadow, because
  `dsh-client-ui-sidebar-browser` has an empty Host half and navigates with the client's own `loadURL`.
  Settings → **Remote ports** now publishes a remote loopback port on this machine's loopback through the
  existing SSH transport (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`), so the unmodified browser
  loads the remote page. The same port number is preferred, which is what keeps a dev server's own
  absolute links working; when that number is taken locally an ephemeral port is used and the card warns,
  while an explicitly requested busy port is reported as an error rather than silently moved. The forward
  is raw TCP, so WebSocket and HMR work, and it rides its own ssh child so adding a port never restarts
  the agent tunnel the session mirror follows. Desired ports persist on the host record and are restored
  on reconnect; a failed forward turns only its own row into `error` and leaves the host connected.
  `remote_port_forward`, `remote_ports_list` and `remote_port_forward_remove` expose the same three
  actions to an agent — ungated, because a forward copies no credential. Disable with
  `portForwarding: false`.
- Search a remote workspace from the native file panel. `POST /files/search` joins the agent's file
  surface (`file.search` capability) and the host-side adapter, so the panel's search box answers from
  the remote tree instead of the empty local anchor. Matching follows the Host's own rules — a query
  without `/` matches an entry name at any depth, one with `/` matches a workspace-relative path — and
  the result keeps `truncated` and `incomplete` separate, because a walk stopped by its budgets must
  not be presented as "no results". The walk never follows a symlink and never leaves its root.
- Report a broken file-routing contract instead of showing an empty tree. The install step compares the
  live `workspaceFiles` service against the methods the adapter replaces, names any that are missing in
  the log, and exposes `fileRouting` in the state the Settings page reads. The adapter also now returns
  a restorer that runs inside `ctx.effect`, deleting only the own properties it created.
- Drop the `dsh-better-sidebar` integration. The native **Workspace files** panel already browses a
  remote workspace without it, so the extra tab, its stylesheet, its glyph map, its tests and its copy
  were dead weight in any profile that did not install that plugin.

### Fixed

- **Remote terminals work again.** The bundle disabled the stock `terminal-controller` row and mounted a
  bundled fork in its place, but the fork imported `@deepseek-ai/dsh-api-terminal-controller`, a name the
  Host only resolves for packages inside the profile's dependency closure. On a real installation the
  fork failed to load, and because the stock row was disabled nothing provided the `terminalController`
  service at all — so every terminal method was absent, not merely routed to the wrong machine. The
  support rows are gone and the stock row is left enabled: terminals are routed by patching that service
  per method, which is the same mechanism the file tree already uses. This also removes the build step
  that rewrote DSH's minified client artifact with a regex — the most fragile coupling in the repository
  and the one most likely to break on a DSH upgrade.
- **The terminal patch covers every method the Host exposes.** `openForAgent`, `readScreen` and
  `inspectActivity` were left to the stock implementation, so an Agent working in a mirrored
  workspace would open a terminal on the *local* machine, and read its screen from the local
  emulator. `openForAgent` now allocates through the remote agent, `inspectActivity` answers
  `unknown` (which the contract allows), and the two screen readers refuse with
  `terminal/unavailable` rather than returning an empty page an Agent would read as "no output".
  A test compares the installer's method list against the Host's own Remote face, so a DSH release
  that adds a terminal method fails in CI instead of silently serving it locally.
- **Provisioning no longer fails on a host whose `pnpm` is a corepack shim.** A Node.js distribution
  puts `bin/pnpm` in place as a symlink into corepack, and `npm install --global --prefix <prefix>
  pnpm@X` refuses to replace it (`EEXIST`), which surfaced as `install/pnpm-missing` and told the
  operator to delete the link. Deleting it takes corepack away from every other project in the
  account, so the installer now prepares the pinned version through `corepack prepare --activate`
  and leaves the link untouched. A pnpm already installed in the prefix is still preferred — npm
  installs it as a symlink too, so the check is where the link resolves, not whether one exists.
  A host with neither still installs one; the failure message now names both recoveries instead of
  only the destructive one.

## 1.0.1

Re-publish of 1.0.0 with a tarball that actually exists.

`dsh-waypoint@1.0.0` reached the registry with its metadata intact but its tarball answering 404:
`npm publish` exited 0, the version appeared in the packument, and `npm install` could not fetch it.
A published version cannot be republished, so this is the same tree released under a new patch
version. The plugin, the remote agent and the terminal controller are otherwise unchanged.

Publishing runs on a maintainer's machine with `pnpm release:publish`, which builds, packs, publishes
dependency-first, and **downloads every published tarball before reporting success** — the check that
would have caught 1.0.0. The `Release` workflow builds and attaches the GitHub release assets and does
not touch npm.

- Offer a deliberate **install remote Node.js** action instead of dead-ending on a missing runtime.
  Provisioning still never installs one (`exit 21`/`exit 22`), but the expanded host card now probes
  the remote first and then, on confirmation, installs nvm `v0.40.1` and the latest Node.js LTS
  (`nvm install --lts`). nvm's installer runs with `PROFILE=/dev/null`, so no shell startup file is
  modified; the card prints the snippet to add yourself. The finished panel offers **Reinstall**
  because the running DSH keeps its old runtime until provisioning reruns. The action never rewrites
  your `nvm alias default`, so the Node.js your own shells use is untouched; DSH resolves `lts/*`
  directly. Verified end to end on a real host: from no nvm and no Node.js, and on a host where a
  newer LTS already satisfied the minimum (nothing changed).
- Stop retrying failures a retry cannot fix. A host with no Node.js, an outdated one, no npm, or a
  profile that refuses migration is recorded as blocked: reconnecting no longer re-uploads the agent
  and reruns the bootstrap every 30 seconds, the card keeps the real cause instead of a later
  timeout, and the "retrying, attempt N" line stops growing. Transient failures still retry, now
  bounded by the new `provisionRetryLimit` (default 3). **Reinstall** clears the block.
- Prefer the nvm Node.js over an older system one during provisioning, so reinstalling after an
  install actually switches the runtime instead of silently reusing the old `node`.

## 1.0.0

`dsh-waypoint` 1.0.0 establishes the project's own package, state and transport identities under
the MIT License. A fresh install starts from an empty host registry and uses the protocol and
capability contract documented in `docs/internals/protocol.md`.

Previously, in the 0.8.x line:

- One source of truth for the minimum Node.js version and the shell check that enforces it
  (`node-runtime.ts`), so the bootstrap, `doctor`, and the localized message cannot disagree.
- Fix the documentation, which claimed in one place that the installer downloads a Node.js tarball
  "when needed" and in another that it never installs one. `docs/usage/operations.md` now describes the
  actual behaviour, including the new install action.
- Report a failed `npm install pnpm` as its own cause (new bootstrap `exit 25`,
  `install/pnpm-missing`, localized as `error.agentInstallNoPnpm`) instead of the
  generic "installing @deepseek-ai/dsh failed, or the installed dsh cannot start".
  dsh is installed *after* pnpm, so a pnpm failure means dsh was never attempted;
  the old message sent operators to the wrong prefix, the wrong Node.js version and
  the wrong log line. The common trigger is a host that ships corepack: `bin/pnpm`
  and `bin/pnpx` are symlinks into corepack, and npm refuses to replace them
  (`EEXIST`) without `--force`. The bootstrap now names that fix on stderr.
- Add `--dry-run` and `--keep-tracked` to `pnpm clean`, and warn when a removal would delete a file
  git still tracks. `lib/` is gitignored, but a file git already tracks stays tracked after the
  ignore rule appears, so a plain clean could leave an unrelated deletion staged for the next commit.
- Type-check and test `scripts/` alongside the packages. `scripts/tsconfig.json` runs `allowJs` +
  `checkJs` over the directory, `scripts/*.test.mjs` cover the package-manager resolver and the
  development-version shape, and CI now runs the root `pnpm typecheck`/`pnpm test` — the previous
  `pnpm -r` form skips the root package, so none of this ran there.
- Stamp local plugin builds with a unique `<version>-dev-<timestamp>` prerelease.
  A package manager keys an install on the dependency version and the recorded
  tarball integrity, so rebuilding at a constant version and path left the
  profile's already-unpacked files in place: the plugin reported as installed
  while still running the previous code. `scripts/release-plugin.mjs --release`
  keeps the manifest version for publishing, and development builds now delete
  each other instead of accumulating.
- Install the remote `dsh` and `pnpm` into the npm global prefix instead of a
  private `$remoteInstallDir/node_modules`, so the `dsh` the plugin starts and
  the `dsh` an operator types are one file at one version. The prefix is
  `remoteGlobalPrefix` when set and `npm prefix -g` otherwise; there is no
  fallback location, because a silently relocated command is the divergence
  this removes. Both installs now run on every provisioning run and the result
  is verified by executing `dsh -V` rather than by inspecting paths. A prefix
  that is not on the login shell's `PATH` gets one printed `export PATH=…` line
  — no shell startup file is edited. An existing global `dsh` at the prefix is
  replaced with the requested version.
- Report the remote DSH version from the installer (`DSH_WAYPOINT_DSH_VERSION`),
  so "Update remote DSH" compares real versions instead of `unknown`.
- Offer the remote host's models in the model menu for mirrored Sessions, by
  merging them into the shared per-Session model directory. Every selector
  reads that directory, so the rows appear for the native composer seat and for
  a skin that draws its own menu; a model the remote alone serves
  (`deepseek-v4-pro`, for example) can be chosen directly instead of falling
  back to the remote default. A mirrored Session lists only what the remote can
  run — a local provider there is a choice that cannot be honoured, because the
  prompt is executed on the remote Host — and it starts on the remote catalog's
  own default instead of this machine's. The contributed section is labelled
  `Remote · DeepSeek`, because a remote provider is usually named after the same
  vendor as a local one. When the remote catalog is unreachable or advertises
  nothing, the list stays empty rather than borrowing this machine's providers:
  a local model cannot run there, so offering one would hide the failure behind
  a choice that silently degrades, and a local pick is refused instead.
  Picking a remote one installs the selection on the mirror over
  the existing bridge, and a Session that is not a mirror keeps exactly the
  Host's own list.

- Serve the remote host's model catalog over `llm.catalog` and show it in
  Settings. A mirrored Session now checks a model selection against that
  catalog before sending, so a selection the remote cannot route to no longer
  costs a rejected round trip.
- Deliver a prompt whose model selection the remote host cannot serve, instead
  of failing silently. The remote agent now reports the rejection as
  `session/model-unavailable` rather than a generic `internal` error, and the
  local plugin resends the prompt once without the unusable selection and
  remembers it so later messages skip the failing round trip.
- Add `session/model-unavailable` to the protocol error taxonomy (HTTP 400,
  not retryable).

## 0.8.21

- Provision new remote hosts with the local DSH runtime version by default.
  `remoteDshVersion` still supports pinning a specific remote version, and the
  Settings "Update remote DSH" action still upgrades existing hosts; no remote
  is upgraded automatically
  (#29).
- Test and document DSH 0.2.2-rc.3 for the desktop client and remote runtime,
  including the Playwright suite.

## 0.8.20

- Support DSH 0.2.2-rc.2 only: require `>=0.2.2-rc.2 <0.3.0-0` through
  `engines.dsh`, align peer ranges, runtime defaults, CI, and docs, and drop
  older DSH support.
- Rebuild the terminal-controller fork client from the rc.2 artifact, route the
  rc.2 `watch`/roster face for mirrored Sessions, and keep mirror retain streams
  open so rc.2 no longer reports "This terminal no longer exists".
- Use the remote account's login shell for mirrored terminals (passwd shell,
  fallback `$SHELL`, then `/bin/bash`); the bundled remote agent is `0.2.12`.
- Add mirrored-terminal and install/upgrade Playwright coverage plus
  login-shell and client-bundle unit tests
  (#28).

## 0.8.19

- Keep first-time remote provisioning running on hosts without Node or nvm.
  The nvm probe no longer aborts the bootstrap before the configured Node
  auto-install step; verified on an isolated host with no Node
  (#20,
  #24).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Browse mirrored workspaces from Windows clients. Remote POSIX roots stay
  POSIX while the local anchor keeps Windows paths, so `/home/ubuntu` is no
  longer sent to the remote agent as `C:\home\ubuntu`
  (#21,
  #25).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Show mirrored approvals instead of answering them unavailable before the user
  can see them. Approval requests wait until the mirror runtime exists and a
  client is showing the Session, then use the native approval UI. Replayed
  requests are deduplicated, and a two-client E2E test covers one client
  answering while the other dismisses
  (#22,
  #27).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Restore gateway terminal endpoints for third-party clients when the
  terminal-controller fork replaces the stock row. The fork now exports its own
  Typert host face and routes gateway terminals for mirrored Sessions through
  the remote PTY; the bundled terminal-controller is `0.1.3`
  (#23,
  #26).
  Thanks [@simonsysun](https://github.com/simonsysun)!

## 0.8.18

- Replace the private DSH current-session field with the public
  `uiSession` current binding, so the claim focus guard does not depend on
  private workspace UI state
  (#19).
- Archive remote Sessions left behind when a native draft promotion or blank
  materialization fails before its local mirror exists. The remote agent now
  exposes an archive route, filters archived Sessions from workspace/session
  lists, and ships as `0.2.11`
  (#19).
- Add protocol, agent HTTP, mirror lifecycle, and client bundle coverage for the
  archive and focus-guard paths
  (#19).

## 0.8.17

- Support DSH 0.2.2-rc.1: align the Cordis dependency line, adapt the branded
  reasoning-effort type, and test both DSH 0.2.1-rc.5 and 0.2.2-rc.1 in CI
  (#18).
- Provision remote DSH 0.2.2-rc.1 by default. The updated agent was verified on
  two real remote hosts, including workspace discovery, session creation, and a
  first prompt through an isolated local profile
  (#18).
- Update the Playwright harness and testkit fixtures for the current DSH package
  line (#18).

## 0.8.16

- Restore native mode and model selection for new remote sessions. Mirrored
  workspaces now open a process-local Lazy draft in DSH's native blank surface;
  the first prompt creates the remote Session and forwards the selected preset,
  model, and prompt content. Failed promotion retries reuse the same remote
  Session and never silently fall back to local execution
  (#17).
- Keep workspace `+`, global New Session, local-workspace fallback, workspace
  add/delete, host-disconnected failure, and two-window claim behavior covered by
  Playwright E2E tests. Add testkit failure controls and fake directory listings
  (#17).

## 0.8.15

- Route remote files, directories, and terminals through the remote agent's authenticated APIs
  over the existing single SSH tunnel. Remove per-operation SSH file/terminal/directory fallbacks
  and ControlMaster plumbing; older agents must be reinstalled to expose the new capabilities
  (#15).
- Localize host detail/status and error messages with stable codes and parameters, and avoid
  reporting a remote workspace creation as failed while its local mirror is still settling
  (#15).
- Verify the installed remote agent version during provisioning, avoid false version-mismatch
  failures while the agent process is restarting, and validate deterministic prerelease
  packaging before release (#15).

## 0.8.14

- Restore native model selection and remote-mirror lifecycle ownership for persisted mirrors:
  implement the façade model operations, assign Agent scopes, await teardown, and block native
  resume until persisted mirror mappings load. CI now verifies both DSH rc.2 and rc.3
  (#13).
- Keep locally removed mirrored remote workspaces removed across discovery, restart, and reconnect.
  Local Sessions are archived instead of appearing under Ungrouped, remote execution and approvals
  continue, and an explicit re-add restores local history, including when the remote workspace id
  changes (#14).
- Correct the native workspace-delete description for mirrored workspaces so it says Sessions are
  archived locally rather than moved to Ungrouped
  (#14).
  Thanks [@samwei12](https://github.com/samwei12)!

## 0.8.13

- Detect an outdated remote DSH runtime and offer a manual, non-blocking update from Settings.
  The installer replaces the remote runtime, restarts the service, and reconnects
  (#12).
- Show the retry attempt, countdown, and failing stage during reconnects, and keep transient host
  API failures from overwriting the install/connect status
  (#12).

## 0.8.12

- Tolerate approval-stream heartbeat events and recover a mirrored turn abandoned by a remote host
  restart, so approvals keep reaching the local UI after reconnects
  (#1,
  #2,
  #3).
  Thanks [@XuHuaiyu](https://github.com/XuHuaiyu)!
- Coalesce concurrent mirror creation per remote Session, preventing duplicate local rows for one
  remote Session
  (#4,
  #5).
  Thanks [@XuHuaiyu](https://github.com/XuHuaiyu)!
- Mirror remote subagent Sessions as local subagent children of their mirrored parent instead of
  hiding them. A mirrored parent transcript carries the remote `subagent/catalog`, so opening one of
  its subagent conversations previously failed with `subagent/not-found`. Children keep the remote
  Session id, never attach to a Workspaces row, and are pruned only when the remote stops reporting
  them. A child whose mirror window lost its `subagent/descriptor` is skipped with a warning
  (#8,
  #9).
  Thanks [@NoidLiu](https://github.com/NoidLiu)!

## 0.8.11

- Stop mirroring internal remote context messages (`compact-checkpoint`, `agent-instructions`,
  `runtime-context`, `skill-catalog`) as if they were user prompts. A large checkpoint previously
  stalled the local mirror and left the live transcript behind.
- Drop late Assistant stream chunks once the matching durable `assistant/message` has been appended.
  The poll and stream channels can arrive out of order; injecting a late transient chunk after the
  durable message made the client conversation assembler fail with `non-appended Match` and stop its
  live event feed until the user switched Sessions.
- Renumber forwarded Assistant chunks and their terminal index so the client's `nextIndex` matches
  the end frame after transient `tool-call-delta` chunks are omitted.
- Remove the turn-end synthetic Assistant settlement; durable step/turn boundaries are authoritative.

## 0.8.10

- Support mirroring remote Sessions longer than the remote snapshot window by seeding from the first
  complete turn in the available tail. Local history starts from that turn; older remote history stays
  in the remote Session.
- Treat remote surface replacement events as local appends, both during seed and live mirroring. A
  replacement range refers to the remote log and can target a node omitted from the local mirror,
  which previously poisoned the local surface projection and made history fail to load.
- When a poll finds the remote log has advanced past the mirror window, skip to the available tail and
  continue mirroring instead of stopping the mirror.

## 0.8.9

- Forward image attachments from a mirrored prompt to the remote Session, including ordered text
  and image content. The remote agent admits the images through the remote DSH attachment store.
- Allow the remote file adapter to open any absolute remote path, not only paths under the mirrored
  workspace; remote transcript links and editor paths can now read arbitrary host files.
- Increase the remote prompt request body bound for normalized image payloads.
- Publish the mirror Agent as running as soon as a remote `turn/start` arrives, so a session opened
  while its remote turn is active exposes steering instead of a disabled submit control.
- Start the remote workspace folder picker at the account's home directory (`~`) instead of the
  remote DSH home (`.dsh`).
- Keep a typed trailing slash in the workspace folder picker while navigating into a subdirectory.
- Publish a local `agent/error` when a mirrored prompt cannot reach the remote host instead of only
  logging the failure.
- Never fall back to creating a local Session when the native New Session action targets a
  mirrored remote workspace and the host is unavailable; show an error instead.
- Read normalized image metadata from the attachment reference returned by `readImage` (`ref.mediaType`),
  fixing remote image prompts being rejected as an invalid content part.
- Map Assistant stream `startedAfterSeq` from remote to local sequence numbers instead of dropping it;
  the client needs the local boundary to settle the final Assistant message.
- Remap `developer/message.headerSeq` from remote to local sequence numbers; a stale header reference
  previously stopped the mirror mid-turn and left the UI waiting forever.
- Keep queued/steer messages in the mirror Agent's local pending inbox while a remote turn is
  running. Pressing Enter no longer forwards them immediately; edit/delete and the steer arrow are
  resolved by the local inbox, and queued next-turn messages are forwarded when the remote turn
  completes. Aborting a turn clears the pending inbox.
- Preserve each remote Session's original `createdAt` when recreating its local mirror Session after a
  restart, so the sidebar no longer shows every restored remote session as "now" and time ordering
  remains stable.

## 0.8.8

- Forward a mirrored Session's `sandbox/mode` change to its remote Session instead of only updating
  the local projection, so switching a remote Session to `danger-full-access` takes effect on the
  remote Bash/filesystem sandbox.
- On reattach, compare the local and remote sandbox modes and repair a previously unsynchronized
  mode once.
- Add the remote agent `POST /sessions/:id/sandbox` endpoint with strict mode validation.

## 0.8.7

- Hide remote subagent Sessions from the Workspaces sidebar and remote session picker. The remote
  agent now projects `origin: "subagent"` / `parentSession`, and the local mirror archives any
  subagent sessions created by earlier releases. Remote subagent data and logs are left intact.

## 0.8.6

- Automatically migrate a legacy `dsh-waypoint-agent` entry out of the remote DSH profile during
  Reinstall. The installer backs up `package.json` and the stale lockfile, removes the old dependency
  and bundle entry, then installs the scoped npm agent. Existing remote plugins such as `dsh-mnemon`
  are preserved; no manual SSH profile editing is required.

## 0.8.5

- Add a **Restart remote DSH** host action and `remote_host_restart` agent tool. It restarts the
  installer-owned systemd unit, waits for the agent state file, and reconnects without reinstalling
  DSH or overwriting the remote profile. Nohup deployments still use Reinstall or a manual restart.
- Publish the remote agent as `dsh-waypoint-agent` and install it from npm before falling
  back to the bundled tarball.
- Keep the bundled agent artifact under the installer's persistent artifacts directory instead of a
  temporary `/tmp` path, so later plugin installations cannot break on a missing file dependency.
- Retain remote-only plugins such as `dsh-mnemon` when updating the remote agent.
- Hide remote subagent Sessions from mirrored workspaces and the remote session picker; existing
  subagent mirrors are archived during the next sync.

## 0.8.4

- Keep mirrored Session identity stable across plugin reloads and ended turns; reattach the runtime
  instead of recreating the local Session, stopping sidebar flicker.
- Stream remote Session events over SSE and forward dense Assistant start/chunk/end frames into the
  local Agent stream for token-level reasoning and text output.
- Suppress incomplete transient tool-call cards; durable tool results own the final card state.
- Publish `agent/status` transitions so the Stop control reflects the mirrored Agent's running state.
- Read the per-session model selection from the local projection/default and forward provider, model,
  and reasoning effort to the remote Session.
- Remap `sourceEventSeqs` and surface ranges from remote to local Session sequence numbers.
- Normalize remote absolute file paths and abort cancelled remote file reads.
- Propagate the remote proxy into the systemd/nohup runtime environment for model requests.

## 0.8.3

- Detect the remote installer proxy through the account's actual login shell, including zsh, fish,
  and other shell-specific login/interactive startup files, instead of hard-coding bash.
- Propagate the detected proxy into the remote systemd unit (and nohup process) so model calls use it
  after installation, not only package downloads.

## 0.8.2

- Use a remote-visible HTTP(S) proxy for installer downloads. The bootstrap reads
  `HTTPS_PROXY`/`HTTP_PROXY` from the remote login and interactive shells, and supports explicit
  `remoteInstallProxy`/`remoteInstallNoProxy` configuration.
- Include the last bootstrap stderr lines in provisioning failures.
- Show staged remote-install progress across upload, proxy, Node.js, pnpm, DSH, agent, service,
  state-file, tunnel, and health phases.

## 0.8.1

- Show staged remote-install progress in the host card: upload, Node.js, pnpm, DSH, agent,
  service start, state-file wait, tunnel, and health checks.
- Stream installer output into the local progress callback without exposing raw logs.

## 0.8.0

- Publish one installable `dsh-waypoint` package.
- Bundle `dsh-waypoint-terminal-controller` inside the plugin and merge its bundle patch.
- Add the DSH plugin-page installation path.
- Add online metadata, CI, release workflow, and release documentation.
- Harden systemd unit permissions, credential-proxy authentication, terminal fallback, approval
  gating, and remote file/terminal resource limits.

## 0.7.16

- Truncate oversized remote text lines and bound remote file page sizes.

## 0.7.15

- Use mode `0600` for the remote systemd unit that may contain a model key.
- Add per-host credential-proxy tokens and model-key fingerprint reconciliation.
- Refuse to fall back to a local terminal when a mirrored remote terminal fails.
- Bound terminal output queues and clean up aborted terminal waiters.
- Serialize mirror state writes.
- Bound installer output and handle stdin errors.
- Require approval for agent host-write tools.

## 0.7.14

- Add automatic remote Node.js discovery/install with checksum verification.

## 0.7.13

- Add live remote folder filtering and native local directory selection.

## 0.7.12

- Follow the DSH locale service with English/Chinese client copy.

## 0.7.11

- Add unified workspace creation and remote directory browsing.

- Default `dsh-waypoint-install --dsh-version` to `0.2.2-rc.3`, matching the
  tested desktop and remote runtime.
- Move the committed dependency baseline to DSH `0.2.2-rc.3`: every
  `overrides` and `minimumReleaseAgeExclude` entry in `pnpm-workspace.yaml`, plus
  the regenerated `pnpm-lock.yaml`, so a fresh clone installs the same release
  CI tests instead of the previous one. The `engines.dsh` range already covered
  rc.3 and is unchanged.
- Run CI against `0.2.2-rc.3` instead of the stale `0.2.2-rc.2` baseline: one
  `verify` job installs the committed lockfile, re-pins every installed DSH
  package and peer to the workflow's `DSH_TARGET` with
  `scripts/select_dsh_version.mjs`, asserts the resolved version, and then
  builds, typechecks, tests, and packages. Bumping a DSH release means changing
  that one value. The run uploads both installable tarballs, the plugin bundle
  and the standalone remote agent, as a `dsh-waypoint-<DSH_TARGET>` artifact.

- Align the remote agent on connect instead of only flagging it. A connected
  host whose agent version differs from the bundled one is now re-provisioned
  automatically; previously only an *older* agent was marked in the UI, so a
  bundle that changed behaviour without a version bump was never corrected.

- Remove the browser-side `workspaceFiles` proxy. It rested on a false premise: that the Host binds
  generated Remote methods once at mount time. The Typert Gateway resolves them per call with
  `Reflect.get(receiver, method)`, so the host-side adapter alone reaches every caller. Dropping the
  proxy also fixes a real defect — it forwarded the wire JSON, handing `readBytes` callers a base64
  string where `WorkspaceFileBytes.data` is a `Uint8Array`.
- Stop `install-local.sh` from attempting the reserved `desktop` profile through a launcher that cannot
  manage it, and drop a pinned `dsh-client-ui-sidebar@0.2.2-rc.2` install from `test-sandbox.sh`: the
  `dsh-web-app` bundle already depends on that package at the profile's own version.

- Stamp the packed remote agent with a unique prerelease version by default, in
  the manifest and in the bundle's `AGENT_VERSION` together, so the runtime
  reports the version it actually ships. `--release` keeps the manifest version.
- Stop calling `dsh plugin remove` during provisioning. On a profile with many
  plugins it rewrote the manifest and then hung inside pnpm for minutes with no
  output, leaving `package.json` half-written. Re-adding a different spec
  replaces the dependency without it.
- Install only the uploaded agent tarball on the remote, never a registry
  package. `dsh plugin add <version>` resolves against the version recorded in
  the remote profile, so when the published `0.2.12` differed from the local
  build while keeping the same version number, the profile already satisfied the
  request: nothing was replaced, and a stale `cordis.patch.yml` kept disabling
  `dsh-api-remotes`, so the remote Web UI booted with `Failed to load plugins`
  while every install log reported success. The timestamped upload path makes
  each run's spec distinct, so the dependency really is replaced.
- Resolve Node.js through the account's own shell before choosing that prefix.
  A non-interactive SSH command does not read the startup files that nvm, fnm
  and Volta use, so a host with both a system Node.js and a version-managed one
  had the installer pick the system Node and compute a system-wide prefix —
  installing `dsh` where the operator's shell would never find it. The login
  shell is now asked first (login + interactive, falling back to login only), so
  `npm prefix -g` answers what the operator actually sees.
- Stop installing Node.js on the remote. It is now detected through the
  account's own shell (nvm/fnm/Volta included) and only verified; a missing or
  too-old runtime fails provisioning with an explicit message. Downloading a
  runtime silently picked a version the operator never chose, and left a second
  Node.js on hosts that already had one. `remoteNodeVersion`,
  `autoInstallNode`, and `remoteInstallDir` are removed with it.
- `dsh-waypoint-install doctor` reports the npm global prefix it would use, which
  of npm's two write targets are usable (`lib/node_modules` and `bin`), the
  `dsh` version that prefix yields, whether the login shell can find that
  command, and how many `dsh web` processes are running (two for one `DSH_HOME`
  overwrite each other's state file).
- Rebuild the Settings panel as a host list instead of nested cards. Each
  machine is one summary row with its details behind it, the rare and
  destructive actions move into an overflow menu, and every colour now comes
  from the Harness design tokens so the panel follows the active theme.
- Merge the aliases of one `Host` line into a single entry. A config such as
  `Host devcloud_64g_alice cloud64` used to appear twice, because grouping
  compared alias text; it now groups on the resolved target, shows the longest
  alias as the name, and tags the rest. A machine already registered under a
  sibling alias is no longer offered again.
- Choose the model-key source per host in Settings: `proxy` keeps the local
  `DEEPSEEK_API_KEY` on this machine and routes model requests back over the
  tunnel, `direct` lets the remote call the provider with its own key. The
  profile-wide `credentialProxy` setting now only seeds hosts that never chose,
  so existing hosts keep their behaviour.

- Add an "Open remote Web UI" action to each connected host in Settings, so the
  remote DSH Web UI (for installing remote plugins and similar) opens in a
  browser tab already signed in through the SSH tunnel.
