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
repository's root files stay English and the pages under `docs/` stay Chinese. End every reply with
one line naming the branch, whether `git status --porcelain` is empty, and any commit the remote does
not have yet: an unpushed commit is state the user has to act on, and "is it merged and clean?" is a
question they should not have to ask.

## Where to work

**Give a substantial feature its own worktree; do not pile features into the main checkout.** Several
half-finished lines of work compete for the same files, and with inter-package references a
mid-feature build looks broken for reasons that belong to neither.

Judged before starting: own worktree when the change touches several packages, moves a protocol or
service surface, or spans more than a few commits. Keep single-file fixes and doc changes in the main
checkout. Commit outstanding work first — uncommitted files do not follow you into the new tree; the
tooling keeps worktrees under `.agents/worktrees/<name>`.

**Never run `git reset --hard`, and never clear files you did not create.** A checkout here holds
other sessions' uncommitted work, which `git status` cannot tell you is yours, and `reset --hard`
destroys it beyond recovery: no reflog entry, no dangling blob, because those files were never in
the object database. Prefer `git restore -- <path>`; if the tree looks like it needs resetting, use
a worktree instead. A clean tree is not a precondition for `merge --ff-only`.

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
member" error. [docs/contributing/development.md](docs/contributing/development.md) explains the mechanism.

## Tests

**Prefer the highest layer that can actually prove the behaviour, and work down only when it cannot.**
The order is: real-host acceptance scenario driving the real UI → real-host end-to-end script with no
page → unit test against the real service with a stubbed transport → unit test against a double. A
behaviour a person can see belongs in `scripts/acceptance/scenarios/` with a `ui` driver before it
belongs anywhere else; a route or contract belongs in `packages/local-plugin/test/node/`; a double is
for what needs no host, never for what merely would be easier there.

Two rules follow from that, and both have already been learned the hard way:

- **A lower layer may not be used to declare a higher one verified.** "The handler is covered" said for
  twenty passing cases that built their own event with the anchor in `target` — a shape a real click never
  produces — while the feature did not work at all in a real transcript. Say which layer proves the fact,
  and if the fact is user-visible, that layer is a scenario.
