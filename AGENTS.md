# Agent instructions

This repository is intended to be public on GitHub.

## Before changing code

- Preserve the existing commit author identity; do not rewrite history or authors.
- Keep test hostnames, personal paths, tokens, and screenshots out of committed files.
- Local logs, screenshots, and test state may contain real values; only staged content matters.
- Do not bump the version for test-only tooling or documentation. `packages/local-plugin/package.json`
  is the only record of the current version; read it rather than trusting this file.
- In CHANGELOG entries, link the related issue or PR and thank external contributors with `@handle`.
- When releasing a new version, update the pinned install version in `README.md`, `README.zh.md`, and `packages/local-plugin/README.md`.
- Do not commit generated `lib/` output, tarballs, local DSH state, or credentials.

## Commits

Conventional Commits is required, not a preference: `type(scope): summary`. `type` is one of `feat`,
`fix`, `docs`, `test`, `chore`, `refactor`, `perf`, `build`, `ci`, or `merge`; `scope` names the area
(`mirror`, `agent`, `installer`, `client`, `hosts`, `scripts`, `release`, `dsh`).

The body opens with **the problem**, not the change: what was wrong, what it cost, and why the
obvious reading was wrong. A body that restates the diff adds nothing a reader cannot get from
`git show`. Wrap at 100 columns.

Merge commits keep the `merge:` prefix and say which lines of work landed and how the conflicts
resolved — not which files changed.

## Reporting back

Write the reply, a plan submitted for review included, in the language the user wrote in; the
repository's files stay English. End every reply with one line naming the branch, whether
`git status --porcelain` is empty, and any commit the remote does not have yet: an unpushed commit is
state the user has to act on, and "is it merged and clean?" is a question they should not have to ask.

## Where to work

**Give a substantial feature its own worktree; do not pile features into the main checkout.** Several
half-finished lines of work compete for the same files, and with inter-package references a
mid-feature build looks broken for reasons that belong to neither.

Judged before starting: own worktree when the change touches several packages, moves a protocol or
service surface, or spans more than a few commits. Keep single-file fixes and doc changes in the main
checkout. Commit outstanding work first — uncommitted files do not follow you into the new tree; the
tooling keeps worktrees under `.agents/worktrees/<name>`.

## Verification commands

Run these before claiming a change works, in this order:

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm build` comes **before** `pnpm typecheck` on a fresh clone: `pretypecheck` runs
`scripts/check/check-workspace-libs.mjs`, which fails when a package's built `lib/` is missing or older
than its `src`. The fix is `pnpm build`, not editing the check — packages reference each other through
`main`/`types`, so a consumer's typecheck reads the stale bundle and reports a misleading "no exported
member" error. [docs/development.md](docs/development.md) explains the mechanism.

## Tests

Never test against the user's primary DSH profile or a production remote `~/.dsh`. Use the isolated
environment, which builds and installs into a fresh temporary `DSH_HOME` and prints its URL:

```sh
node scripts/test/test-sandbox.mjs
```

For a real remote test, point a second profile at throwaway directories under `/tmp` and use
`remoteStart: nohup`; never create test workspaces in a production remote home.

### End-to-end runs go through the normal path

Install the local development build into the profile the desktop app loads and let the plugin
provision the remote itself:

```sh
node scripts/dev/install-local.mjs              # desktop profile
node scripts/dev/install-local.mjs --profile web
```

Hand-placing an agent package on a host is reverted by re-provisioning, so it measures a build that
is not running. `desktop` is that profile; `web` and `headless` are not.
See [docs/testing.md](docs/testing.md#running-against-a-real-host) before an end-to-end run.

What the profile records is `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz`, a copy under that DSH
home — never the tarball the build produced inside a checkout. pnpm reads the recorded `file:` spec
whenever it has to materialise the package again (a different or pruned store, a profile copied or
reset), so an installed profile pointing into a worktree fails with
`ERR_PNPM_TARBALL_READ_LOCAL_TARBALL` the moment that worktree is gone — which the user meets as a
plugin market that installs nothing. `--repair` clears a record an earlier install already broke. See
[docs/development.md](docs/development.md#the-installed-tarball-must-outlive-the-checkout).

**Do not install by editing `~/.dsh/profiles/<name>/package.json` and running `pnpm install`.** That
is exactly what the script replaces. The reserved `desktop` profile is refused by
`dsh plugin --profile desktop add` at argument-parse time (`rejectElectronProfile` in the launcher),
and the flag that permits it is an in-process parameter of the exported `runCli`, not a CLI option.
The script imports that function and passes the flag, so the install runs the Host's own
`runProfilePnpm` — including the `reconcile` pass that appends the package to `dsh.profile.bundles`.
A hand-edited manifest skips that pass.

**Never install anything into a remote host's profile by hand.** The agent is installed by
`provisionRemoteAgent` (`packages/installer`), which uses **pnpm** through a managed bootstrap. That is
not interchangeable with `npm install`: npm materialises every `peerDependencies` entry as a real
package, and `dsh-system-prompt` then registers `deployment:persona-prefix` a second time alongside
the copy DSH core already loaded.

What makes it expensive to diagnose is that **nothing looks broken**. The profile boots, the agent
answers `health`, and ordinary text prompts behave. What fails is **every Session resume**:

```
resume failed: persona (@deepseek-ai/dsh-persona):
prompt section "deployment:persona-prefix" is already registered
```

A mirrored prompt starts on a cold Session — one the Host has not resumed — so a forwarded attachment
is admitted only after that resume succeeds. The user-visible symptom is therefore "attachments sent
to a mirrored Session are refused", and the code that refuses (`#admitForwardedFile`) is ours, so the
report points at this repository rather than at the host. It also takes out `POST /sessions` and any
text prompt to a cold Session, which is the clue that it is not attachment-specific.

