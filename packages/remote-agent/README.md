# dsh-waypoint-agent

`dsh-waypoint-agent` is the remote half of
[`dsh-waypoint`](https://www.npmjs.com/package/dsh-waypoint), an SSH remote-development plugin for
DeepSeek Harness (DSH). The local plugin installs it automatically when you connect a host; you do
not need to install it separately.

A remote DSH plugin that exposes the remote host's workspaces and sessions to the local plugin.

## What it does

- Registers `/dsh-waypoint-agent/api/v1` on the remote DSH web server.
- Generates and stores a bearer token in `$DSH_HOME/waypoint-agent/agent.json` (mode `0600`).
- Projects host identity, workspaces, sessions, and session snapshots.
- Streams committed session events over SSE, including surface placement metadata for native replay.
- Serves the write surface a mirrored Session needs and nothing else: workspace and session creation,
  prompts, cancel, archive/unarchive, rename, working directory, goals, Team mode, job streams, model
  and sandbox selection, approval answers, attachment admission and reads, the command/skill catalogs
  with `/commands/execute`, `@` file references, a Git bridge, and changed-files summaries.
- Writes its live port into the state file so the local plugin can discover it over SSH.
- Serves read-only filesystem APIs and a PTY terminal surface used by the native local UI.

The terminal surface executes a shell on the remote host, and `/commands/execute` runs a command line
through the remote command registry. The bearer token and `0600` state file are the trust boundary; keep
the listener on loopback.
Approval questions are forwarded through the agent approval stream so the native local UI can answer
them. The remote browser UI keeps working: `cordis.patch.yml` leaves `dsh-api-remotes` enabled and the
approval bridge registers with `prepend`, so it runs before that carrier's listener.

## Install

Normally the local plugin installs this package for you when you add a host. For a manual install:

```sh
node packages/installer/lib/cli.js install --target user@host
# or
dsh plugin --profile web add dsh-waypoint-agent@<version>
dsh web --host 127.0.0.1 --port 0 --no-open
```

`<version>` must match `version` in [`package.json`](package.json), which is also the value the agent
reports as `AGENT_VERSION` and in the `x-dsh-waypoint-agent-version` response header.

## Endpoints

Every route, its body, its capability and its error codes are in
[`docs/internals/protocol.md`](../../docs/internals/protocol.md). The groups:

- host and catalog: `GET /health`, `/host`, `/web-url`, `/llm/catalog`
- workspaces and sessions: `GET /workspaces`, `/sessions`, `/workspaces/:id/sessions`,
  `/sessions/:id`, `/sessions/:id/events`, `/sessions/:id/assistant-events`,
  `/sessions/:id/jobs[/:jobId]`; `POST /workspaces`, `/workspaces/:id/rename`, `/workspaces/:id/delete`,
  `/sessions`, `/sessions/:id/{model,sandbox,prompt,cancel,archive,unarchive,rename,working-directory,goals,team}`
- approvals and questions: `GET /approvals/events`, `/questions/events`;
  `POST /approvals/answer`, `/questions/answer`
- attachments: `POST /attachments/read`
- catalogs and commands: `POST /catalog/commands`, `/catalog/skills`, `/commands/execute`
- file references: `POST /file-references`
- files and Git: `POST /files/stat`, `/files/list`, `/files/read`, `/files/bytes`, `/files/search`,
  `/git`; `GET /files/watch`, `/directories`
- review data: `POST /workspace-changes/summary`, `/workspace-changes/diff`
- terminals: `GET /terminals`, `/terminals/:id/attach`; `POST /terminals`,
  `/terminals/:id/{input,rename,close}`

## Configuration

See [`cordis.patch.yml`](cordis.patch.yml) and
[`examples/remote-agent.patch.yml`](../../examples/remote-agent.patch.yml).
