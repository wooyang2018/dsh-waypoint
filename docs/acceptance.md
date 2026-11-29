# Acceptance runs against a real host

Everything below the top of this page is already covered by cheaper layers: unit
tests prove the contract and `test-e2e/` proves the in-process wiring. What none of
them proves is the thing a release decision actually rests on: that a **real**
remote machine, reached over the operator's own SSH configuration, with a **real**
agent installed by this plugin, produces the behaviour a user sees.

This page describes the layer that answers that, and — more importantly — how it
keeps an answer from being wrong in the expensive direction.

```sh
node scripts/acceptance/run.mjs --target <ssh-destination>
node scripts/acceptance/run.mjs --target <ssh-destination> --scenario env-certify --json
node scripts/acceptance/run.mjs --target <ssh-destination> --judge test-results/acceptance/<run>/judgement.json
```

## Why an environment has to be certified first

Three states make every result meaningless while looking like a plugin defect,
and each is recorded in [testing.md](testing.md) as prose a person has to
remember:

| State | Symptom |
|---|---|
| Profile installed with `npm install` | every Session **resume** fails: `prompt section "deployment:persona-prefix" is already registered` |
| Two `dsh web` processes sharing one `DSH_HOME` | `agent.json` records a port whose owner has just exited; the host "keeps disconnecting" |
| A `systemd --user` unit on disk but no user bus | **Restart remote DSH** has no path, and provisioning silently fell back to `nohup` |

The first host this layer was developed against was in two of the three states at
once: three `dsh web` processes, and a `agent.json` that had just been overwritten
by a dying process with `port: null`. So certification is not a nicety — it runs
before every scenario, and its failure is reported as `environment-invalid`
rather than as a failed check.

## Exit codes

An automated run has to distinguish "the product is broken" from "the machine
cannot answer the question", because reporting the second as the first is how a
suite loses its credibility.

| code | verdict | meaning |
|---|---|---|
| 0 | `pass` | every exact check held, and every judged check was answered with evidence |
| 1 | `fail` | at least one check proved the product wrong |
| 2 | `environment-invalid` | certification refused the host, SSH never answered, or the scenario's own preconditions are unmet (a `requires.model` scenario without `--allow-model`) |
| 3 | `inconclusive` | a judged check is still open, or an answer was refused |
| 4 | `awaiting-judgement` | a gated step stopped the run so a reader can look before the verdict is folded |

`--force` continues past a failed certification, which is useful for diagnosing
the certification itself and for nothing else.

## What the certification checks

Collected in one `bash -s` probe over the operator's SSH configuration, then
judged by `certify()` in [`scripts/acceptance/env.mjs`](../scripts/acceptance/env.mjs):

| Fact | Why it blocks |
|---|---|
| `node` on a **login shell** PATH, >= 22.19 | version managers only answer there, which is why the installer asks the same shell |
| `dsh` on a login shell PATH, at the target version | the run measures a build, so a different `dsh` measures a different product |
| no `node_modules/@deepseek-ai` in the profile, no `package-lock.json` | the npm-install damage above |
| at most one `dsh web` per `DSH_HOME` | two overwrite one `agent.json` |
| `agent.json` present, its `pid` alive, `port > 0` | a stale state file is the residue of the previous row |

Reported but not blocking: a missing `systemd --user` bus (the deployment is
`nohup`), a missing `python3` when no scenario needs a terminal, low `/tmp` space,
and no running `dsh web` when the scenario does not require the agent.

## Drivers

A scenario says what to do; a driver says who is running. Two are implemented and
the third is the boot path only, and each proves a different half:

| Driver | What it is | What it can prove | State |
|---|---|---|---|
| `agent` | the remote agent's own routes, called on the host | installation, identity, capability negotiation | implemented |
| `host` | an isolated `dsh web` with this plugin installed, driven through `/api/dsh-waypoint` | the mirror, the workspace registry, the session controller — no browser needed, so it is the most deterministic | implemented |
| `ui` | the same host plus Chromium | only what pixels show: cards, toasts, dialogs, the dev-server click | boot path only |

