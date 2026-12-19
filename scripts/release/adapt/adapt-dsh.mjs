/**
 * Adapt the repository to a new DSH release, separating mechanical moves from judgement.
 *
 * `check` answers what can be decided mechanically: whether every pinned DSH
 * package exists on the registry, whether the support range admits the version,
 * which declared version sites a bump would rewrite, whether the GitHub release
 * tag answers, and — with `--probe` — whether a temporary real profile can hold
 * the runtime plus our plugin bundle and whether the copy, terminal face and
 * declared stock shapes still agree with that runtime. It is read-only against
 * the checkout and never touches an operator's DSH profile.
 *
 * `bump` performs only the mechanical baseline move: declared version sites,
 * workspace overrides, and DSH devDependencies; then it regenerates the lockfile
 * and re-runs the version gate. It does not edit source, tests, peer ranges,
 * copy tables or method lists.
 *
 * Exit codes: 0 no blocker, 1 deterministic failure or a change an agent must
 * make, 2 unable to verify or usage error.
 *
 * @module scripts/release/adapt/adapt-dsh
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pnpmInvocation } from '../../lib/package-manager.mjs'
import { repoRoot } from '../../lib/paths.mjs'
import { isExactVersion, lockfileProblems, planDeclaredRewrites } from '../../lib/dsh-release.mjs'
import { checkVersions } from '../../lib/dsh-version.mjs'
import {
  checkDistTags,
  checkRegistryCompleteness,
  checkReleaseTag,
  checkSupportRange,
  errorText,
  runProbe,
} from './registry-probe.mjs'

const pnpm = pnpmInvocation()

/** @typedef {'ok' | 'fail' | 'unverified' | 'needs-agent' | 'info'} ItemStatus */
/** @typedef {{ id: string, status: ItemStatus, detail: string }} Item */

/**
 * Append one item to the check list.
 *
 * @param {Item[]} items
 * @param {Item} item
 */
function add(items, item) {
  items.push(item)
}

/** @returns {never} */
function usage() {
  process.stderr.write(
    'Usage:\n'
    + '  node scripts/release/adapt/adapt-dsh.mjs check <version> [--json] [--probe] [--plugin-tarball <tgz>] [--compare-libs [--compare-from <version>]] [--keep]\n'
    + '  node scripts/release/adapt/adapt-dsh.mjs bump <version> [--dry-run] [--json]\n',
  )
  process.exit(2)
}

/**
 * Preview the declared-site and pin rewrites for a baseline move.
 *
 * @param {Item[]} items
 * @param {string} oldVersion
 * @param {string} newVersion
 * @returns {Record<string, string>} Every file the bump would rewrite.
 */
function planRewrites(items, oldVersion, newVersion) {
  const { files, problems } = planDeclaredRewrites({
    oldVersion,
    newVersion,
    read: path => {
      try {
        return readFileSync(join(repoRoot, path), 'utf8')
      } catch {
        return undefined
      }
    },
  })
  for (const problem of problems) add(items, { id: 'sites.rewrite', status: 'fail', detail: problem })

  const list = Object.keys(files).sort()
  if (list.length > 0) {
    add(items, {
      id: 'sites.rewrite-plan',
      status: 'info',
      detail: `would rewrite ${String(list.length)} file(s): ${list.join(', ')}`,
    })
  }
  return files
}

/**
 * List tracked files that still name the old version after the mechanical move.
 *
 * @param {Item[]} items
 * @param {string} oldVersion
 */
