# Acceptance runs against a real host

Everything below the top of this page is already covered by cheaper layers: unit
tests prove the contract, `test-e2e/` proves the in-process wiring, and the
Playwright suite proves the Host/client integration against a fake agent. What
none of them proves is the thing a release decision actually rests on: that a
**real** remote machine, reached over the operator's own SSH configuration, with
a **real** agent installed by this plugin, produces the behaviour a user sees.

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
| 2 | `environment-invalid` | certification refused the host, or SSH never answered |
| 3 | `inconclusive` | a judged check is still open, or an answer was refused |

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

## Scenarios

A scenario is data, not a script, so the same file can be replayed against a
fake host, a container and a real machine as drivers arrive:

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
`not met`, or `cannot tell`. Two rules keep that from becoming a green suite on a
broken product — both are pinned by
[`checks.test.mjs`](../scripts/acceptance/checks.test.mjs):

- **`met` without evidence is refused.** An answer that cites no artifact (a
  screenshot, a transcript sequence number) is downgraded to `inconclusive` and
  the check id is reported as rejected.
- **A failure outranks an open question.** A provable defect is not softened by
  the existence of something nobody has judged yet.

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

## What this layer does not do yet

- It runs one scenario against one host. Container/fake environments, fault
  injection (drop the tunnel, restart the remote mid-turn, occupy a port) and the
  desktop-GUI driver are the next slices.
- It does not drive the UI. Every check in S1 is answered by the agent's own
  routes; a browser-driven scenario needs the Playwright driver and, for
  Desktop-only behaviour such as `@<path>` attachment rewriting, the Electron
  carrier.
- It cannot run in CI: it needs a reachable host and, once scenarios call a
  model, a key. Like the Playwright suite, it is local-only by design.