`scripts/acceptance/drivers/host.mjs` is the `host`/`ui` boot path: a throwaway
`DSH_HOME`, the freshly packed plugin, one `Host` block in a temporary SSH config
(so a picture of one host does not carry the operator's whole alias list), and
`autoProvision: false` / `copyModelKey: false` so the remote is never touched.

**The agent is not provisioned, so it has to be current.** A scenario that exercises a
capability-gated control (`settings-workspaces` renames and removes a remote workspace) needs a remote
agent built from the same checkout; with an older one those menu items are disabled by design and the
scenario fails at the click. Rather than assume it, `settings-workspaces` asserts the capabilities it
uses through `agent.info`, so an old agent fails with that check instead of a mysterious click timeout.
It deliberately does **not** set `autoProvision: true`: when another DSH client manages the same host,
that client reconciles the agent back to its own bundle on reconnect, restarting the remote `dsh web`
and dropping the run mid-scenario. Provision the host beforehand (the supported way in is
`node scripts/dev/install-local.mjs`, never a hand-placed package — see
[testing.md](testing.md#running-against-a-real-host)), or keep the other client disconnected for the
duration.

## Scenarios that exist

| Scenario | Driver | Proves |
|---|---|---|
| `env-certify` | `agent` | the host is usable at all: SSH, toolchain, pnpm-managed profile, one `dsh web`, live agent state, capability list |
| `session-create` | `host` | a remote workspace and session are created, the plugin projects the session locally, and the mirror lookup agrees with the id the remote returned |
| `session-prompt` | `host` | an accepted prompt reaches the remote log. `requires.model`, so it spends one real model call on the host and is refused without `--allow-model` |
| `workspace-remove` | `ui` | removing a mirrored workspace through the sidebar's own menu drops the local mirror while the remote workspace stays, which is the contract the README states |
| `settings-page` | `ui` | the Remote development panel renders the connected host. A gated step captures the page, a reader answers the rubric, and the verdict stays `awaiting-judgement` until a citation-backed answer arrives |
| `settings-workspaces` | `ui` | the workspace row is managed from Settings: a mirror removed in the sidebar shows `本地已移除` with a **恢复** button on the row, `同步到本地` leaves its pass reported under the button, a rename typed inline reaches the host registry, and **删除** (with its inline confirmation) removes the registration while the sidebar delete was a local decision. State is asserted through `host/workspaces`, clicks through the panel |
| `forward-publish` | `host` | a dev server on the remote loopback is published on this machine: the page arrives with its path intact, a WebSocket upgrade completes **and** its frame arrives, and republishing reuses the port instead of opening a second tunnel |
| `host-restart-recovery` | `host` | the remote `dsh web` is killed and restarted underneath a connected host; the plugin rediscovers the new port and reaches `connected` again |
| `session-lazy` | `host` | opening a blank Session against a mirrored workspace creates a local Session and nothing on the remote, while the mirror lookup already attributes it to its host — which is what lets a dev-server link forward before the first message exists |
| `terminal-remote` | `ui` | a terminal opened in a mirrored Session is a shell on the **remote** host: the panel is titled `Remote ·`, and its prompt sits at the remote workspace path |
| `session-archive` | `ui` | `Ctrl+Alt+A` on an open mirrored Session removes it from the **remote** list, which is the local→remote archive promise of `docs/remote-workspace-mechanism.md` § 5.8 |
| `attachment-roundtrip` | `ui` | a file dropped on a mirrored Session's composer arrives in the remote log as file parts — the bytes crossed the tunnel, and the receipt the remote cites is its own |
| `model-menu` | `ui` | the composer's model menu in a mirrored Session offers the **remote** host's models as selectable rows, and choosing one still creates no remote Session |

## Faults

`host-restart-recovery` is the first scenario that changes the host on purpose, and
it is declared as such: `requires.fault` makes `run.identity-stable` report
`skipped` instead of failing, because the agent pid is *supposed* to change.

The restart preserves the environment it inherited (`/proc/<pid>/environ`, model key
included) and replays it into the new process. A restart that dropped it would leave
the remote unable to answer a prompt, and every later scenario would fail for a
reason the fault never caused.

Two things this scenario found, both recorded here because neither is obvious from
the code:

- **Recovery is bounded, and the default bound is shorter than a restart.** The
  reconnect budget is `provisionRetryLimit` attempts with 1 s / 2 s / 4 s backoff —
  about seven seconds — while a remote `dsh web` takes roughly ten to write its state
  file. So a restart that is slower than the budget ends in `error` with `retry: null`
  and never recovers on its own. This is the documented behaviour ("after
  `provisionRetryLimit` attempts the host stops and waits for a person"), not a logic
  error, and it was reproduced deterministically: killing the agent and starting it
  ten seconds later leaves the host in `error` for the whole 60 s observation window,
  while the same restart with `provisionRetryLimit: 8` reconnects on attempt 4 at
  ~20 s. The scenario therefore sets a restart-sized budget; a host you expect to
  restart should do the same.
- **A graceful stop can poison the next connection attempts.** `SIGTERM` lets the
  dying process rewrite `agent.json` on its way out — with `port: null`, because it
  no longer holds a listener. Discovery then reads a state file that describes
  nothing. That is the path the scenario deliberately avoids by killing hard, so a
  recovery test is not measuring a different bug.
- **Another DSH client will fight the fault.** A desktop app with
  `autoProvision: true` sees the host die and starts its **own** `dsh web`, which is
  the two-processes-one-`agent.json` condition this harness exists to prevent. It
  happened while this verb was being written. The verb therefore waits twelve
  seconds after restarting and fails with that explanation if a second process
  sharing the `DSH_HOME` appears. A fault scenario needs a host nothing else is
  managing — close the other client, or set `autoConnect: false` for that host.

## Forwarding

`forward-publish` is the one scenario whose payload cannot be faked, which is why
it drives a real `ssh -L` end to end. Three properties are asserted separately
because they fail separately:

- **the page arrives here**, from `http://127.0.0.1:<localPort>` with a deep path
  intact — nothing else on this machine answers that port;
- **a WebSocket upgrade completes and its frame arrives** — a `101` alone proves the
  handshake crossed, and the frame proves the socket was not terminated or rewritten
  afterwards, which is what an HMR client experiences as "the page loads and never
  updates";
- **republishing is idempotent** — the same local port comes back, so a click that
  lands twice cannot leak an `ssh` child.

The remote side is a single-socket Python fixture
(`remote.serve-fixture`), because binding two servers to one port is impossible and
the point of a forward is that it carries whatever protocol the dev server speaks.
It needs `python3`, the same requirement the remote terminal already has, and it is
stopped before the scenario ends so the next run does not inherit an occupied port.

Three things the `ui` driver learned the hard way, recorded here because each one
presented as a missing control rather than as a UI detail:

- **Sidebar controls are hover-revealed.** A row's action buttons exist only while
  the row is hovered, so a click without a `ui.hover` finds nothing.
- **Accessible names, not text.** These buttons carry an `aria-label` and almost no
  text, so a `hasText` filter matches nothing; `getByRole(role, { name })` is what
  works.
- **Overlays stack.** A welcome card sits on a preview notice, and dismissing one
  leaves the other covering the page. `ui.dismiss-overlays` therefore loops until a
  pass dismisses nothing.

Every run ends with two checks the scenario does not write:

- **`package.clean-archive`** — the packed plugin carries no nested `node_modules/`
  and does not bundle a terminal-controller fork. This is the packaging property the
  deleted `install.spec.ts` pinned, moved to the place every run already measures: the
  artifact. It needs no host, so it runs even for the `agent` driver.
- **`run.identity-stable`** — the remote agent is still the build this run measured.
  A connection can reinstall an agent whose version differs, and the desktop app
  pushes its own bundle on every connect, so a changed pid means the next run
  would measure something else.
- **`run.process-hygiene`** — the run left no extra `dsh web` on the host. Two
  processes sharing one `DSH_HOME` overwrite each other's `agent.json`, which is
  how the first host this harness touched ended up recording a dead pid.

Scenarios create their remote workspace at a fixed path (`/tmp/dsh-waypoint-acceptance`)
and reuse it when it already exists, so repeated runs do not accumulate registry
entries. Sessions are not deleted: a run reports their ids rather than removing
data it did not create.

## Writing a scenario

A scenario is data, not a script, so the same file can be replayed against a fake
host, a container and a real machine as drivers arrive:

```json
{
  "id": "env-certify",
  "requires": { "dshVersion": "0.2.2-rc.5", "agent": true },
  "steps": [
    { "verb": "agent.state", "expect": { "pidAlive": true, "agentVersion": "$manifest" } },
    { "verb": "agent.info", "expect": { "capabilities": { "includes": ["session.prompt"] } } }
  ]
}
```

- `requires` is certification input; `steps` is the run.
- `expect` keys name an **observation** and compare it. Two comparison forms are
  supported: a literal (or `$manifest` / `$dshTarget` marker) for equality,
  `{ min: n }` for a floor, and `{ includes: [...] }` for containment. A richer
  DSL was rejected: a scenario format that can express arbitrary logic is one
  nobody reads.
- `judged` (top level) declares the checks only a reader can decide. It stays
  open until a judgement file answers it, which is why an unjudged run exits 3
  rather than 0.

Verbs live in [`scripts/acceptance/verbs.mjs`](../scripts/acceptance/verbs.mjs).
S1 ships the environment and agent-identity vocabulary; workspace, session,
prompt, attachment and forward verbs arrive with the drivers that need them.

## Judged checks, and why they are bounded

A model may answer a judged check, and the answer set is closed: `met`,
`not met`, or `cannot tell`. Three rules keep that from becoming a green suite on a
broken product:

- **`met` without evidence is refused.** An answer that cites nothing is
  downgraded to `inconclusive` and the check id is reported as rejected.
- **The evidence has to exist.** A citation is a path inside the run directory,
  optionally with an event pointer (`step7-session-await.json#seq=41`). A file the
  run never produced, a sequence number the log never reached, an absolute path or
  a URL is refused with the reason. The check is then `inconclusive`, never a pass
  — an answer that sounds right and cites a screenshot that does not exist is the
  exact shape of a confident invention.
- **A failure outranks an open question.** A provable defect is not softened by the
  existence of something nobody has judged yet.

The first two are pinned by
[`checks.test.mjs`](../scripts/acceptance/checks.test.mjs) and
[`evidence.test.mjs`](../scripts/acceptance/evidence.test.mjs).

### Gates

A step marked `"gate": true` stops the run after it with exit 4 and writes
`resume.json` beside the other artifacts. That is what lets a reader look at a
screenshot while it is still fresh instead of at the end of a long run.

```sh
node scripts/acceptance/run.mjs --target <host> --scenario settings-page   # exit 4
# read settings-page.png, write judgement.json
node scripts/acceptance/run.mjs --resume test-results/acceptance/<run> --judge judgement.json
```

`--resume` **re-folds; it never re-runs.** The browser and the throwaway
`DSH_HOME` are gone by the time the file exists, and a run that reported a step it
did not execute would be worse than one that refused. A resumed run reads the
scenario the original run used, so its rubric cannot come from a different file.

A gate is not required to finish a verdict by hand. A run that reaches its end with
an open judged check writes `checks.json` and exits 3; `--resume <run-dir>` with a
judgement file folds it from there, using `resume.json` when a gate wrote one and
`checks.json` when the run simply finished.

## The scenario lock

Scenarios state what "pass" means, which makes them the cheapest thing to edit
when a run goes red — and an agent asked to make a suite pass will find that
edit. `scripts/acceptance/scenarios.lock.json` records a hash per scenario file:

```sh
node scripts/acceptance/scenarios.lock.mjs            # report drift, exit 1
node scripts/acceptance/scenarios.lock.mjs --update    # rewrite after a review
```

`scenarios.test.mjs` fails when the lock and the files disagree, so an expectation
change cannot land silently. It runs in `pnpm test`, which means CI checks it
without a host.

A judgement file is a flat map of check id to answer:

```json
{ "mirror.tool-card": { "answer": "met", "evidence": ["screenshots/003.png"] } }
```

## Secrets never reach an artifact

This rule was written after it was broken. While the harness was being
commissioned, a `head` of the remote systemd unit printed
`Environment="DEEPSEEK_API_KEY=sk-…"` and a `tail` of `web.log` printed the Web
UI's `?token=…` startup URL — both ordinary ways to ask "is the agent running".

Two mechanisms answer it, in this order:

1. **Whitelists.** Evidence is collected as named fields. `readAgentState` in
   `env.mjs` names the fields it returns, so the bearer token in `agent.json` is
   never read at all; the agent's own routes are called on the host, by a Python
   process, so no token is needed on this machine.
2. **Redaction** ([`redact.mjs`](../scripts/acceptance/redact.mjs)) on everything
   printed or persisted, including by key name — `{ "token": "…" }` looks like an
   ordinary word once destructured, so the key alone is the evidence.

## Migrated coverage

The fake-host Playwright suite was deleted rather than kept: it could only prove
that the plugin was satisfied by a stand-in, and `scripts/e2e-review/` had already
found two defects that every fake had passed. This table tracks every behaviour it
owned, with what covers it **today** — not what is planned to.

| Behaviour the old suite owned | Today | Scenario |
|---|---|---|
| a mirrored workspace row renders with the plugin's panel | covered | `settings-page` |
| removing a mirrored workspace keeps the remote workspace | covered | `workspace-remove` |
| a prompt accepted by the plugin reaches the remote log | covered | `session-prompt` |
| the remote DSH can restart and the host recovers | covered | `host-restart-recovery` |
| a blank Session is lazy: no remote Session before the first prompt | covered | `session-lazy` |
| two workspaces keep isolated unsent drafts | **not covered** | needs `ui` |
| a disconnected host refuses `+` without a local blank | **not covered** | needs `ui` + a fault |
| a native blank created after a restart is promoted on its first prompt | **not covered** | needs `ui` + `restart()` |
| the composer offers the remote host's models, and a choice is recorded | covered (menu half) | `model-menu` |
| the chosen model is actually forwarded with the first prompt | **not covered** | needs a real turn |
| an approval reaches the local UI and the decision returns | **not covered** | needs `ui` + a remote tool that asks |
| a remote terminal opens on the remote host | covered | `terminal-remote` |
| the tarball installs into a profile and registers as a bundle | covered (artifact half) | `package.clean-archive`; installing into a profile still needs a verb |
| archiving a mirrored Session archives the remote one | covered | `session-archive` |
| a file attached in the composer reaches the remote Session | covered | `attachment-roundtrip` |

### The archive interaction, and why the first attempt read it wrong

Archiving a mirrored Session is driven by `Ctrl+Alt+A`, the shortcut its menu advertises,
**on the Session that is currently open**. Two earlier attempts concluded the local→remote
archive did not happen; both were wrong for the same reason — they clicked a row's action
button and then counted rows, while the sidebar re-rendered between the two reads.

What made it measurable was removing the hunt: open the Session, send the shortcut, and
ask the **remote** whether it still lists the Session. `terminal-remote` had already
established how to open a Session from the sidebar, so this scenario reuses it, and
`session-archive` now passes: the remote list drops the id after the shortcut.

The lesson is worth keeping: a probe that identifies its target by position rather than
by identity can produce a confident wrong answer, and the fix was a better assertion,
not a product change.

### The attachment interaction, and the three routes that are not it

`attachment-roundtrip` puts a file into a mirrored Session's composer and asserts the
remote log carries **file parts** (three, counted shape-agnostically). Finding the
route took four attempts, and the three wrong ones are worth recording because each
looked plausible:

- **`input[type="file"]`** — one exists in the DOM, but `setInputFiles` on it produced
  no chip and no attachment part; it belongs to another surface;
- **the `+` button** — that is the `/`-command menu (`文件`, `目标`, `计划`, …, with
  keyboard shortcuts), not an attachment picker, and it raises no `filechooser`;
- **a native chooser** — no click ever produced a `filechooser` event, so there is
  nothing to intercept.

What the composer listens to is **drag-and-drop**. `ui.drop` builds a real
`DataTransfer` holding a real `File` in page context and dispatches
`dragenter`/`dragover`/`drop` — the same events a mouse produces — and the chip appears.

Getting the assertion right mattered as much: the first send-based probe looked at
"the newest session in the workspace", which on any used host is somebody else's. The
scenario records the session list before sending and diffs it afterwards, so it asserts
about the Session *it* caused.

## The whole suite

```sh
node scripts/acceptance/suite.mjs --target <host>
node scripts/acceptance/suite.mjs --target <host> --allow-model --judge-dir .e2e/judgements
node scripts/acceptance/suite.mjs --target <host> --only env-certify,session-lazy
```

Running eight scenarios by hand is how this was built and the wrong shape for what it
is for: an agent asked "is this build acceptable?" needs one command, one exit code
and one table.

Each scenario still runs in **its own process with its own throwaway host home**, so
no scenario can depend on another's order — which is how a suite starts passing for
the wrong reason. The suite writes `suite.json` beside the per-scenario artifacts and
prints a matrix; its exit code is the worst verdict in it (`fail` > `environment-invalid`
> `inconclusive` > `pass`).

Two flags exist because the harness cannot answer two questions by itself:

- `--allow-model` lets a `requires.model` scenario run. Without it those are reported
  `skipped (needs --allow-model)` rather than silently omitted, so a shrinking suite
  is visible.
- `--judge-dir <dir>` closes the loop for judged checks: a scenario that ends
  `inconclusive` is folded with `<dir>/<scenario>.json` through the same `--resume`
  path a person would use by hand. Without it a suite run can never be green, because
  a judged check has no automated answer by design.

## The desktop carrier

One behaviour exists only in the Desktop application: a picked non-image file becomes
an `@<path>` reference instead of an upload, because the preload exposes
`__DSH_HOST_PATHS__.pathFor(file)` and the composer prefers a path whenever that bridge
answers. `dsh web` has no such bridge, so every picked file uploads there — which is
why this cannot be checked in a browser and why the web-side
`attachment-roundtrip` does not cover it.

Two consequences make it a two-command check rather than a scenario:

- the bridge answers only for a file the **OS** handed to the app. A synthetic `File`
  — what `setInputFiles` produces — has no path, so it takes the upload branch. The
  pick has to go through the native dialog;
- a native dialog cannot be driven from a Node script, and this harness has no
  desktop-automation dependency. A person (or the agent's own desktop tools) performs
  the pick; the harness asserts on either side of it.

```sh
node scripts/acceptance/desktop-check.mjs --record --target <alias> --out <dir>
# pick a fixture in the composer and send it
node scripts/acceptance/desktop-check.mjs --verify --target <alias> \
  --baseline <dir>/baseline.json --expect scripts/acceptance/fixtures/attachment.txt
```

Both halves are asserted, because either alone is satisfiable for the wrong reason:
the composer must hold an `@` reference **and** not a chip (the preload bridge
answered), and the remote log must carry file parts for a session that did not exist
at `--record` time (the plugin resolved the reference and forwarded the bytes).

The reference is not a literal `@` in the editor's text — it renders as a decorator
chip, so `innerText` never contains it. The composer marks its own chips
(`data-composer-chip="reference"`), and that marker is what the check reads:
guessing from text would have called a correct reference an upload.

### What it established, on a real desktop

Run against the operator's own app, with the fixture picked through the native
dialog:

| Half | Evidence |
|---|---|
| the composer holds a **reference**, not an upload | `chips: [{ "kind": "reference", "title": "attachment.txt" }]`, `reference: true`, `chip: false` |
| the bytes reached the remote | a new remote Session whose `user/message` carries `name: attachment.txt`, `bytes: 82`, three file parts |

That combination has one explanation: the desktop composer cited a path, the plugin
resolved it against the local filesystem, and the remote admitted the file as its own
staged attachment. `dsh web` cannot produce the first half at all, which is why this
check cannot be a scenario.

The pick itself is the reason it is not automated: `webUtils.getPathForFile` answers
only for a file the OS handed to the app, so a synthetic `File` takes the upload
branch. Two further routes were tried and are closed — the agent's desktop-input tool
refuses to target a DSH host window (`HOST_INPUT_DENIED`), and Windows refuses
`SetForegroundWindow` on the dialog from a helper process.

The check attaches over the DevTools protocol, so the app has to be started with
`--remote-debugging-port=9222`. `connectDesktop` waits for the endpoint instead of
failing at once, because "restart it with the flag and tell me" is a race otherwise.

## What this layer does not do yet

- It runs one scenario against one host. Fault injection (drop the tunnel,
  restart the remote mid-turn, occupy a port) and the desktop carrier are the
  remaining slices.
- The `ui` driver is the boot path only — no Chromium-driven scenario exists yet,
  so every check so far is answered by a route rather than a pixel.
- It cannot run in CI: it needs a reachable host and, once scenarios call a
  model, a key. It is local-only by design, like the suite it replaced.
