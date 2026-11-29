/**
 * Publish the release packages to npm from this machine.
 *
 * Publishing happens here rather than in CI because npm will not prompt for a
 * second factor there, and a release that spans two places can fail after the
 * half everyone was watching has already gone green.
 *
 * The token comes from the `NPM_TOKEN` environment variable and is passed to npm
 * in the child's environment. It is never written to `~/.npmrc`: a plaintext
 * credential in that file is readable by the `postinstall` script of every
 * package a machine installs, which is how the eslint-scope and `@mastra/core`
 * compromises harvested publish tokens.
 *
 * The one failure this script exists to catch is the one that shipped in 1.0.0:
 * the registry recorded `dsh-waypoint@1.0.0` while its tarball answered 404, so
 * the package looked published and could not be installed. Every publish is
 * followed by a download check, because the registry's metadata is written
 * before the tarball is readable and "npm publish exited 0" is not evidence.
 *
 * Order matters: the plugin manifest depends on the bundled agent package, so
 * that goes first. Each package is skipped when its exact version is already on
 * the registry, which makes a partially failed run re-runnable.
 *
 * Usage: node scripts/release/publish-local.mjs [--dry-run] [--publish-only] [--otp <code>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { findPersistedEnv } from '../lib/env-store.mjs'
import { npmInvocation, pnpmInvocation } from '../lib/package-manager.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { tarballName } from '../lib/tarball-path.mjs'

/**
 * The three flags this script takes, read once.
 *
 * They were read in three unrelated places — `--dry-run` at the top,
 * `--publish-only` where its rationale lives, `--otp` inside the validator — so a
 * mistyped flag was silently ignored and the documented usage line was the only
 * list of what exists. An unknown argument is an error now, because a release run
 * that ignores `--publish-only` (typo included) rebuilds and repacks before
 * publishing the wrong artifact.
 *
 * `--publish-only` exists because the one-time password lives 30 seconds and a
 * build plus pack outlives it: the flag runs only the publish, against tarballs a
 * previous run already produced.
 *
 * @param {readonly string[]} argv - arguments after the script path.
 * @returns {{ dryRun: boolean, publishOnly: boolean, otp: string | undefined }}
 */
function readFlags(argv) {
  /** @type {{ dryRun: boolean, publishOnly: boolean, otp: string | undefined }} */
  const flags = { dryRun: false, publishOnly: false, otp: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--dry-run') flags.dryRun = true
    else if (argument === '--publish-only') flags.publishOnly = true
    else if (argument === '--otp') {
      flags.otp = argv[index + 1]
      index += 1
    } else {
      throw new Error(
        `unknown argument ${String(argument)}; usage: node scripts/release/publish-local.mjs `
        + '[--dry-run] [--publish-only] [--otp <code>]',
      )
    }
  }
  return flags
}

const flags = readFlags(process.argv.slice(2))
const npm = npmInvocation()

/**
 * The publish token: the variable, or the value Windows persists for it.
 *
 * There is deliberately no fallback to `~/.npmrc` or to a `npm_config_*`
 * variable: one documented source is a rule an operator can follow, and a silent
 * fallback is how a token ends up on disk without anyone deciding to put it
 * there.
 *
 * Reading the Windows user and machine stores is not that kind of fallback — it is
 * the same variable, reached the way a process started earlier cannot reach it.
 * "NPM_TOKEN is not set" on a machine whose System Properties clearly list it is a
 * false report about the operator's setup, and it happened on every release run
 * until the lookup moved to {@link findPersistedEnv}.
 *
 * @returns {string} The token, never logged.
 */
function publishToken() {
  const found = findPersistedEnv('NPM_TOKEN')
  if (found !== undefined) {
    process.stdout.write(`   using the token from ${found.source}\n`)
    return found.value
  }
  throw new Error(
    'NPM_TOKEN was not found: this process has no such variable, and neither the\n'
    + 'Windows user-scope nor the machine-scope environment defines it. Set it for\n'
    + 'this shell and run again:\n'
    + '  PowerShell:  $env:NPM_TOKEN = "<token>"\n'
    + '  bash/zsh:    export NPM_TOKEN="<token>"\n'
    + 'The token must be a granular access token with "Allow bypass 2FA" enabled.',
  )
}

// Resolved once, before any build work: a missing token should fail in the first
// second, not after a full `pnpm -r build`. A dry run publishes nothing, so it needs
// no credential at all — the registry queries it makes are public reads.
const token = flags.dryRun ? undefined : publishToken()

/**
 * The environment every npm call runs with.
 *
 * `_authToken` is a protected npm setting and must be scoped to a registry host,
 * so the key carries the `//registry.npmjs.org/` prefix. It travels in the
 * environment rather than as a command-line argument, which would be visible to
 * other users in the process list.
 *
 * @returns {NodeJS.ProcessEnv}
 */