Check a host before blaming an end-to-end failure on this plugin:

```sh
ls ~/.dsh/profiles/web/node_modules/@deepseek-ai/   # a pnpm profile has this absent or empty
ls ~/.dsh/profiles/web/package-lock.json            # an npm profile leaves this behind
```

Either one present means someone installed by hand. Fix it by removing both and running `pnpm
install`, or by deleting the agent state file and letting the Host re-provision. `ensureInstalled`
probes for this on every connect and logs a warning naming the host, so the damage announces itself
the next time the plugin touches the machine.

### Remote provisioning during an end-to-end run

The operator has authorized replacing the remote agent on their own test hosts with the **development
build** for end-to-end and acceptance runs. This is permission to *provision through the plugin*, not to
skip any rule above: the agent is still installed by `provisionRemoteAgent` (pnpm through the managed
bootstrap), never by hand, and only because the run connects with `autoProvision` enabled.

- A scenario that needs a current agent should assert the capabilities it uses (`agent.info`) rather
  than assume them: a disabled control otherwise surfaces as a mysterious failed click. The harness
  default stays `autoProvision: false`, so a run against a host you may not change installs nothing.
- A scenario *may* declare `requires.pluginConfig.autoProvision: true`, but not as a convenience. When
  another DSH client manages the same host it reconciles the agent back to its own bundle on reconnect,
  which restarts the remote `dsh web` and drops the run's tunnel mid-scenario — the two clients
  ping-pong between builds. Provision a dedicated host first instead, or make sure no other client is
  connected for the duration.
- Expect the remote `dsh web` to restart once while an agent is replaced. That restart is not a failure
  of the run; a scenario that depends on the host staying up must say so in its `requires`.
- A throwaway remote profile under `/tmp` (`remoteDshHome` + `remoteStart: nohup`) is still the
  preferred shape when the scenario can tolerate a fresh profile; it keeps the production home out of
  the loop entirely.

### Test files

Test files are kebab-case: `alias-groups.test.ts`, not `alias_groups.test.ts`. Fixtures follow the
same rule (`mirror-fixture.ts`). Follow kebab for anything new; rename an old file while you are
already editing it, rather than in a sweep.

`test/` is fully covered by `pnpm typecheck`, in two projects, split by directory, and neither has an
`exclude` list. `test/node/` holds the tests whose import closure stays on this machine's side;
`tsconfig.test.json` checks it — and `test/support/`, whose six fixtures only the Node side imports —
under the base (Node) libraries, which is why a double whose shape drifts from its service fails the
build. `test/client/` holds the tests whose closure reaches `src/client`'s DOM layer
(`link-forwarding`, `workspace-delete-copy`, `mirror-command-refusals`, `i18n`, `client-routing`,
`model-catalog-merge`, `error-copy`, `settings-link`); `tsconfig.test.dom.json` extends the *client*
config and checks it. `test/types/` holds an ambient declaration a dependency's deep import needs.

The directory is the declaration, so a new test belongs where its imports put it: if the Node project
reports a DOM name, the file is in the wrong directory, not missing a library. Never give the Node
project `lib: DOM` to quiet a file — that turns the one guard against `document` in host code into a
green check. `test/support/` never contains test cases.

`scripts/check/check-test-projects.mjs` runs from `pretypecheck` and fails when a `*.test.ts` sits
outside `test/node/` and `test/client/`, or when a project no longer names the world it reads: a file
that no project checks is indistinguishable from a green one, which is how three of them went untyped
before. The runner's glob is `test/**/*.test.ts`, the same shape as the gate. `test-e2e/` has its own
`tsconfig.test-e2e.json` for assertions that need real types.

