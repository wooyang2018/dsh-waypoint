# Releasing

Publishing happens on a maintainer's machine. CI builds artifacts for the GitHub release and never
touches npm.

## Prerequisites

- npm account with publish access to `dsh-waypoint` and `dsh-waypoint-agent`
- **a granular access token with "Allow bypass 2FA" enabled**, exported as `NPM_TOKEN`

```sh
# PowerShell
$env:NPM_TOKEN = '<token>'

# bash/zsh
export NPM_TOKEN='<token>'
```

The token is read from the environment and handed to npm for the duration of one command. **Do not
write it into `~/.npmrc`**: that file is readable by the `postinstall` script of every package the
machine installs, which is how the eslint-scope (2018) and `@mastra/core` (2026) compromises
harvested publish tokens. `npm audit` and Socket.dev do not inspect configuration files.

On Windows the script also reads the value Windows persists for `NPM_TOKEN` — machine scope first,
then user — and names the store it used. That is not a second place to configure the token: a process
only sees the environment it was started with, so a variable added to System Properties *after* the
shell (or the application that spawns it) started is invisible to `process.env`, and a publish would
refuse to start while the operator is looking at the variable in System Properties. Reading the same
variable from the store is the honest answer to that; reading a file would not be.

> **Why a bypass token rather than a 2FA prompt.** npm stopped accepting new TOTP
> (authenticator-app) enrolments in 2025, so an account set up today can only use a
> **security key** — which opens a browser and asks for a fingerprint. That flow cannot
> produce a 6-digit code, so `--otp` cannot answer it, and a recovery code is rejected
> the same way. A granular token with bypass 2FA is the only path that works unattended.

## Bump the version

Edit `packages/local-plugin/package.json`, then update the pinned version quoted in `README.md`,
`README.zh.md` and `packages/local-plugin/README.md`.

`packages/remote-agent` needs a bump when its own code changed — which for a capability release means
it does, because the plugin and the agent negotiate capabilities. When it moves, also update
`AGENT_VERSION` in `packages/remote-agent/src/version.ts`: `preflight` fails when the constant and the
manifest disagree, and `package-agent.mjs` **rewrites** the packaged bundle's literal to the stamped
version, so the two can drift only by someone editing the source. An agent that misreports its own
version makes `agentOutdated` useless.

The CHANGELOG section heading must be exactly `## <version>`. `scripts/release/release-notes.mjs` matches
`^##\s+\[?<version>\]?\s*$`, so a dated heading like `## 1.1.0 — 2026-11-21` does not match, and the
Release workflow fails at "Extract release notes" *after* npm has already accepted an immutable
publish.

**Rename the top `## Unreleased` heading; do not write a new one.** That is the whole edit, and getting
it wrong is invisible to every check that only looks for a heading and text under it: the 1.3.0 release
matched on the version string instead of the place and renamed the `## 1.2.1` heading further down, so
the real notes stayed under `Unreleased` and the previous release's text was published as the release
body — after npm had already accepted the publish, and past a preflight that was green. Two checks now
fail first: the release section has to be the first `## ` section in the file, and no `## Unreleased`
may sit above it.

## Preflight

```sh
pnpm release:preflight
```

`pnpm release:publish` runs this itself and refuses to continue when it fails, so the standalone form
exists for checking early — before the tag, or while a version is still unpublished.

Every check corresponds to a mistake that has actually happened: an `AGENT_VERSION` that drifted from
its manifest, a CHANGELOG heading the notes extractor cannot match, a release section that is not the
newest one, a version already on the registry, a tag already used, a dirty tree that a tag could not
reproduce, and READMEs that do not quote the version. Fixing them locally costs a minute; discovering
them after `npm publish` costs a version, because a published version cannot be replaced.

## Publish

```sh
pnpm release:publish
```

The script (`scripts/release/publish-local.mjs`) does the whole release:

1. fails fast if `lib/` is missing or the registry already has the version;
2. builds the workspace, packs the remote agent at the manifest version, packs the plugin with that
   agent tarball in its `assets/`;
3. publishes dependency-first — agent, then plugin — because the plugin's tarball carries the agent
   whose version the provisioning decision reads;
4. skips any package whose exact version is already published, so a half-finished run is safe to
   re-run;
5. **downloads every published tarball and fails if it is not there.**

Step 5 exists because of a real incident: `dsh-waypoint@1.0.0` was recorded on the registry while its
tarball answered 404. `npm publish` exited 0, the metadata looked complete, and nobody could install
the package.

Step 5 waits up to **ten minutes** on **two separate stages**, because the registry publishes them at
different times:

1. the version appears in the packument — until then `npm view <spec> dist.tarball` exits non-zero,
   not with an empty string;
2. the tarball becomes servable at the URL from step 1.

Retrying only the download is not enough: a version that has not propagated yet answers **no URL at
all**, so a check that resolves the URL before its retry loop fails immediately and reports a healthy
release as broken. Both stages wait here. Measured across publishes, the tarball became servable about
six minutes after `npm publish` returned; a shorter window reports a good release as broken.

`pnpm release:publish:dry` shows what would be published without publishing, and needs no token: it
makes only public registry reads. `--publish-only` skips build, pack **and preflight** and publishes
the tarballs a previous run already produced — that is what makes a half-finished run safe to re-run.

## Verify

```sh
npm view dsh-waypoint version          # the version you just published
npm pack dsh-waypoint@<version>        # must download, not 404
```

Then install it in a clean DSH profile: **Plugins → Add plugin → `dsh-waypoint`** → Restart, and
confirm **Settings → Remote development** appears.

If the Settings page changed visibly since the last release, regenerate the market screenshots
before tagging:

```sh
node scripts/release/screenshots.mjs --target <ssh-alias>
```

It writes the six images `screenshots.json` lists — three captures, each in the light and dark theme. It
boots an isolated DSH Web host wired to that **real** host, so the run needs a reachable machine whose
remote agent is already installed and live, plus Chrome or Edge. Nothing on the remote is installed or
reconfigured.

The script refuses to capture unless discovery read only its own temporary SSH config. That host
silently falling back to `~/.ssh/config` would render every alias the operator owns into a published
image of a single host, and the picture would look entirely correct.

It also masks the discovered row's destination (`••••••••`) before the Settings frame, and fails the run
if an operator detail survives anywhere else (`assertNoOperatorDetails`). Nothing has to be painted out
by hand, and a shot that would need it does not save at all.

One thing still arrives in the image and has to be handled before committing it: **the agent version.**
The host row reports the **remote** agent's version, not the bundled one. A host left on a development
build writes `1.2.0-dev-<stamp>` into a picture of a release, so move the host to the published build
first — the plugin's own provisioner does that on connect, and the capture itself installs nothing
(`autoProvision: false`).

## Cut the GitHub release

Publish to npm **first**, then tag — the tag should describe what is already installable:

```sh
git tag v<version>
git push origin v<version>
```

The `Release` workflow builds, runs the test suite, and attaches three assets to the GitHub release:
the versioned plugin tarball, the remote agent tarball, and a **version-free `dsh-waypoint.tgz`**. The
plugin-market entry links `releases/latest/download/dsh-waypoint.tgz`, and that URL resolves `latest`
at request time but takes the file name literally — a versioned name there would 404 on the next
release, silently.

## How long a release takes, and where it goes

From a clean tree to a live GitHub release: **about 20 minutes of wall clock**, dominated by registry
propagation rather than by anything on this machine.

| Stage | Time | Notes |
|---|---|---|
| `pnpm release:publish` build + pack | ~1 min | mostly `pnpm -r build` |
| npm accepting both publishes | seconds | the upload is fast |
| **registry propagation** | **~6–8 min** | the dominant cost, and unavoidable |
| tag push → Release workflow | ~1 min | build, typecheck, test, upload |
| preflight + local E2E | ~2 min | the part that prevents the rest |

The propagation wait is the price of the download check, and that check exists because 1.0.0 shipped a
version whose tarball 404'd. Do not "speed it up" by shortening the window — that reintroduces the
false alarm. Start the publish, then do the GitHub steps only after verification passes; the tag must
describe something already installable.

**Every failure discovered after `npm publish` is disproportionately expensive**, because the version
cannot be recovered. That is what `pnpm release:preflight` is for: push the cheap checks as far left as
they will go.

## If a published version is broken

A published version cannot be republished, and unpublishing leaves the version usable by nobody.
Bump the patch version and run `pnpm release:publish` again. That is what 1.0.1 is: 1.0.0 with the
tarball that was never uploaded.

## Compatibility

Keep `engines.dsh` aligned with the DSH releases exercised by `pnpm -r test`; DSH's compatibility gate
reads it before `@deepseek-ai/dsh*` peer ranges, and `dsh.compatibility.dsh` is metadata only. The
current supported and tested client is the official
[DSH Desktop](https://github.com/deepseek-ai/deepseek-harness)
[`0.2.2-rc.5`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5); other
DSH GUI plugins, forks, modified clients, non-DSH GUIs, and other DSH versions have not been tested.