function npmEnv() {
  return {
    ...process.env,
    // npm 11 defaults to browser/security-key authentication, which opens a URL
    // and never offers a code prompt. `legacy` keeps the flow answerable.
    NPM_CONFIG_AUTH_TYPE: 'legacy',
    // A dry run carries no token, and npm must not be handed an empty one: an
    // empty `_authToken` is still a credential npm sends, which turns the public
    // read it is making into a failed authentication.
    ...(token === undefined ? {} : { 'NPM_CONFIG_//registry.npmjs.org/:_authToken': token }),
  }
}

/**
 * Print a step the operator can follow.
 * @param {string} text
 */
function step(text) {
  process.stdout.write(`\n== ${text}\n`)
}

/**
 * Run npm with all three streams attached to the terminal.
 *
 * `npm publish` under 2FA prints a browser-authentication URL (or an interactive
 * OTP prompt) **on stdout**. Capturing stdout to read it back therefore hides
 * the one thing the operator needs, and the run dies with a bare `EOTP` and a
 * redacted URL. Publishing gets the terminal; read-only queries use
 * {@link npmQuery}, which captures because nothing needs to be seen.
 *
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {void}
 */
function npmInteractive(args, cwd = repoRoot) {
  if (flags.dryRun) {
    process.stdout.write(`   would run: npm ${args.join(' ')}\n`)
    return
  }
  execFileSync(npm.command, [...npm.prefixArgs, ...args], { cwd, stdio: 'inherit', env: npmEnv() })
}

/**
 * Run npm and capture its stdout, for the read-only probes.
 *
 * @param {string[]} args
 * @returns {string}
 */
function npmQuery(args) {
  return execFileSync(npm.command, [...npm.prefixArgs, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 60_000,
    env: npmEnv(),
  })
}

/**
 * The one-time password for this run, from `--otp <code>` or `NPM_OTP`.
 *
 * npm's browser flow prints its authentication URL inside an error block that
 * npm itself redacts (`https://www.npmjs.com/auth/cli/***`), so the operator
 * cannot click it. Passing the code directly avoids the round trip entirely.
 *
 * @returns {string | undefined}
 */
function oneTimePassword() {
  const value = (flags.otp ?? process.env.NPM_OTP ?? '').trim()
  if (value === '') return undefined
  if (!/^\d{6,8}$/u.test(value)) throw new Error(`--otp/NPM_OTP is not a one-time code: ${value}`)
  return value
}

/**
 * Whether this exact version is already on the registry.
 *
 * @param {string} spec `name@version`
 * @returns {boolean}
 */
function isPublished(spec) {
  try {
    npmQuery(['view', spec, 'version'])
    return true
  } catch {
    return false
  }
}

/**
 * Whether the registry can serve the tarball for a published version.
 *
 * The metadata and the tarball are written at different times, and a tarball
 * that never arrives is the 1.0.0 failure. Retried because a fresh publish is
 * not immediately downloadable.
 *
 * **Both stages are retried.** A version that has not propagated yet does not
 * answer `dist.tarball` at all — `npm view` exits non-zero — so resolving the URL
 * is part of what has to wait. Retrying only the download made this check report
 * `NOT DOWNLOADABLE` within seconds of a successful publish, on a version that
 * became downloadable a few minutes later: the 1.0.0 false alarm in reverse, and
 * it fired on the 1.1.0 release.
 *
 * @param {string} spec `name@version`
 * @param {number} [timeoutSeconds] total budget; defaults to ten minutes.
 * @returns {Promise<boolean>}
 */
async function tarballIsDownloadable(spec, timeoutSeconds = 600) {
  // The registry says "your package is being processed and may take a few
  // minutes". Measured on the 1.0.1 publish, the tarball appeared about six
  // minutes after `npm publish` exited 0 — a two-minute window reported a
  // perfectly good release as broken, which is the same false alarm in the
  // opposite direction from the 1.0.0 incident. Ten minutes with a progress
  // line is long enough to be right and short enough to notice a real failure.
  const startedAt = Date.now()
  let urlSeen = false
  for (let attempt = 1; ; attempt += 1) {
    let url = ''
    try {
      url = npmQuery(['view', spec, 'dist.tarball']).trim()
    } catch {
      // Not propagated yet, or not published. Both are "keep waiting".
      url = ''
    }
    if (url !== '') {
      if (!urlSeen) {
        urlSeen = true
        process.stdout.write(`      metadata visible; waiting for the tarball itself\n`)
      }
      try {
        const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(30_000) })
        if (response.ok) {
          const bytes = (await response.arrayBuffer()).byteLength
          if (bytes > 0) return true
        }
      } catch {
        // Treat a network error like a miss and retry: the point is the final verdict.
      }
    }
    const elapsed = Math.round((Date.now() - startedAt) / 1000)
    if (elapsed >= timeoutSeconds) {
      process.stdout.write(
        urlSeen
          ? `      gave up after ${elapsed}s: metadata present but the tarball never served\n`
          : `      gave up after ${elapsed}s: the version never appeared in the registry\n`,
      )
      return false
    }
    // Silence here looks like a hang; the operator should see it waiting.
    if (attempt % 5 === 0) {
      process.stdout.write(`      still not available (${elapsed}s)\n`)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 15_000))
  }
}