function reportOldVersionResiduals(items, oldVersion) {
  let out = ''
  try {
    out = execFileSync('git', ['grep', '-n', '-I', '-F', oldVersion], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    out = ''
  }
  const lines = out.split('\n').filter(line => line.trim() !== '')
  const byFile = new Map()
  for (const line of lines) {
    const path = line.split(':')[0] ?? ''
    byFile.set(path, (byFile.get(path) ?? 0) + 1)
  }
  const entries = [...byFile.entries()]
  const shown = entries.slice(0, 30).map(([path, count]) => `${path} (${String(count)})`).join(', ')
  const more = entries.length > 30 ? `; … and ${String(entries.length - 30)} more file(s)` : ''
  add(items, {
    id: 'old-version.residuals',
    status: 'info',
    detail: lines.length === 0
      ? `no tracked file mentions ${oldVersion}`
      : `${String(lines.length)} line(s) across ${String(entries.length)} file(s) still mention ${oldVersion}; review (expected: tests and history) — ${shown}${more}`,
  })
}

/**
 * `check` subcommand.
 *
 * @param {string} version
 * @param {{ json: boolean, probe: boolean, pluginTarball?: string, compareLibs: boolean, compareFrom?: string, keep: boolean }} options
 * @returns {Promise<number>}
 */
async function runCheck(version, options) {
  /** @type {Item[]} */
  const items = []
  if (!isExactVersion(version)) {
    add(items, { id: 'version', status: 'fail', detail: `${JSON.stringify(version)} is not an exact semver version` })
    return emit(items, `check ${version}`, options.json)
  }
  const current = checkVersions()
  if (current.problems.length > 0) {
    add(items, { id: 'current-tree', status: 'fail', detail: `current baseline has ${String(current.problems.length)} version-site problem(s); fix before adapting` })
  } else {
    add(items, { id: 'current-tree', status: 'ok', detail: `current target ${String(current.target)} across ${String(current.checked)} site(s)` })
  }
  checkDistTags(items)
  checkRegistryCompleteness(items, version)
  checkSupportRange(items, version)
  await checkReleaseTag(items, version)
  if (current.target !== undefined) {
    if (current.target === version) {
      add(items, { id: 'sites.rewrite-plan', status: 'info', detail: `current target is already ${version}; no site rewrite planned` })
    } else {
      planRewrites(items, current.target, version)
    }
    reportOldVersionResiduals(items, current.target)
  }
  if (options.probe) await runProbe(items, version, options)
  return emit(items, `check ${version}`, options.json)
}

/**
 * Print the items in human or JSON form and return the exit code.
 *
 * @param {Item[]} items
 * @param {string} title
 * @param {boolean} json
 * @returns {number}
 */
function emit(items, title, json) {
  const status = exitStatus(items)
  if (json) {
    process.stdout.write(`${JSON.stringify({ title, exitCode: status, items }, null, 2)}\n`)
    return status
  }
  const icons = { ok: 'ok  ', fail: 'FAIL', unverified: 'UNKN', 'needs-agent': 'AGNT', info: 'info' }
  process.stdout.write(`${title}\n`)
  for (const item of items) process.stdout.write(`${icons[item.status]}  ${item.id}: ${item.detail}\n`)
  process.stdout.write(
    status === 0
      ? '\nno mechanical blocker\n'
      : status === 1
        ? '\ndeterministic failure or agent action required\n'
        : '\nsome checks could not be verified; do not treat this as passing\n',
  )
  return status
}

/**
 * @param {readonly Item[]} items
 * @returns {number}
 */
function exitStatus(items) {
  if (items.some(item => item.status === 'fail' || item.status === 'needs-agent')) return 1
  if (items.some(item => item.status === 'unverified')) return 2
  return 0
}

/**
 * `bump` subcommand.
 *
 * @param {string} version
 * @param {{ dryRun: boolean, json: boolean }} options
 * @returns {Promise<number>}
 */
async function runBump(version, options) {
  /** @type {Item[]} */
  const items = []
  if (!isExactVersion(version)) {
    add(items, { id: 'version', status: 'fail', detail: `${JSON.stringify(version)} is not an exact semver version` })
    return emit(items, `bump ${version}`, options.json)
  }
  const current = checkVersions()
  if (current.target === undefined || current.problems.length > 0) {
    add(items, { id: 'current-tree', status: 'fail', detail: 'the current version sites do not agree; fix check-dsh-version before bumping' })
    return emit(items, `bump ${version}`, options.json)
  }
  if (current.target === version) {
    add(items, { id: 'version', status: 'fail', detail: `already on ${version}` })
    return emit(items, `bump ${version}`, options.json)
  }
  checkRegistryCompleteness(items, version)
  checkSupportRange(items, version)
  if (exitStatus(items) !== 0) return emit(items, `bump ${version}`, options.json)

  const files = planRewrites(items, current.target, version)
  if (exitStatus(items) !== 0) return emit(items, `bump ${version}`, options.json)

  const paths = Object.keys(files).sort()
  if (options.dryRun) {
    add(items, { id: 'bump.dry-run', status: 'info', detail: `dry run: ${String(paths.length)} file(s) would change; pnpm-lock.yaml would be deleted and regenerated` })
    return emit(items, `bump ${version}`, options.json)
  }

  // Refuse to write over a file with uncommitted changes: an agent's or another
  // session's work in this worktree is not ours to overwrite.
  const dirty = gitDirty([...paths, 'pnpm-lock.yaml'])
  if (dirty.length > 0) {
    add(items, { id: 'bump.dirty', status: 'fail', detail: `refusing to overwrite uncommitted file(s): ${dirty.join(', ')}` })
    return emit(items, `bump ${version}`, options.json)
  }

  const written = []
  for (const path of paths) {
    writeFileSync(join(repoRoot, path), /** @type {string} */ (files[path]))
    written.push(path)
  }
  add(items, { id: 'bump.written', status: 'ok', detail: `rewrote ${String(written.length)} file(s): ${written.join(', ')}` })

  const lockPath = join(repoRoot, 'pnpm-lock.yaml')
  if (existsSync(lockPath)) rmSync(lockPath)
  const install = spawnSync(pnpm.command, [...pnpm.prefixArgs, 'install', '--no-frozen-lockfile'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 600_000,
    windowsHide: true,
  })
  if (install.status !== 0) {
    add(items, {
      id: 'bump.lockfile',
      status: 'fail',
      detail: `pnpm install exited ${String(install.status)}; files were rewritten but the lockfile may be incomplete: ${(install.stderr || install.stdout || '').trim().slice(-800)}`,
    })
    return emit(items, `bump ${version}`, options.json)
  }
  const lockText = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : ''
  const lockProblems = lockfileProblems(lockText, current.target, version)
  if (lockProblems.length > 0) {
    add(items, { id: 'bump.lockfile', status: 'fail', detail: lockProblems.join('; ') })
  } else {
    add(items, { id: 'bump.lockfile', status: 'ok', detail: `lockfile has ${version} and none of ${current.target}` })
  }
  try {
    const require = createRequire(join(repoRoot, 'packages', 'local-plugin', 'package.json'))
    const resolved = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh-session/package.json'), 'utf8')).version
    if (resolved !== version) {
      add(items, { id: 'bump.resolved', status: 'fail', detail: `@deepseek-ai/dsh-session resolves to ${String(resolved)}, expected ${version}` })
    } else {
      add(items, { id: 'bump.resolved', status: 'ok', detail: `@deepseek-ai/dsh-session resolves to ${version}` })
    }
  } catch (error) {
    add(items, { id: 'bump.resolved', status: 'unverified', detail: `could not resolve @deepseek-ai/dsh-session: ${errorText(error)}` })
  }
  const gate = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'check', 'check-dsh-version.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (gate.status !== 0) {
    add(items, { id: 'bump.gate', status: 'fail', detail: `check-dsh-version failed: ${(gate.stderr || gate.stdout || '').trim().slice(-800)}` })
  } else {
    add(items, { id: 'bump.gate', status: 'ok', detail: (gate.stdout || '').trim() })
  }
  reportOldVersionResiduals(items, current.target)
  add(items, {
    id: 'bump.next',
    status: 'info',
    detail: 'next: pnpm build, pnpm typecheck, pnpm test; fix tests and adapters that name the old release; review residuals and CHANGELOG',
  })
  return emit(items, `bump ${version}`, options.json)
}