The suite runs under `node --import tsx --test`. `tsx` is load-bearing:
`test/node/mirror-question-anchor.test.ts` imports `@deepseek-ai/dsh-user-questions/src/projection.ts`,
and Node's own type stripping refuses files under `node_modules`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). `test/types/` is what keeps that source out of `tsc`'s
program; delete it and the `paths` entry together once DSH ships a built `./projection`.

Keep test workspaces (and their sessions) out of the sidebar with the test-only manifest at
`$DSH_HOME/waypoint/test-visibility.json`. Hide them rather than deleting them, so the data stays
available for review. The manifest format, when to hide at creation versus after the run, and the
focused mirror regression checks are in [docs/testing.md](docs/testing.md).

CI runs one `verify` job against the DSH version in `.github/workflows/ci.yml` → `DSH_TARGET`. The
acceptance harness (`scripts/acceptance/`) needs a reachable SSH host and never runs there; both are
described in [docs/testing.md](docs/testing.md) and [docs/acceptance.md](docs/acceptance.md).

## Adapting to a new DSH release

The repository pins one tested DSH release; nothing upgrades automatically. The full checklist —
verifying the npm release is complete, confirming the terminal Remote face still has the twelve methods
this plugin patches, the five places an exact version is written, what each compatibility failure
means, and the baseline-move traps — lives in
[docs/adapting-to-dsh-releases.md](docs/adapting-to-dsh-releases.md).

Two things are easy to get wrong and worth stating here:

- `scripts/dev/pin-dsh-overrides.mjs` rewrites `overrides` **only**, and rebuilds that list from the
  installed tree, so running it can add or drop entries. Bump versions in place when moving the
  committed baseline.
- `pnpm install --lockfile-only` reports `Already up to date` and leaves old versions in the lockfile.
  Delete `pnpm-lock.yaml` before regenerating, then confirm the new version is actually present.

## Releasing

Publishing runs on a maintainer's machine (`pnpm release:publish`), not in CI. The token comes from
the `NPM_TOKEN` environment variable — never from `~/.npmrc`, which any installed package's
`postinstall` script can read. On Windows the script also reads the value stored at machine then user
scope (`scripts/lib/env-store.mjs`), because a process cannot see a variable added to System
Properties after it started; a report that the token is missing is otherwise wrong about the
operator's setup. `scripts/release/publish-local.mjs` verifies each published tarball is
downloadable before reporting success; a version whose tarball 404s cannot be republished, which is
what forced 1.0.1. The `Release` workflow builds artifacts and attaches them to the GitHub release
only.

New entries go under `## Unreleased`. At release time the whole section is renamed to `## <version>`,
because `scripts/release/release-notes.mjs` matches that heading exactly (`^##\s+\[?<version>\]?\s*$`)
and publishes it as the GitHub release body. A dated heading (`## 1.1.0 — 2026-11-21`) silently fails
that match, and the Release workflow stops after build, typecheck, and test have all gone green. An
`Unreleased` heading left in place at tag time fails the same way — the rename is a step, not a
formality.

## Documentation map

`README.md` lists every document. Only `README.md` has a Chinese pair; edit both in the same commit.
The English page is canonical: when they disagree, English is right and the translation follows.
`scripts/check/check-docs-links.mjs` runs from `pretypecheck` and fails when a relative link or an
`#anchor` does not resolve, or when either README stops naming a page under `docs/` — so a new page is
unfindable only until the next `pnpm typecheck`.

The documents an agent reaches for while working in this repository:

- `docs/adapting-to-dsh-releases.md` — moving to a new DSH release.
- `docs/architecture.md` — the map of how a remote directory becomes a local
  workspace at runtime: what each package owns, which Host services this plugin
  replaces, and which page to read next (connection, workspaces, the session
  mirror, files and terminals, ports, model paths). Start here before changing
  the mirror.
- `docs/protocol.md` — the wire contract: endpoints, envelopes, the error table, every
  route, the numeric bounds, and the machine-checked export inventory.
- `docs/operations.md` — the operator's page: install, add a host, create a workspace,
  read the host card, configure it, and the full troubleshooting table.
- `docs/mirror-host-resolution.md` — how a remote absolute path is attributed to a
  host, and why it never is: read this before touching
  `remoteContextForRemotePath`, `remotePathClaimants`, or anything that turns
  a `cwd` into a host.
