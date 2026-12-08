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
 * the registry, which makes a partially failed run re-runnable — and, because
 * "already on the registry" is harder to establish than a `try`/`catch` suggests,
 * that question is answered in three states by `scripts/lib/registry.mjs`: a
 * lookup that never reached the registry stops the run instead of being read as
 * "this version does not exist".
 *

 * The flow itself lives in `main` at the bottom of this file. It used to be a
 * hundred top-level statements interleaved with helpers, which meant the release
 * gate could not be imported — and therefore had no tests at all. `releasePlan`
 * and `runPublish` are the two seams that make it checkable: the plan is a pure
 * function of the manifests and the tarballs on disk, and the publish half takes
 * its `publish`/`verify` calls as arguments.
 *
 * Usage: node scripts/release/publish-local.mjs [--dry-run] [--publish-only] [--otp <code>]
 *        `--otp=<code>` is accepted too, since it is what an npm user types.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { findPersistedEnv } from '../lib/env-store.mjs'
import { npmInvocation, pnpmInvocation } from '../lib/package-manager.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { readRegistryTarball, readRegistryVersion } from '../lib/registry.mjs'
import { tarballName } from '../lib/tarball-path.mjs'

/**
 * An argument with any one-time password it carries replaced by a placeholder.
 *
 * `--otp=<code>` is a legal spelling this script used to reject as unknown, and the
 * rejection echoed the argument — so the code landed in a terminal scrollback, a CI
 * log or a pasted bug report. A live 6-8 digit code is not a durable secret, but it
 * is a secret for the thirty seconds it exists, and an error message is the one
 * place a value gets copied out of a run.
 *
 * Every `--otp` spelling is redacted rather than only the attached one, because the
 * separator is what changed, not the risk: a future `--otp:` or a mistyped
 * `--otpp=<code>` deserves the same treatment.
 *
 * @param {string} argument - one raw argument from argv.
 * @returns {string} the argument, safe to print.
 */
export function redactArgument(argument) {
  return argument.replace(/^(--otp\w*[=:]?).*$/u, '$1<redacted>')
}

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
export function readFlags(argv) {
  /** @type {{ dryRun: boolean, publishOnly: boolean, otp: string | undefined }} */
  const flags = { dryRun: false, publishOnly: false, otp: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    // Unreachable given the loop bound, but `checkJs` reads an indexed access as
    // possibly absent and every branch below dereferences it.
    if (argument === undefined) continue
    if (argument === '--dry-run') flags.dryRun = true
    else if (argument === '--publish-only') flags.publishOnly = true
    else if (argument === '--otp' || argument.startsWith('--otp=')) {
      // `--otp` as the last argument used to set `otp: undefined` and carry on,
      // which is the worst of both: the operator asked for a second factor, and the
      // run proceeded as if they had not. A code is 6-8 digits, so a following flag
      // is a missing value too.
      const attached = argument.startsWith('--otp=')
        ? argument.slice('--otp='.length)
        : undefined
      const value = attached ?? argv[index + 1]
      if (value === undefined || value.startsWith('--') || value.trim() === '') {
        throw new Error(
          '--otp needs a code: --otp <code>. usage: node scripts/release/publish-local.mjs '
          + '[--dry-run] [--publish-only] [--otp <code>]',
        )
      }
      flags.otp = value
      if (attached === undefined) index += 1
    } else {
      throw new Error(
        `unknown argument ${redactArgument(String(argument))}; usage: node scripts/release/publish-local.mjs `
        + '[--dry-run] [--publish-only] [--otp <code>]',
      )
    }
  }
  return flags
}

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
 * @param {(name: string) => { value?: string, source?: string, error?: string } | undefined} [lookup]
 *   The variable lookup; the real one reads this process's environment and the
 *   Windows stores. Injected so both failure shapes can be tested.
 * @returns {string} The token, never logged.
 */