- **A judged check is a last resort.** It caps the whole run below green (an open one exits 3, and the
  suite folds 4 into 3), so before writing one, look for the observation the product already publishes.
  If a check still needs a person, it belongs in
  [docs/contributing/open-items.md](docs/contributing/open-items.md#验收覆盖的缺口) with the automation
  paths that were tried and how each failed — not silently left open.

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
See [docs/contributing/testing.md](docs/contributing/testing.md#在真实主机上跑) before an end-to-end run.

**An acceptance run must measure one build on both sides of the tunnel.** Before any local
verification — an acceptance suite, an end-to-end script, a scenario run against a real host —
confirm the plugin under test and the remote agent are the same build. A host provisioned by an
earlier run, or reconciled back to another client's bundle, carries an older agent; the run then
measures a mix, and a protocol drift between the two sides reads as a product defect in whichever
half happens to report it.

This is enforced, not remembered: `certify()` in `scripts/acceptance/env.mjs` compares the version of
`$DSH_HOME/waypoint-agent/agent-package.tgz` on the host against the agent the **plugin archive** this
run installs carries (`package/assets/dsh-waypoint-agent-*.tgz` inside the newest
`packages/local-plugin/*.tgz`), and refuses the run as `environment-invalid` when they differ. The
plugin archive, not `packages/local-plugin/assets/`, is the authority: `pnpm build` refills `assets/`
and only `release-plugin.mjs` packs a plugin around it, so a checkout that rebuilt without repacking
ships the *previous* agent — and comparing against `assets/` would call exactly that build clean.

Comparing versions of the *agent* is not enough otherwise: `agent.json` records what was *installed*,
not what is *running*, and other clients rewrite it on reconnect — so the deployed package is what
decides, and a state file naming something else is reported as a warning beside it.

The one exception is `pluginConfig.autoProvision: true`, where the run reconciles the agent to this
build on connect anyway; there a stale package is a warning rather than a refusal.

When the gate refuses a host, **replace the agent with `provisionRemoteAgent`** (`packages/installer`,
through the plugin's own provisioning path — never by hand, per the rule below). This replacement is
pre-authorized for local acceptance runs on the operator's own test hosts: do not stop to ask. It
restarts the remote `dsh web` once, so scenarios that depend on the host staying up must account for
it, and a dedicated host with `autoProvision` off is still the better shape when the run can afford
one.

What the profile records is `$DSH_HOME/waypoint-dev/<profile>/dsh-waypoint.tgz`, a copy under that DSH
home — never the tarball the build produced inside a checkout. pnpm reads the recorded `file:` spec
whenever it has to materialise the package again (a different or pruned store, a profile copied or
reset), so an installed profile pointing into a worktree fails with
`ERR_PNPM_TARBALL_READ_LOCAL_TARBALL` the moment that worktree is gone — which the user meets as a
plugin market that installs nothing. `--repair` clears a record an earlier install already broke. See
[docs/contributing/development.md](docs/contributing/development.md#装好的-tarball-必须活得比-checkout-久).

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

`packages/local-plugin/test/` is fully covered by `pnpm typecheck`, in two projects, split by
directory, and neither has an `exclude` list. `test/node/` holds the tests whose import closure stays
on this machine's side; `tsconfig.test.json` checks it — and `test/support/` — under the base (Node)
libraries, which is why a double whose shape drifts from its service fails the build. `test/client/`
holds the tests whose closure reaches `src/client`'s DOM layer; `tsconfig.test.dom.json` extends the
*client* config and checks it. `test/types/` holds an ambient declaration a dependency's deep import
needs. The other three packages (`protocol`, `remote-agent`, `installer`) each keep one `test/`
directory, checked by their own `tsconfig.test.json`.

The directory is the declaration, so a new test belongs where its imports put it: if the Node project
reports a DOM name, the file is in the wrong directory, not missing a library. Never give the Node
project `lib: DOM` to quiet a file — that turns the one guard against `document` in host code into a
green check. `test/support/` never contains test cases.

`scripts/check/check-test-projects.mjs` runs from `pretypecheck` and fails when a `*.test.ts` sits
outside `test/node/` and `test/client/`, or when a project no longer names the world it reads: a file
that no project checks is indistinguishable from a green one, which is how three of them went untyped
before. `local-plugin` runs `test/**/*.test.ts`; the three library packages run `test/*.test.ts`.
`test-e2e/` has its own `tsconfig.test-e2e.json` for assertions that need real types.

The suite runs under `node --import tsx --test`. `tsx` is load-bearing:
`packages/local-plugin/test/node/mirror-question-anchor.test.ts` imports
`@deepseek-ai/dsh-user-questions/src/projection.ts`, and Node's own type stripping refuses files under
`node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). `packages/local-plugin/test/types/` is
what keeps that source out of `tsc`'s program; delete it and the `paths` entry together once DSH ships a
built `./projection`.

Keep test workspaces (and their sessions) out of the sidebar with the test-only manifest at
`$DSH_HOME/waypoint/test-visibility.json`. Hide them rather than deleting them, so the data stays
available for review. The manifest format, when to hide at creation versus after the run, and the
focused mirror regression checks are in [docs/contributing/testing.md](docs/contributing/testing.md).

CI runs a `verify` job against the DSH version in `.github/workflows/ci.yml` → `DSH_TARGET`, plus
`verify-macos` and `verify-windows` jobs that run the package suites there against the committed
lockfile. The acceptance harness (`scripts/acceptance/`) needs a reachable SSH host and never runs in
any of them; that split is described in [docs/contributing/testing.md](docs/contributing/testing.md) and
[docs/contributing/acceptance.md](docs/contributing/acceptance.md).

## Adapting to a new DSH release

The repository pins one tested DSH release; nothing upgrades automatically. The full checklist —
verifying the npm release is complete, confirming the terminal Remote face still exposes only the
methods `PATCHED_TERMINAL_METHODS` names (a count is a fact that drifts, so the list is the authority),
moving the version (run `node scripts/check/check-dsh-version.mjs` in place of reading a list of
places), what each compatibility failure means, and the baseline-move traps — lives in
[docs/contributing/adapting-to-dsh-releases.md](docs/contributing/adapting-to-dsh-releases.md).

For a bump use `node scripts/release/adapt-dsh.mjs check <version> [--probe]` and then
`node scripts/release/adapt-dsh.mjs bump <version>`; the tool moves the mechanical pins and reports
what needs judgement, while source compatibility, copy strings, method lists, support ranges, tags,
and real-host acceptance remain an agent's or maintainer's decision.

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

## What a documentation page has to be

Five rules. They apply to a new page under `docs/`, to a section added to an existing one, and to a
rewrite. They were derived from `docs/contributing/`, which is where they are cheapest to check
against a real page.

1. **The opening says who the reader is, what question the page answers, and where to go next.** A
   page that starts in the middle of its subject has no entry point. `development.md` and
   `testing.md` open this way; the pages that did not are the ones nobody can skim.
2. **One `##` answers one question, and its title works as a search key.** A heading that names a
   topic the body already repeats everywhere (`## 故障`, `## 转发`) is unsearchable — every hit is a
   false one. A heading that states the rule is (`## 一个故障场景要声明什么`). An agent navigates by
   heading far more reliably than by reading, so the heading *is* the interface.
3. **Anything that varies is not written into prose.** Counts, lists and current state point at
   their one authority: the directory, the lock file, the table itself. The repository states this
   rule twice and then broke it — `acceptance.md`'s scenario table drifted two rows from the disk,
   and `testing.md` claimed 18 skipped cases above a table of 14. Both read as facts. When a count
   is worth stating, state the command that recounts it.
4. **Every claim carries a landing point**: a symbol name, a file, a test name, or a command. This
   is what `check-docs-links.mjs` enforces for links, `check-doc-symbols.mjs` for `` `#member` ``
   citations, and what `pitfalls.md`'s four-part entry — *what was seen → root cause → where it is
   guarded now → who guards it* — turns from a habit into a format.
5. **Record and reference are separate pages.** The log of one run, the conclusions that run
   overturned, and the commits it produced belong beside the other fixed bugs. How to run it again
   belongs in the page about running it. Mixed together, a reader cannot tell which half is still
   current — and the half that is not is the half that sounds most specific.

Rule 4 is partly machine-enforced by the gates in `development.md`'s "文档门禁" section; that section
says how the gates work, this one says what to write before they are needed.

## Documentation map

`README.md` lists every document, and so does `README.zh.md`; edit both in the same commit. The pages
under `docs/` are written in Chinese and `docs/README.md` is their index. The two READMEs are the
bilingual shopfront: `README.md` is English and canonical for the front page, `README.zh.md` follows
it, while the mechanism pages under `docs/` are Chinese-only — a change to one needs no translation,
a change to a README needs both files. The code, comments, and every root-level document except the
Chinese README stay English.
`scripts/check/check-docs-links.mjs` runs from `pretypecheck` and fails when a relative link or an
`#anchor` does not resolve, or when any of the three index pages (`README.md`, `README.zh.md`,
`docs/README.md`) stops naming a page under `docs/` — so a new page is unfindable only until the next
`pnpm typecheck`.

The documents an agent reaches for while working in this repository:

- `docs/usage/getting-started.md` — install the plugin, add a host, create a workspace, send the first
  prompt. Read it to know what the operator sees before changing a user-facing path.
- `docs/internals/architecture.md` — the map of how a remote directory becomes a local
  workspace at runtime: what each package owns, which Host services this plugin
  replaces, and which page to read next. Start here before changing the mirror.
- `docs/internals/connection.md` — discovery, the bootstrap boundary, the tunnel, keep-up, and restart versus
  reinstall.
- `docs/internals/workspaces.md` — the anchor, the sync pass, the three workspace states, and removal.
- `docs/internals/sessions.md` — how a mirrored Session is born, the façade Agent, seeding, archive, rename and
  fork.
- `docs/internals/session-events.md` — the upward streams, sequence mapping, gaps, and how a compaction card is
  rebuilt. Read it with `packages/local-plugin/src/mirror/service.ts` in hand.
- `docs/internals/session-adapters.md` — the remote namespace classification (what is forwarded, refused or kept
  local), downward prompts, approvals, questions, and the host-answered `/` menu.
- `docs/internals/files-and-terminals.md` — how file listing, search, Git, the `@` menu and the PTY reach the
  remote machine.
- `docs/internals/port-forwarding.md` — how a loopback link opens a remote dev server.
- `docs/internals/model-credentials.md` — which machine holds the model key, and what the remote is told.
- `docs/internals/protocol.md` — the wire contract: endpoints, envelopes, the error table, every
  route, the numeric bounds, and the machine-checked export inventory.
- `docs/usage/configuration.md` — the single authoritative table of plugin and agent keys, with defaults.
- `docs/usage/operations.md` — the operator's page: install, add a host, create a workspace,
  read the host card, and the full troubleshooting table.
- `docs/usage/security.md` — the threat model and the hardening checklist.
- `docs/internals/mirror-host-resolution.md` — how a remote absolute path is attributed to a
  host, and why it never is: read this before touching
  `remoteContextForRemotePath`, `remotePathClaimants`, or anything that turns
  a `cwd` into a host.
- `docs/internals/local-state-ownership.md` — what a mirrored Session keeps locally, what a rebuild
  loses, the six conflict sources, and the questions to answer before adding local state.
- `docs/contributing/testing.md` — every verification layer, from the isolated sandbox to real-host runs. Read
  [Running against a real host](docs/contributing/testing.md#在真实主机上跑) before an end-to-end run:
  the desktop's own provisioning and the tunnel-only credentials both fail in ways that look like bugs
  in this plugin.
- `docs/contributing/acceptance.md` — the real-host acceptance harness: how a host is certified before a scenario
  runs, what the `agent`/`host`/`ui` drivers can prove, why a judged check needs a citation to an
  artifact that exists, and which behaviours the deleted Playwright suite owned that still have **no**
  automated coverage. An acceptance run is
  `node scripts/acceptance/suite.mjs --target <ssh-alias>` (or `pnpm acceptance:suite`); it needs a
  reachable host, never runs in CI, and the scenario files are hash-locked so an expectation change
  shows up as a reviewable diff.
- `docs/contributing/development.md` — workspace layout, build scripts, the documentation gate, and the Windows
  package-manager shims this repository has to work around.
- `docs/contributing/adapting-to-dsh-releases.md` — moving to a new DSH release.
- `docs/contributing/pitfalls.md` — the fixed bugs, the measured-and-overturned conclusions, the rejected
  alternatives, and the knowingly-not-built list. Read it before changing a mechanism: the internals pages
  describe only the current implementation, so "we already tried that" lives here.
- `docs/design/` — two Chinese design records kept because nothing else records their reasoning (the
  command/catalog bridge and `@` file references). Read them for *why*.

## Deleting what looks dead

Before removing a symbol that no reference search finds, check [docs/contributing/dead-code.md](docs/contributing/dead-code.md)
and name the check that still covers it; a deletion with no such check is not a cleanup.

## Scripts

`scripts/` is type-checked and tested like the packages: `scripts/tsconfig.json` runs `allowJs` +
`checkJs` over the directory (except generated `e2e-review/adapters`), and `scripts/**/*.test.mjs` and
`scripts/**/*.test.ts` run under `node --test`. The root `pnpm typecheck` and `pnpm test` include
both; `pnpm -r typecheck` and `pnpm -r test` do **not**, because `pnpm -r` skips the root package. CI
runs the root form for that reason.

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
[docs/contributing/development.md](docs/contributing/development.md) already tabulates the whole directory:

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
