# Known quirks

This page lists the things that look like dead code but cannot be deleted, each with the check that
still covers it: before deleting one, find its entry here and name that check.

## Things that look dead but are not

None of these is found by a reference search, and each has a reason recorded
with it. Before removing one, name the check that still covers what it does;
where a deletion check exists, it is stated.

- `packages/local-plugin/src/client/env.d.ts` has no importer, but its ambient
  `declare module '*.css'` is what lets `RemoteDevelopmentPanel.tsx` import `panel.css`. Deleting it
  fails the client typecheck with "Cannot find module './panel.css'".
- `packages/local-plugin/src/remote/patch-contract.ts` names each patched service's methods as string
  literals, so no reference search connects them to the assignments in `remote/*.ts` or to the Host's
  own declarations. That duplication is the point: the check compares what the plugin *intends* to
  replace against what the live service actually exposes, and a method quietly dropped from the
  installer must still fail it. Each adapter checks its list before replacing anything — the runtime
  and file groups share `installChecked`, and the namespace, catalog, archive and rename installers
  call `checkPatchContract()` themselves — so the list a release renames costs a
  `dsh-waypoint: … is bypassed (…)` log line rather than a silent no-op.
- There is deliberately **no** browser-side `workspaceFiles` proxy. The Host's Typert Gateway resolves
  a Remote method per call (`Reflect.get(receiver, method)` in `prepareInvocation`), so the host-side
  adapter in `remote/files.ts` already reaches the native tree, the document preview and search. A
  client proxy cannot observe that resolution; when this repository had one it also handed
  `readBytes` callers a base64 string instead of the `Uint8Array` the contract promises.
  `remote/files.ts`'s header states the mechanism.
- The `.dshwp-dot-connected` / `-connecting` / `-installing` / `-discovering` / `-error` / `-idle` rules
  in `panel.css` are composed at runtime by `` `dshwp-dot-${host.phase}` ``, so no stylesheet text
  search finds them. The phase union in `src/hosts/types.ts` is the list to keep in step: it also holds
  `disconnected`, which has no rule at all and therefore falls back to an unstyled dot.
- The `phase.*` and `detail.*` keys in `client/locale.ts` are reached through two literal maps —
  `PHASE_KEYS: Record<HostView['phase'], CopyKey>` and `DETAIL_KEYS: Record<HostDetail, CopyKey>` in
  `client/panel-host-card.tsx` — so a renamed phase or detail fails `tsc`, not just a test.
  `test/client/i18n.test.ts` still loops `HOST_PHASES` and `HOST_DETAILS` over the key tables, which is
  what catches a *new* value that nobody added copy for.
- The `@deepseek-ai/dsh-*` entries in `packages/local-plugin/package.json` are deliberately listed in
  both `devDependencies` and optional `peerDependencies`. pnpm installs a peer locally, so the runtime
  import resolves either way; the peer entry is what the packed plugin declares, and
  `scripts/release/release-plugin.mjs` drops `devDependencies` from the published manifest while
  `scripts/build/build-client.mjs` keeps these `external`. Six entries are peer-only rather than also
  dev: `react`, `react-dom`, and four client packages the workspace root supplies
  (`dsh-client-ui-renderer`, `dsh-client-ui-settings`, `dsh-client-ui-slots`, `dsh-tools`) —
  plus `@deepseek-ai/dsh-client-connection`, which appears in no `devDependencies` at all and resolves
  from its peer. A missing peer is a packaging bug; a missing dev entry may break nothing — so a green
  typecheck is not evidence that a dev entry is needed.
- `@deepseek-ai/dsh-api-terminal-controller` and `@deepseek-ai/dsh-user-questions` are the two
  `@deepseek-ai/dsh-*` entries **not** listed in `peerDependenciesMeta.optional`.
  `remote/terminal-controller.ts` imports the controller's types and patches the service it provides,
  so a profile without it must fail loudly instead of leaving the Host with no terminal service.
  `mirror/service.ts` imports the user-questions types (type-only), so its absence breaks the build
  rather than the runtime — it is required all the same.