const pluginDir = join(repoRoot, 'packages', 'local-plugin')
const agentDir = join(repoRoot, 'packages', 'remote-agent')

const plugin = readManifest(pluginDir)
const agent = readManifest(agentDir)

step('checking the working tree can produce a release')
// Run the shared preflight rather than re-listing its checks here. It covers the
// mistakes that have actually happened: an `AGENT_VERSION` that disagrees with
// the manifest (build refuses to pack), a CHANGELOG heading the release-notes
// extractor cannot match (the Release workflow fails *after* npm has already
// accepted the publish), an already-published version, and an existing tag.
// `--publish-only` skips it because a half-finished run is deliberately re-runnable.
if (!flags.publishOnly) {
  const preflight = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'release', 'release-preflight.mjs')], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
  if (preflight.status !== 0) {
    throw new Error('preflight failed; fix the checks above before publishing')
  }
}
// `--release` keeps the manifest version; a dev stamp would publish a
// prerelease and never match the tag.
if (!existsSync(join(pluginDir, 'lib', 'index.js'))) {
  throw new Error('lib/ is missing; run `pnpm build` first')
}

if (!flags.publishOnly) {
  step('building')
  npmQuery(['--version'])
  // The same resolver the build scripts use: `pnpm` on PATH is a `.cmd` shim on
  // Windows, which child_process cannot start.
  const pnpm = pnpmInvocation()
  execFileSync(pnpm.command, [...pnpm.prefixArgs, '-r', 'build'], { cwd: repoRoot, stdio: 'inherit' })

  step('packing')
  // Stale tarballs from an earlier version would be picked up by the globs below.
  for (const directory of [pluginDir, join(pluginDir, 'assets')]) {
    if (!existsSync(directory)) continue
    for (const name of readdirSync(directory)) {
      if (name.endsWith('.tgz')) rmSync(join(directory, name), { force: true })
    }
  }
  execFileSync(process.execPath, [join(repoRoot, 'scripts', 'build', 'package-agent.mjs'), '--release'], {
    cwd: repoRoot,
    stdio: 'inherit',
  })
  execFileSync(process.execPath, [join(repoRoot, 'scripts', 'release', 'release-plugin.mjs'), '--release'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

// Resolve the tarballs either way: with `--publish-only` they are the ones the
// previous run left, and a missing file is a louder error than a silent repack.
// The name comes from the same helper `release-plugin.mjs` packs under, so the
// two cannot disagree about a development build's template.
const pluginTarball = join(pluginDir, tarballName(plugin.version))
if (!existsSync(pluginTarball)) {
  throw new Error(`no plugin tarball at ${pluginTarball}; run without --publish-only first`)
}
const agentTarballs = readdirSync(join(pluginDir, 'assets')).filter(name => name.endsWith('.tgz'))
if (agentTarballs.length !== 1) throw new Error(`expected one agent tarball, found ${agentTarballs.length}`)
const agentTarball = join(pluginDir, 'assets', agentTarballs[0] ?? '')

const plan = [
  { name: agent.name, version: agent.version, tarball: agentTarball, why: 'provisioned onto every remote host' },
  { name: plugin.name, version: plugin.version, tarball: pluginTarball, why: 'the installable bundle' },
]

// A bypass-2FA token needs no code, so `--otp` is only used when one happens to
// be supplied. This note exists because npm's own fallback is unhelpful: it opens
// a browser tab and redacts the URL in its error output, which looks like a hang.
const otp = oneTimePassword()
if (otp === undefined) {
  process.stdout.write('\nnote: publishing with the NPM_TOKEN as-is. If npm asks for a second factor,\n'
    + 'this token lacks "Allow bypass 2FA" — regenerate it with that option rather than\n'
    + 'trying to answer the prompt, which cannot be completed non-interactively.\n')
}

step('publishing')
for (const item of plan) {
  const spec = `${item.name}@${item.version}`
  if (isPublished(spec)) {
    process.stdout.write(`   ${spec} is already on npm, skipping (${item.why})\n`)
    continue
  }
  process.stdout.write(`   publishing ${spec} (${item.why})\n`)
  npmInteractive(['publish', item.tarball, '--access', 'public', ...otp === undefined ? [] : ['--otp', otp]])
}

if (flags.dryRun) {
  process.stdout.write('\ndry run: nothing was published\n')
  process.exit(0)
}

step('verifying every tarball is actually downloadable')
const failed = []
for (const item of plan) {
  const spec = `${item.name}@${item.version}`
  const ok = await tarballIsDownloadable(spec)
  process.stdout.write(`   ${spec}: ${ok ? 'downloadable' : 'NOT DOWNLOADABLE'}\n`)
  if (!ok) failed.push(spec)
}
if (failed.length > 0) {
  // A version cannot be republished, so the only honest remedy is a bump.
  throw new Error(
    `published but not downloadable: ${failed.join(', ')}. `
    + 'A version cannot be republished; bump the version and run this again.',
  )
}
process.stdout.write('\nall packages published and verified\n')