- `docs/testing.md` — every verification layer, from the isolated sandbox to real-host runs. Read
  [Running against a real host](docs/testing.md#running-against-a-real-host) before an end-to-end run:
  the desktop's own provisioning and the tunnel-only credentials both fail in ways that look like bugs
  in this plugin.
- `docs/acceptance.md` — the real-host acceptance harness: how a host is certified before a scenario
  runs, what the `agent`/`host`/`ui` drivers can prove, why a judged check needs a citation to an
  artifact that exists, and which behaviours the deleted Playwright suite owned that still have **no**
  automated coverage. An acceptance run is
  `node scripts/acceptance/suite.mjs --target <ssh-alias>` (or `pnpm acceptance:suite`); it needs a
  reachable host, never runs in CI, and the scenario files are hash-locked so an expectation change
  shows up as a reviewable diff.
- `docs/development.md` — workspace layout, build scripts, the Windows
  package-manager shims this repository has to work around.
- `docs/specs/` — two Chinese design records kept because nothing else records their reasoning (the
  command/catalog bridge and `@` file references). Read them for *why*; the English pages above are
  what the code is checked against.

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
  installer must still fail it. `apply()` runs every list through it, so the list a release renames
  costs a `dsh-waypoint: … is bypassed (…)` log line rather than a silent no-op.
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

## Scripts

`scripts/` is type-checked and tested like the packages: `scripts/tsconfig.json` runs `allowJs` +
`checkJs` over the whole directory, and `scripts/**/*.test.mjs` run under `node --test`. The root
`pnpm typecheck` and `pnpm test` include both; `pnpm -r typecheck` and `pnpm -r test` do **not**,
because `pnpm -r` skips the root package. CI runs the root form for that reason.

Two contracts there are load-bearing and easy to break:

- `scripts/release/release-plugin.mjs` writes the tarball path and **nothing else** to stdout; the shell
  scripts, `test-sandbox.mjs` and the screenshot generator consume it as
  `TARBALL="$(node scripts/release/release-plugin.mjs)"`, so progress goes to stderr.
- `scripts/lib/dev-version.mjs` owns the `-dev-<stamp>-<random>` version shape. `release-plugin.mjs`
  prunes older development builds with a regex on that shape; `scripts/lib/dev-version.test.mjs` is
  the alarm for drift.

In `scripts/` it is fine to delete `@deepseek-ai/*` or `react/*` entries from a build script's
`external` list only after checking they are not imports: `build/build-client.mjs` keeps one wildcard
per module family instead of naming packages the bundle never requires.

Three scripts change this machine or gate a release, so they are worth naming even though
[docs/development.md](docs/development.md) already tabulates the whole directory:

- `scripts/dev/install-local.mjs` — build, pack, and install into a profile, including the reserved
  `desktop` one. See [End-to-end runs](#end-to-end-runs-go-through-the-normal-path) for why this is the
  only supported way in.
- `scripts/build/clean.mjs` — removes `packages/*/lib`. Safe for the repository but not always
  harmless: git still tracks a file committed before the ignore rule existed, so removing it appears
  as an unrelated deletion in the next diff. `--keep-tracked` deletes only untracked files and
  `--dry-run` prints the plan; `pnpm clean` passes neither.
- `scripts/release/release-preflight.mjs` — every check that must pass before `pnpm release:publish`.
  It runs as part of the release flow but is cheap by hand, and each check stands for a mistake that
  once cost a tag round trip.

## Committed assets and the scripts that produce them

Two scripts generate binaries that are committed, and nothing imports them, so a reference search
will not find them. Both are run by hand:

- `scripts/release/draw-icon.py` writes `packages/local-plugin/icon-180.png`, the plugin-market tile. The
  market entry links that file by URL and the package ships it, so the script is the only record of
  how it was made — change the script and re-run it rather than editing the PNG, or the two drift and
  nobody can tell which is authoritative. Needs Pillow (`pip install pillow`).
- `scripts/release/screenshots.mjs` writes the images under `packages/local-plugin/screenshots/` that
  `screenshots.json` lists: Settings, the add-workspace dialog, and a mirrored remote Session with its
  terminal in the right sidebar. It runs against a **real** host through
  `scripts/acceptance/drivers/host.mjs`, so it needs `--target <ssh-alias>` (a reachable host whose
  remote agent is already live and whose own model can answer one prompt), the DSH app or CLI, and
  Chrome or Edge. The Session capture creates `/tmp/waypoint-demo` and one remote Session on the
  target and sends a single prompt on the target's own credentials; it installs and reconfigures
  nothing there, and hides the target's real workspaces from the throwaway profile with the
  test-only visibility manifest so the sidebar holds only the demo. `--provision` is the one opt-in
  that changes the remote: it lets the plugin replace an agent older than the terminal contract this
  checkout patches, which restarts the remote `dsh web` once — only for a host you may change. The
  alias itself appears in the published image, so point it at a destination that is safe to publish.
  It cannot be regenerated offline. Re-run it when those surfaces change visibly, not on every
  release.

`screenshots.mjs` refuses to capture unless discovery read only the run's own temporary SSH config.
That guard exists because a host that silently fell back to `~/.ssh/config` would render every alias
the operator owns into a published image of one host, and the screenshot would look entirely correct.
