/**
 * Build the installable local-plugin tarball.
 *
 * The public package is a single DSH bundle carrying the host half, the browser
 * half and the bundled remote agent. No profile row is replaced: terminals are
 * routed by patching the service the stock terminal-controller provides.
 *
 * By default the build gets a unique prerelease version (see
 * `scripts/lib/dev-version.mjs` for why a constant version silently ships stale
 * code). `--release` keeps the manifest version untouched for a real publish.
 *
 * `--out <dir>` writes the tarball somewhere other than
 * `packages/local-plugin`. A development install uses it to pack into a scratch
 * directory: the profile records the path it installs from, so an artifact that
 * lives in a checkout stops existing the moment the checkout (or its worktree)
 * is removed, and the install that next has to materialise it fails on a path
 * that can never come back.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { developmentVersion } from '../lib/dev-version.mjs'
import { pluginBuildIdentity } from '../lib/build-verification.mjs'
import { packOutputDirectory, packTarball } from '../lib/npm-pack.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { printTarballPath, tarballName } from '../lib/tarball-path.mjs'

const pluginDir = join(repoRoot, 'packages', 'local-plugin')
const manifest = readManifest(pluginDir)

const release = process.argv.includes('--release')
const version = release ? manifest.version : developmentVersion(manifest.version)
const outDir = (() => {
  try {
    return packOutputDirectory(process.argv.slice(2), pluginDir)
  } catch (error) {
    // A usage error should read like one, not like a stack trace from a build.
    process.stderr.write(`release-plugin: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
})()
const target = join(outDir, tarballName(version))

/**
 * Drop development tarballs older than the one about to be written.
 *
 * Every dev build produces a new file name by design, so without this the
 * output directory accumulates a ~200 KB artifact per build. A `--release` pack
 * leaves them alone: those are what a publish or a hand install may still
 * reference. Pruning follows `--out` rather than the package directory, so a
 * caller packing into a scratch directory never deletes a neighbouring
 * checkout's artifacts.
 *
 * @param {string} directory Output directory to prune.
 * @param {string} keep File name of the tarball just written.
 */
function pruneDevelopmentBuilds(directory, keep) {
  if (release) return
  for (const name of readdirSync(directory)) {
    if (name === keep) continue
    // A prerelease base — `1.4.1-rc.1-dev-…` — has to match too. The pattern
    // used to spell `\d+\.\d+\.\d+` and stop, so a dev build off an rc base was
    // never pruned and accumulated at ~200 KB per build, which is the exact cost
    // this function exists to avoid. `developmentVersion` passes the base
    // through unchanged, so a prerelease base is a shape it really produces.
    if (!/^dsh-waypoint-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-dev-[^.]+\.tgz$/u.test(name)) continue
    // Never a release artifact: those are what a publish or a hand install may
    // still reference. The pattern cannot match one — `-dev-` is required — but
    // the looser prerelease branch above is the kind of edit that could change
    // that, and the cost of being wrong here is deleting a published tarball.
    if (!name.includes('-dev-')) continue
    try {
      unlinkSync(join(directory, name))
    } catch {
      // A locked or already-removed file is not worth failing a build over.
    }
  }
}

for (const required of [
  join(pluginDir, 'lib', 'index.js'),
  join(pluginDir, 'assets'),
]) {
  if (!existsSync(required)) throw new Error(`release-plugin: missing build output ${required}; run pnpm -r build first`)
}

mkdirSync(outDir, { recursive: true })
const staging = mkdtempSync(join(tmpdir(), 'dsh-waypoint-release-'))
try {
  for (const entry of ['lib', 'assets', 'cordis.patch.yml', 'icon-180.png', 'screenshots', 'screenshots.json', 'README.md']) {
    cpSync(join(pluginDir, entry), join(staging, entry), { recursive: true })
  }
  cpSync(join(repoRoot, 'LICENSE'), join(staging, 'LICENSE'))

  const published = {
    ...manifest,
    version,
    files: ['lib', 'assets', 'cordis.patch.yml', 'icon-180.png', 'screenshots', 'screenshots.json', 'README.md', 'LICENSE'],
    dependencies: manifest.dependencies,
    scripts: {},
    devDependencies: undefined,
  }
  writeFileSync(join(staging, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)

  copyFileSync(packTarball({ cwd: staging, destination: staging }), target)
  // The packed plugin must carry exactly one agent tarball, and it must be the
  // one this build produced (`assets/`). A repack after an agent source change
  // without a rebuild otherwise ships the previous agent under the new plugin
  // version, which no version check can see.
  const identity = pluginBuildIdentity(target)
  if (identity.version !== version) {
    throw new Error(`release-plugin: packed version ${identity.version} does not match ${version}`)
  }
  const expectedAgent = readdirSync(join(pluginDir, 'assets'))
    .find(name => /^dsh-waypoint-agent-.+\.tgz$/u.test(name))
  if (expectedAgent !== undefined && identity.agentFile !== expectedAgent) {
    throw new Error(`release-plugin: packed agent ${identity.agentFile} does not match the built asset ${expectedAgent}`)
  }
  pruneDevelopmentBuilds(outDir, tarballName(version))
  // stdout carries the tarball path alone: callers consume it as
  // `TARBALL="$(node scripts/release/release-plugin.mjs)"`. Progress goes to stderr.
  if (!release) process.stderr.write(`release-plugin: dev version ${version}\n`)
  printTarballPath(target)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