export function publishToken(lookup = name => findPersistedEnv(name)) {
  const found = lookup('NPM_TOKEN')
  // Three answers, not two. A store that could not be read may hold the token, so
  // reporting it as missing would send the operator to `setx` on a machine where
  // the variable is already set — the exact false report this lookup exists to end.
  if (found !== undefined && found.value !== undefined) {
    process.stdout.write(`   using the token from ${found.source}\n`)
    return found.value
  }
  if (found !== undefined) {
    throw new Error(
      `NPM_TOKEN could not be read: ${found.error ?? 'the lookup failed'}.\n`
      + 'The variable may be set — the lookup itself failed. Check that PowerShell can run\n'
      + 'in this session, then either fix that or export the token for this command:\n'
      + '  PowerShell:  $env:NPM_TOKEN = "<token>"\n'
      + '  bash/zsh:    export NPM_TOKEN="<token>"',
    )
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

/**
 * The environment every npm call runs with.
 *
 * `_authToken` is a protected npm setting and must be scoped to a registry host,
 * so the key carries the `//registry.npmjs.org/` prefix. It travels in the
 * environment rather than as a command-line argument, which would be visible to
 * other users in the process list.
 *
 * A dry run carries no token, and npm must not be handed an empty one: an empty
 * `_authToken` is still a credential npm sends, which turns the public read it is
 * making into a failed authentication.
 *
 * @param {string | undefined} token - the publish token, or nothing for a dry run.
 * @returns {NodeJS.ProcessEnv}
 */
function npmEnv(token) {
  return {
    ...process.env,
    // npm 11 defaults to browser/security-key authentication, which opens a URL
    // and never offers a code prompt. `legacy` keeps the flow answerable.
    NPM_CONFIG_AUTH_TYPE: 'legacy',
    ...(token === undefined ? {} : { 'NPM_CONFIG_//registry.npmjs.org/:_authToken': token }),
  }
}

/**
 * The environment one publish runs with, carrying the one-time password.
 *
 * The code travels in the environment rather than on the command line. An argv is
 * readable by every user of the machine through the process list, it survives in
 * shell history and in a crash dump, and — here — it was printed verbatim by this
 * script's own dry run. npm reads every config key from `npm_config_<key>`, so
 * `NPM_CONFIG_OTP` is the same setting `--otp` names.
 *
 * @param {NodeJS.ProcessEnv} env - the environment already built for this run.
 * @param {string | undefined} otp - the code, when this run has one.
 * @returns {NodeJS.ProcessEnv}
 */
export function envWithOtp(env, otp) {
  return otp === undefined ? env : { ...env, NPM_CONFIG_OTP: otp }
}

/**
 * The arguments one `npm publish` runs with.
 *
 * Exported so a test can assert what is *not* in them: the one-time password has
 * no place in an argv.
 *
 * @param {string} tarball - the packed file to publish.
 * @returns {string[]}
 */
export function publishArgs(tarball) {
  return ['publish', tarball, '--access', 'public']
}

/**
 * Print a step the operator can follow.
 * @param {string} text
 * @param {(line: string) => void} sink
 * @returns {void}
 */
function step(text, sink) {
  sink(`\n== ${text}\n`)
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
 * @param {{ command: string, prefixArgs: string[] }} npm
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} args
 * @param {boolean} dryRun
 * @param {(line: string) => void} sink
 * @returns {void}
 */
function npmInteractive(npm, env, args, dryRun, sink) {
  if (dryRun) {
    sink(`   would run: npm ${args.join(' ')}\n`)
    return
  }
  execFileSync(npm.command, [...npm.prefixArgs, ...args], { cwd: repoRoot, stdio: 'inherit', env })
}

/**
 * Run npm and capture its stdout, for the read-only probes.
 *
 * stderr is captured rather than discarded, and that is load-bearing: every
 * query here goes through the three-state lookup in `scripts/lib/registry.mjs`,
 * which tells "the registry answered that this version is absent" (E404) from
 * "the question was never answered" by reading the failure text. Discarding
 * stderr made every failed lookup arrive with nothing to read, which that module
 * deliberately classifies as `unknown` — so the first real publish run after the
 * three-state lookup landed stopped on an ordinary E404. The 60 s timeout still
 * applies, and the failure text is the only thing this capture holds.
 *
 * @param {{ command: string, prefixArgs: string[] }} npm
 * @param {NodeJS.ProcessEnv} env
 * @param {readonly string[]} args
 * @returns {string}
 */
export function npmQuery(npm, env, args) {
  return execFileSync(npm.command, [...npm.prefixArgs, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    env,
  })
}

/**
 * The one-time password for this run, from `--otp <code>` or `NPM_OTP`.
 *
 * npm's browser flow prints its authentication URL inside an error block that
 * npm itself redacts (`https://www.npmjs.com/auth/cli/***`), so the operator
 * cannot click it. Passing the code directly avoids the round trip entirely.
 *
 * @param {{ otp: string | undefined }} flags
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | undefined}
 */
export function oneTimePassword(flags, env) {
  const value = (flags.otp ?? env.NPM_OTP ?? '').trim()
  if (value === '') return undefined
  // Never echoed. The value that reaches here is whatever the operator typed or
  // exported, which is often a token pasted into the wrong variable — and an error
  // message is the one place such a value gets copied into a log, a terminal
  // scrollback or a bug report.
  if (!/^\d{6,8}$/u.test(value)) {
    throw new Error('--otp/NPM_OTP must be the 6-8 digit code npm printed; the value was not one')
  }
  return value
}

/**
 * The exit status for "the registry could not be read, so nothing was done".
 *
 * Distinct from 1, which is an ordinary failure an operator retries: this one
 * means the state of the release is *unknown*, and the safe action is to look at
 * the registry by hand rather than to re-run. A script, a CI wrapper or a shell
 * `set -e` handler can tell the two apart and refuse to retry the second.
 */
export const UNVERIFIED_EXIT = 3

/**
 * Stop the run because the registry could not answer.
 *
 * Reaching for `publish` here would be the dangerous reading: an unanswerable
 * lookup is not "this version does not exist", and npm will refuse the duplicate
 * publish only *after* the operator has committed to it — with the release notes,
 * the tag and the second factor already spent on a version that may well exist.
 * So the raw stderr is printed and the run stops before anything is published.
 *
 * @param {string} what The spec whose state is unknown.
 * @param {string} failure The reason the lookup failed.
 * @returns {Error} An error carrying {@link UNVERIFIED_EXIT}.
 */
function unverified(what, failure) {
  const error = new Error(
    `could not confirm whether ${what} is on the registry: ${failure}\n`
    + 'This is not the same as "not published", so the release has stopped: publishing a version\n'
    + 'that may already exist cannot be undone. Check the registry, then run this again.',
  )
  return Object.assign(error, { exitCode: UNVERIFIED_EXIT })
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
 * @param {(args: readonly string[]) => string} query - captured npm.
 * @param {string} spec `name@version`
 * @param {number} [timeoutSeconds] total budget; defaults to ten minutes.
 * @param {(line: string) => void} [sink]
 * @returns {Promise<boolean>}
 */
export async function tarballIsDownloadable(query, spec, timeoutSeconds = 600, sink = line => process.stdout.write(line)) {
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
    const answer = readRegistryTarball(query, spec)
    if (answer.state === 'published') {
      url = answer.url
    } else if (answer.state === 'unknown') {
      // Waiting cannot fix a question that was never asked. Previously any
      // failure here became "not propagated yet", so a refused connection was
      // waited out for the whole ten minutes and then reported as a broken
      // release — the one verdict this check must never invent.
      throw unverified(`${spec} dist.tarball`, answer.failure)
    }
    if (url !== '') {
      if (!urlSeen) {
        urlSeen = true
        sink('      metadata visible; waiting for the tarball itself\n')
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
      sink(
        urlSeen
          ? `      gave up after ${elapsed}s: metadata present but the tarball never served\n`
          : `      gave up after ${elapsed}s: the version never appeared in the registry\n`,
      )
      return false
    }
    // Silence here looks like a hang; the operator should see it waiting.
    if (attempt % 5 === 0) {
      sink(`      still not available (${elapsed}s)\n`)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 15_000))
  }
}

/**
 * The publish order, after every guard that can still fail cheaply.
 *
 * Pure: the caller passes the manifests and what is on disk. The two guards here
 * are the ones whose failure would otherwise surface *after* a build and a pack,
 * as "no such file" from `npm publish`.
 *
 * @param {{ plugin: { name: string, version: string }, agent: { name: string, version: string } }} manifests
 * @param {{ pluginTarball: string | undefined, agentTarballs: readonly string[] }} files
 * @returns {readonly { name: string, version: string, tarball: string, why: string }[]}
 */
export function releasePlan(manifests, files) {
  if (files.pluginTarball === undefined || !existsSync(files.pluginTarball)) {
    throw new Error(`no plugin tarball at ${files.pluginTarball ?? '(none)'}; run without --publish-only first`)
  }
  if (files.agentTarballs.length !== 1) {
    throw new Error(`expected one agent tarball, found ${files.agentTarballs.length}`)
  }
  return [
    {
      name: manifests.agent.name,
      version: manifests.agent.version,
      tarball: files.agentTarballs[0] ?? '',
      why: 'provisioned onto every remote host',
    },
    {
      name: manifests.plugin.name,
      version: manifests.plugin.version,
      tarball: files.pluginTarball,
      why: 'the installable bundle',
    },
  ]
}

/**
 * The exit status this run should leave behind.
 *
 * A failure that carries no `exitCode` is the ordinary kind — a bad argument, a
 * failed check, a tarball that would not download — and it stays 1. Only the
 * "the registry never answered" error is separable, and it must be: retrying that
 * one is exactly the mistake the three-state lookup exists to prevent, so a
 * wrapper needs a status it can refuse to retry.
 *
 * @param {unknown} error whatever `main` threw.
 * @returns {number}
 */
export function exitCodeFor(error) {
  if (typeof error === 'object' && error !== null && 'exitCode' in error) {
    const code = /** @type {{ exitCode: unknown }} */ (error).exitCode
    if (typeof code === 'number' && Number.isInteger(code) && code !== 0) return code
  }
  return 1
}

/**
 * Publish every planned package, then prove each one is downloadable.
 *
 * Takes its side effects as arguments — `publish`, `verify` and `registryLookup`
 * — so the release gate can be exercised without a registry or a token. That is
 * the whole point of the split: the checks that once cost a tag round trip are
 * the ones worth running in a unit test.
 *
 * A dry run calls `publish` too (the real one prints what it would run), then
 * stops before verification: there is nothing new to download.
 *
 * The skip-when-already-published rule lives here rather than in the `publish`
 * closure it used to sit in, because it is a decision about registry *state* and
 * the state has three values. With the lookup out here, `unknown` can stop the
 * loop before `publish` is called at all — which is the property the test pins.
 *
 * @param {object} options
 * @param {readonly { name: string, version: string, tarball: string, why: string }[]} options.plan
 * @param {boolean} options.dryRun
 * @param {(line: string) => void} [options.sink]
 * @param {(spec: string) => import('../lib/registry.mjs').RegistryVersionAnswer} options.registryLookup
 * @param {(item: { spec: string, tarball: string }) => Promise<void> | void} options.publish
 * @param {(spec: string) => Promise<boolean>} options.verify
 * @returns {Promise<{ status: number, published: string[] }>}
 */
export async function runPublish({ plan, dryRun, sink = line => process.stdout.write(line), registryLookup, publish, verify }) {
  const published = []
  step('publishing', sink)
  for (const item of plan) {
    const spec = `${item.name}@${item.version}`
    const answer = registryLookup(spec)
    // Checked before anything else: an unanswerable lookup is not permission to
    // publish, and by the time npm refuses the duplicate the tag and the second
    // factor have already been spent on a version that may well exist.
    if (answer.state === 'unknown') throw unverified(spec, answer.failure)
    if (answer.state === 'published') {
      sink(`   ${spec} is already on npm, skipping\n`)
      continue
    }
    sink(`   publishing ${spec} (${item.why})\n`)
    await publish({ spec, tarball: item.tarball })
    published.push(spec)
  }
  if (dryRun) {
    sink('\ndry run: nothing was published\n')
    return { status: 0, published }
  }
  step('verifying every tarball is actually downloadable', sink)
  const failed = []
  for (const item of plan) {
    const spec = `${item.name}@${item.version}`
    // A version that was already on the registry was not published by this run,
    // so its tarball is not this run's to prove. It was also already verified by
    // whichever run did publish it — and a version that is genuinely broken
    // there cannot be fixed by bumping, which is what the failure message below
    // asks for.
    if (!published.includes(spec)) continue
    const ok = await verify(spec)
    sink(`   ${spec}: ${ok ? 'downloadable' : 'NOT DOWNLOADABLE'}\n`)
    if (!ok) failed.push(spec)
  }
  if (failed.length > 0) {
    // A version cannot be republished, so the only honest remedy is a bump.
    throw new Error(
      `published but not downloadable: ${failed.join(', ')}. `
      + 'A version cannot be republished; bump the version and run this again.',
    )
  }
  sink('\nall packages published and verified\n')
  return { status: 0, published }
}

/**
 * The whole release run, in the order an operator reads it.
 *
 * @param {readonly string[]} argv - arguments after the script path.
 * @returns {Promise<number>} process exit status.
 */
export async function main(argv) {
  const flags = readFlags(argv)
  const npm = npmInvocation()
  // Resolved once, before any build work: a missing token should fail in the first
  // second, not after a full `pnpm -r build`. A dry run publishes nothing, so it
  // needs no credential at all — the registry queries it makes are public reads.
  const token = flags.dryRun ? undefined : publishToken()
  const env = npmEnv(token)
  /** @type {(line: string) => void} */
  const sink = line => { process.stdout.write(line) }
  /** @type {(args: readonly string[]) => string} */
  const query = args => npmQuery(npm, env, [...args])

  step('checking the working tree can produce a release', sink)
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

  const pluginDir = join(repoRoot, 'packages', 'local-plugin')
  const agentDir = join(repoRoot, 'packages', 'remote-agent')
  const plugin = readManifest(pluginDir)
  const agent = readManifest(agentDir)

  // `--release` keeps the manifest version; a dev stamp would publish a
  // prerelease and never match the tag.
  if (!existsSync(join(pluginDir, 'lib', 'index.js'))) {
    throw new Error('lib/ is missing; run `pnpm build` first')
  }

  if (!flags.publishOnly) {
    step('building', sink)
    query(['--version'])
    // The same resolver the build scripts use: `pnpm` on PATH is a `.cmd` shim on
    // Windows, which child_process cannot start.
    const pnpm = pnpmInvocation()
    execFileSync(pnpm.command, [...pnpm.prefixArgs, '-r', 'build'], { cwd: repoRoot, stdio: 'inherit' })

    step('packing', sink)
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
  const agentTarballs = existsSync(join(pluginDir, 'assets'))
    ? readdirSync(join(pluginDir, 'assets')).filter(name => name.endsWith('.tgz')).map(name => join(pluginDir, 'assets', name))
    : []
  const plan = releasePlan({ plugin, agent }, { pluginTarball, agentTarballs })

  // A bypass-2FA token needs no code, so `--otp` is only used when one happens to
  // be supplied. This note exists because npm's own fallback is unhelpful: it opens
  // a browser tab and redacts the URL in its error output, which looks like a hang.
  const otp = oneTimePassword(flags, env)
  if (otp === undefined && !flags.dryRun) {
    sink('\nnote: publishing with the NPM_TOKEN as-is. If npm asks for a second factor,\n'
      + 'this token lacks "Allow bypass 2FA" — regenerate it with that option rather than\n'
      + 'trying to answer the prompt, which cannot be completed non-interactively.\n')
  }

  /** @type {(spec: string) => import('../lib/registry.mjs').RegistryVersionAnswer} */
  const lookup = spec => readRegistryVersion(query, spec)
  const { status } = await runPublish({
    plan,
    dryRun: flags.dryRun,
    sink,
    // The three-state lookup, in one place: `published` skips an idempotent
    // re-run, `absent` publishes, and `unknown` stops the release. The old
    // boolean here answered "not published" for a network blip, which is how a
    // run could reach `npm publish` for a version that already existed.
    registryLookup: lookup,
    publish: async ({ tarball }) => {
      npmInteractive(npm, envWithOtp(env, otp), publishArgs(tarball), flags.dryRun, sink)
    },
    verify: async spec => await tarballIsDownloadable(query, spec),
  })
  return status
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    // A thrown error used to reach the top level and leave Node's default
    // status 1, which is indistinguishable from an ordinary failed check. The
    // "the registry never answered" error carries its own status so a retry
    // wrapper can tell "run this again" from "find out what actually happened".
    process.stderr.write(`\n${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = exitCodeFor(error)
  }
}
