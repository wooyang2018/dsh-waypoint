# @dsh-waypoint/protocol

The shared wire contract for `dsh-waypoint` (reads and writes):

- protocol revision negotiation;
- JSON envelopes and stable error codes;
- host/workspace/session/event types;
- cursor rules (`applied` / `duplicate` / `gap`);
- an SSE parser;
- a validated `RemoteAgentClient` over `fetch`.

It has no runtime dependencies and imports no DSH packages, so the same code is used by the local
plugin (bundled), the installer, and the contract tests.

```ts
// The agent writes its bearer token into the state file; see docs/internals/protocol.md.
const token = 'replace-with-the-agent-token'
const client = new RemoteAgentClient({
  baseUrl: 'http://127.0.0.1:41234',
  token,
  hostId: 'example-host',
})
const health = await client.health()
const workspaces = await client.listWorkspaces()
const workspace = await client.createWorkspace({ path: '/home/me/project' })
const session = await client.createSession({ workspaceId: workspace.workspaceId })
await client.promptSession(session.sessionId, { text: 'Summarize this project' })
const snapshot = await client.snapshotSession(session.sessionId, { limit: 200 })
const controller = new AbortController()
for await (const frame of client.followSession(session.sessionId, snapshot.cursor, controller.signal)) {
  if (frame.kind === 'end') break
  // ready | event | heartbeat
}
```

See [`docs/internals/protocol.md`](../../docs/internals/protocol.md) for the full wire reference.
