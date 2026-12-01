# Model credentials: two paths, chosen per host

The default is **Remote direct**: the locally resolved key is written into the remote `dsh web` launch
environment — an `Environment="DEEPSEEK_API_KEY=..."` line in the systemd unit (written `chmod 600`), or
an inline environment variable under nohup (`renderSystemdUnit`, `renderNohup` in
`packages/installer/src/bootstrap.ts`). The remote then calls
`https://api.deepseek.com/anthropic` directly.

The optional path is the **Local proxy**: the remote only receives a per-host placeholder token and
an internal address, the tunnel adds `-R`, and the local `ModelCredentialProxy` validates the token,
injects the real key, and forwards upstream (`ModelCredentialProxy` in `src/credentials/proxy.ts`,
`#modelPathFor` in `src/service.ts`). The proxy is a single loopback server that many hosts can share,
distinguished by per-host tokens, so a direct host never receives a proxy token and a proxy host never
receives the real key.

Both paths are kept consistent on every connect by `#reconcileModelEnvironment` ([connection.md §4](connection.md#4-the-tunnel-two--l-r-forwards-decide-the-traffic-direction)),
and switching a source is a **restart**, not an install: `setModelSource` stores the choice and calls
`#applyModelEnvironment`, which stops the transport and hands the new environment and overlay to
`RemoteProvisioner.restartRemote` — the runtime and the agent package are the ones the host already has,
so `npm install` and `dsh plugin add` would be minutes of work and a chance to wedge on the remote
profile lock. The one exception is a host that was never installed: there the restart reports
`install/runtime-missing` and the switch falls back to a full provision rather than dead-ending
(`setModelSource`, `#applyModelEnvironment` in `src/service.ts`).

## 1. Proxy mode publishes the local provider list

Proxy mode used to leave the remote with one synthetic provider derived from `DEEPSEEK_BASE_URL`, which
meant the only model a mirrored Session could pick was the DeepSeek one — while the requests were already
arriving on this machine. The remote now offers the providers this machine runs.

Three pieces make that work, and none of them translates a request:

1. **The route table.** `ModelCredentialProxy` takes `routes` instead of one upstream. A route with an
   empty id is the catch-all that keeps the DeepSeek behaviour byte-for-byte; a route with an id answers
   `/p/<id>/…`, strips the prefix, and joins the remainder onto **that route's** upstream base path with
   **that route's** key. An unknown `/p/<id>` is a `404` that reaches no upstream — sending one
   provider's traffic to another's endpoint would bill the wrong account and return another vendor's
   answer.
2. **The projection.** `projectProviders` (`src/model/providers.ts`) copies each local `llm-pi-ai`
   profile and rewrites exactly two fields: `baseURL` → `<proxy>/p/<id>`, and `apiKeyEnv` → the
   placeholder the remote already holds. `api`, `models`, `compat`, `headers`, `reasoning`,
   `cacheRetention` and `modelOverrides` are untouched. Because the dialect and the endpoint are the ones
   the provider was configured with, the proxy forwards bytes rather than interpreting them.
3. **The overlay.** The projection is rendered as a `--patch` overlay (`renderModelOverlay`) and written
   to `$DSH_HOME/waypoint-agent/model-routes.json` by the bootstrap; the systemd unit and the nohup
   launcher pass it to `dsh web`. It replaces the `llm-pi-ai` row's `config` whole — a patch layer
   replaces rather than merges — so a proxied host offers exactly the local list, and
   `agent-default-model` is rewritten in the same overlay because the previous default may no longer
   exist.

Two details are deliberate. The overlay is **JSON**, which is a subset of YAML 1.2 and therefore a valid
patch list: hand-building YAML would have to escape provider display names (which routinely carry
spaces, CJK text and `·`), model descriptions and arbitrary `headers`, and the first missed case would
corrupt a provider instead of failing loudly. It travels to the host as **base64** so no byte of
operator-authored text can be read as shell syntax.

The remote reports what actually took effect through `HostInfo.modelRouteIds`, read from its live `llm`
registry rather than from the overlay it was started with. `#compareModelRoutes` compares that report
against the ids the published overlay names, so a refused or ignored `--patch` shows up as a different
set instead of as a prompt failing later. An absent or empty report means "this agent does not report
routes" and never forces a reinstall, which is what keeps an older agent working. The authenticated
remote Web UI keeps its own model selector — a proxied host's `--patch` overlay replaces its provider
list exactly like it replaces the one used by mirrored Sessions.

Two bounds follow from the shape. A provider with no `apiKeyEnv` (OAuth or cloud-metadata auth) has no
local key to forward and is skipped with a diagnostic rather than given an invented one. And because the
patch layer replaces the row, a proxied host no longer offers providers configured on the remote itself;
`mirrorLocalProviders: false` restores the old behaviour, and `mirrorProviderIds` narrows the set.
