/**
 * Pack the built remote agent into the local plugin's assets directory.
 *
 * The local plugin ships this tarball so it can bootstrap a remote host
 * without a separate installer run. The remote agent package must already be
 * built; `pnpm -r build` orders it before the local plugin through the
 * workspace devDependency.
 *
 * A development pack stamps the agent with a unique prerelease version (see
 * `scripts/lib/dev-version.mjs` for why). The remote profile installs this tarball
 * through `dsh plugin add`, which keys its decision on the version: with a
 * constant version, re-provisioning a host whose profile already records it
 * silently keeps the files unpacked on the first attempt — including a stale
 * `cordis.patch.yml`. That is how a fixed bundle keeps running old behaviour on
 * every later reinstall.
 *
 * The version is injected through the build, not only the manifest, because the
 * agent reports `AGENT_VERSION` at runtime and a test requires it to equal the
 * package version. `--release` keeps the manifest version for publishing.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { agentVersionDeclaration } from '../lib/agent-version.mjs'
import { developmentVersion } from '../lib/dev-version.mjs'
import { agentBundleFreshness } from '../lib/build-verification.mjs'
import { packTarball } from '../lib/npm-pack.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'

const agentDir = join(repoRoot, 'packages', 'remote-agent')
const assetsDir = join(repoRoot, 'packages', 'local-plugin', 'assets')
const manifest = readManifest(agentDir)

const release = process.argv.includes('--release')
const version = release ? manifest.version : developmentVersion(manifest.version)

const built = join(agentDir, 'lib', 'index.js')
if (!existsSync(built)) {
  throw new Error('dsh-waypoint-agent is not built; run `pnpm --filter dsh-waypoint-agent build` first')
}
// The version guard below only proves the bundle declares a version. A bundle
// built before the last source change declares the same version and ships the
// old behaviour. This is the comparison that notices.
const freshness = agentBundleFreshness({ agentDir, built })
if (freshness.stale) {
  throw new Error(
    'the built agent bundle predates its sources; rebuild the agent (`pnpm --filter dsh-waypoint-agent build`) before packing',
  )
}
// The declaration, not a substring: a bundle built for 1.2.30 contains "1.2.3",
// so `includes` let a stale build through the guard written to catch one.
if (!agentVersionDeclaration(manifest.version).test(readFileSync(built, 'utf8'))) {
  throw new Error(`packaged agent build does not declare AGENT_VERSION ${manifest.version}; rebuild the agent`)
}

// Pack from a copy: the workspace manifest and built bundle must keep reporting
// the committed version, so the stamped one exists only inside the tarball.
const staging = join(repoRoot, 'node_modules', '.cache', 'dsh-waypoint-agent-pack')
rmSync(staging, { recursive: true, force: true })
mkdirSync(staging, { recursive: true })
cpSync(agentDir, staging, {
  recursive: true,
  // Only the installed dependency tree is noise; `files` decides what ships,
  // and lib/types is part of it.
  filter: source => !/[\\/]node_modules([\\/]|$)/u.test(source),
})
// The workspace keeps one LICENSE at the root; the packed package ships it.
cpSync(join(repoRoot, 'LICENSE'), join(staging, 'LICENSE'))
const stagingManifest = readManifest(staging)
stagingManifest.version = version
writeFileSync(join(staging, 'package.json'), `${JSON.stringify(stagingManifest, null, 2)}\n`)

// The runtime reports AGENT_VERSION; make the packed bundle agree with the
// stamped manifest, which is what a test enforces inside the package. The
// bundler emits `var AGENT_VERSION = "<version>"`, so match that form exactly
// rather than assuming the source's `const`/`export const`.
const versionFile = join(staging, 'lib', 'index.js')
const versionText = readFileSync(versionFile, 'utf8')
if (!release) {
  const pattern = agentVersionDeclaration(manifest.version)
  if (!pattern.test(versionText)) {
    throw new Error('packed agent bundle does not expose a replaceable AGENT_VERSION; rebuild the agent')
  }
  writeFileSync(versionFile, versionText.replace(pattern, `$<decl>${JSON.stringify(version)}`))
}

// Pack into a scratch directory, verify there, and only then replace the assets
// directory. The old order emptied `assets/` first and packed into it, so any
// failure afterwards — npm's own error, a version that does not match, an
// `AGENT_VERSION` that did not make it into the bundle, even a missing `tar` for
// the read-back — left the checkout with no agent tarball at all. That is the one
// artifact `release-plugin.mjs` requires and the one a running host installed, so
// a failed build took the last working copy with it and the next `pnpm build`
// could not pack a plugin either.
const outDir = join(repoRoot, 'node_modules', '.cache', 'dsh-waypoint-agent-out')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })
const packed = packTarball({ cwd: staging, destination: outDir })
rmSync(staging, { recursive: true, force: true })

const packedManifest = JSON.parse(execFileSync('tar', ['-xOzf', packed, 'package/package.json'], { encoding: 'utf8' }))
if (packedManifest.version !== version) {
  throw new Error(`packed agent version ${packedManifest.version} does not match expected ${version}`)
}
const packedIndex = execFileSync('tar', ['-xOzf', packed, 'package/lib/index.js'], { encoding: 'utf8' })
// The last assertion before a tarball ships, matched the same way as the guard
// above: `includes` also accepts `1.2.30` for a `1.2.3` pack and a `1.3.0-dev-…`
// stamp for a release, so it could not fail for the version it asserts.
if (!agentVersionDeclaration(version).test(packedIndex)) {
  throw new Error(`packed agent bundle does not declare AGENT_VERSION ${version}`)
}

// Verified, so the swap is safe: the directory is emptied and refilled now, and a
// copy rather than a rename because the scratch directory and the checkout can be
// on different volumes.
rmSync(assetsDir, { recursive: true, force: true })
mkdirSync(assetsDir, { recursive: true })
copyFileSync(packed, join(assetsDir, basename(packed)))
rmSync(outDir, { recursive: true, force: true })
process.stdout.write(`packed remote agent ${version} into ${assetsDir}\n`)