/**
 * Which of these paths have uncommitted changes.
 *
 * @param {readonly string[]} paths Repo-relative paths.
 * @returns {string[]} Dirty paths, empty when all are clean or untracked.
 */
function gitDirty(paths) {
  const result = spawnSync('git', ['status', '--porcelain', '--', ...paths], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.status !== 0) return []
  return result.stdout.split(/\r?\n/u).filter(line => line.trim() !== '').map(line => line.slice(3).trim())
}

/** Parse argv into a command, version and flags. */
function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  const version = argv[1]
  if ((command !== 'check' && command !== 'bump') || version === undefined || version.startsWith('--')) usage()
  /** @type {string[]} */
  const rest = argv.slice(2)
  /** @type {Record<string, string | boolean>} */
  const flags = {}
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index] ?? ''
    if (!flag.startsWith('--')) usage()
    if (flag === '--plugin-tarball' || flag === '--compare-from') {
      const value = rest[index + 1]
      if (value === undefined) usage()
      if (flag === '--plugin-tarball') flags['plugin-tarball'] = value
      else flags['compare-from'] = value
      index += 1
      continue
    }
    flags[flag.slice(2)] = true
  }
  const json = flags.json === true
  if (command === 'check') {
    return runCheck(/** @type {string} */ (version), {
      json,
      probe: flags.probe === true,
      keep: flags.keep === true,
      compareLibs: flags['compare-libs'] === true,
      ...typeof flags['compare-from'] === 'string' ? { compareFrom: flags['compare-from'] } : {},
      ...typeof flags['plugin-tarball'] === 'string' ? { pluginTarball: flags['plugin-tarball'] } : {},
    })
  }
  return runBump(/** @type {string} */ (version), { dryRun: flags['dry-run'] === true, json })
}

const code = await main()
process.exitCode = code
