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
 * @module scripts/release/adapt-dsh
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { npmInvocation, pnpmInvocation } from '../lib/package-manager.mjs'
import { readManifest, repoRoot } from '../lib/paths.mjs'
import { readRegistryVersion } from '../lib/registry.mjs'
import {
  copyProblems,
  compareLibs,
  dshDevDependencies,
  escapeRegExp,
  expectedShapesForService,
  extractDeleteDesc,
  findInstalledPackages,
  isExactVersion,
  oldVersionLines,
  parseDshCopy,
  parseRequiredMethods,
  parseSignatureTables,
  patchedTerminalMethods,
  planDeclaredRewrites,
  lockfileProblems,
  rangeAdmits,
  readWorkspacePins,
  shapeMismatches,
  shapeUncoveredRequired,
  terminalFaceMethods,
  unmeasurableShapes,
  unpatchedTerminalMethods,
} from '../lib/dsh-release.mjs'
import { checkVersions } from '../lib/dsh-version.mjs'
import { capture } from '../dev/capture-stock-shapes.mjs'

const npm = npmInvocation()
const pnpm = pnpmInvocation()

/** @typedef {'ok' | 'fail' | 'unverified' | 'needs-agent' | 'info'} ItemStatus */
/** @typedef {{ id: string, status: ItemStatus, detail: string }} Item */

/** @returns {never} */
function usage() {
  process.stderr.write(
    'Usage:\n'
    + '  node scripts/release/adapt-dsh.mjs check <version> [--json] [--probe] [--plugin-tarball <tgz>] [--compare-libs] [--keep]\n'
    + '  node scripts/release/adapt-dsh.mjs bump <version> [--dry-run] [--json]\n',
  )
  process.exit(2)
}

/**
 * @param {Item[]} items
 * @param {Item} item
 */
function add(items, item) {
  items.push(item)
}

/**
 * Run one npm view and classify its three states.
 *
 * @param {string} spec `name@version`.
 * @returns {{ state: 'published', version: string } | { state: 'absent' } | { state: 'unknown', failure: string }}
 */
function registryVersion(spec) {
  const query = (/** @type {readonly string[]} */ args) => execFileSync(
    npm.command,
    [...npm.prefixArgs, ...args],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return readRegistryVersion(query, spec)
}

/**
 * Read npm dist-tags, reporting an unreadable answer as a failure.
 *
 * @param {Item[]} items
 */
function checkDistTags(items) {
  try {
    const out = execFileSync(npm.command, [...npm.prefixArgs, 'view', '@deepseek-ai/dsh', 'dist-tags', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const parsed = JSON.parse(out)
    const tags = Object.entries(parsed).map(([tag, version]) => `${tag}=${String(version)}`).join(', ')
    add(items, { id: 'npm.dist-tags', status: 'info', detail: `@deepseek-ai/dsh dist-tags: ${tags}` })
  } catch (error) {
    add(items, { id: 'npm.dist-tags', status: 'unverified', detail: `could not read dist-tags: ${errorText(error)}` })
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  if (typeof error === 'object' && error !== null && 'stderr' in error) {
    const stderr = String(error.stderr).trim()
    if (stderr !== '') return stderr.split('\n').slice(0, 3).join(' / ')
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * Check that every DSH package pinned by workspace overrides exists at the target version.
 *
 * @param {Item[]} items
 * @param {string} version Target version.
 */
function checkRegistryCompleteness(items, version) {
  const text = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')
  const pins = readWorkspacePins(text)
  for (const problem of pins.problems) add(items, { id: 'workspace.pins', status: 'fail', detail: problem })
  const names = Object.keys(pins.overrides).sort()
  if (names.length === 0) return
  /** @type {string[]} */
  const missing = []
  /** @type {string[]} */
  const unknown = []
  for (const name of names) {
    const answer = registryVersion(`${name}@${version}`)
    if (answer.state === 'absent') missing.push(name)
    else if (answer.state === 'unknown') unknown.push(`${name}: ${answer.failure}`)
  }
  if (missing.length > 0) {
    add(items, { id: 'npm.complete', status: 'fail', detail: `${String(missing.length)} package(s) missing at ${version}: ${missing.join(', ')}` })
  } else if (unknown.length > 0) {
    add(items, { id: 'npm.complete', status: 'unverified', detail: `could not verify ${unknown.join('; ')}` })
  } else {
    add(items, { id: 'npm.complete', status: 'ok', detail: `all ${String(names.length)} override packages exist at ${version}` })
  }
}

/**
 * Check the support ranges declared by both published packages.
 *
 * @param {Item[]} items
 * @param {string} version Target version.
 */
function checkSupportRange(items, version) {
  for (const dir of ['local-plugin', 'remote-agent']) {
    const manifest = readManifest(join(repoRoot, 'packages', dir))
    const range = String(manifest.engines?.dsh ?? '')
    const verdict = rangeAdmits(range, version)
    if (!verdict.supported) {
      add(items, { id: `support.${dir}`, status: 'fail', detail: `cannot evaluate engines.dsh range ${JSON.stringify(range)}; an agent must decide the new range` })
    } else if (!verdict.admitted) {
      add(items, {
        id: `support.${dir}`,
        status: 'needs-agent',
        detail: `engines.dsh ${range} does not admit ${version}; update the range and peer-range.test.ts together before bumping`,
      })
    } else {
      add(items, { id: `support.${dir}`, status: 'ok', detail: `engines.dsh ${range} admits ${version}` })
    }
  }
}

/**
 * Check that the GitHub release tag answers 200.
 *
 * @param {Item[]} items
 * @param {string} version Target version.
 */
async function checkReleaseTag(items, version) {
  const tag = `dsh-v${version}`
  const url = `https://github.com/deepseek-ai/deepseek-harness/releases/tag/${tag}`
  try {
    const response = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(15_000), redirect: 'follow' })
    if (response.status === 200) add(items, { id: 'github.release-tag', status: 'ok', detail: `${url} -> 200` })
    else add(items, { id: 'github.release-tag', status: 'fail', detail: `${url} -> HTTP ${String(response.status)}` })
  } catch (error) {
    add(items, { id: 'github.release-tag', status: 'unverified', detail: `could not fetch ${url}: ${errorText(error)}` })
  }
}

/**
 * Preview the declared-site and pin rewrites for a baseline move.
 *
 * @param {Item[]} items
 * @param {string} oldVersion
 * @param {string} newVersion
 * @param {boolean} detailed
 * @returns {Record<string, string>} Every file the bump would rewrite.
 */
function planRewrites(items, oldVersion, newVersion, detailed) {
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
      detail: `${detailed ? 'would rewrite' : 'would rewrite'} ${String(list.length)} file(s): ${list.join(', ')}`,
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
 * Read a package file inside a probe's dependency tree.
 *
 * @param {Record<string, string>} installed Installed package name to directory.
 * @param {string} packageName Package name (without scope).
 * @param {string} relativePath File inside that package.
 * @returns {string | undefined} Contents, or undefined when the package is absent.
 */
function readProbePackageFile(installed, packageName, relativePath) {
  const root = installed[`@deepseek-ai/${packageName}`]
  if (root === undefined) return undefined
  const path = join(root, relativePath)
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

/**
 * Create a throwaway profile-shaped directory and install the DSH runtime into it.
 *
 * @param {string} version Version to install.
 * @param {string} dir Directory to populate.
 * @param {readonly string[]} extraPackages Pinned DSH packages to install beside the runtime.
 * @returns {{ ok: boolean, detail: string }}
 */
function installProbeRuntime(version, dir, extraPackages) {
  mkdirSync(dir, { recursive: true })
  /** @type {Record<string, string>} */
  const dependencies = { '@deepseek-ai/dsh': version }
  for (const name of extraPackages) dependencies[name] = version
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'profile', private: true, dependencies }, null, 2)}\n`)
  writeFileSync(
    join(dir, 'pnpm-workspace.yaml'),
    'autoInstallPeers: false\nnodeLinker: hoisted\ndangerouslyAllowAllBuilds: true\n',
  )
  const result = spawnSync(pnpm.command, [...pnpm.prefixArgs, 'install', '--no-frozen-lockfile'], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 300_000,
    windowsHide: true,
  })
  if (result.status !== 0) {
    return { ok: false, detail: `pnpm install for @deepseek-ai/dsh@${version} exited ${String(result.status)}: ${(result.stderr || result.stdout || '').trim().slice(-800)}` }
  }
  return { ok: true, detail: `installed @deepseek-ai/dsh@${version} plus ${String(extraPackages.length)} pinned package(s) in throwaway profile` }
}

/**
 * Run the opt-in probe against a throwaway profile.
 *
 * @param {Item[]} items
 * @param {string} version Target version.
 * @param {{ pluginTarball?: string, compareLibs: boolean, keep: boolean }} options
 */
async function runProbe(items, version, options) {
  const scratch = mkdtempSync(join(tmpdir(), 'dshwp-adapt-'))
  process.stderr.write(`probe directory: ${scratch}\n`)
  try {
    const freshDir = join(scratch, 'new')
    const workspacePins = readWorkspacePins(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'))
    const probePackagesToInstall = new Set(Object.keys(workspacePins.overrides))
    for (const manifestPath of ['package.json', join('packages', 'local-plugin', 'package.json'), join('packages', 'remote-agent', 'package.json')]) {
      for (const name of Object.keys(dshDevDependencies(readFileSync(join(repoRoot, manifestPath), 'utf8')))) {
        probePackagesToInstall.add(name)
      }
    }
    const installed = installProbeRuntime(version, freshDir, [...probePackagesToInstall])
    if (!installed.ok) {
      add(items, { id: 'probe.runtime', status: 'fail', detail: installed.detail })
      return
    }
    add(items, { id: 'probe.runtime', status: 'ok', detail: installed.detail })
    const probePackages = findInstalledPackages(freshDir)

    if (options.pluginTarball !== undefined) {
      const pluginInstall = spawnSync(pnpm.command, [...pnpm.prefixArgs, 'add', options.pluginTarball], {
        cwd: freshDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 300_000,
        windowsHide: true,
      })
      if (pluginInstall.status !== 0) {
        add(items, {
          id: 'probe.plugin-install',
          status: 'fail',
          detail: `pnpm add ${options.pluginTarball} exited ${String(pluginInstall.status)}: ${(pluginInstall.stderr || pluginInstall.stdout || '').trim().slice(-800)}`,
        })
      } else {
        add(items, { id: 'probe.plugin-install', status: 'ok', detail: `plugin tarball ${options.pluginTarball} installed beside the runtime` })
      }
    }

    // Copy fragments: DSH's source dictionary is the authority the test pins against.
    const locales = readProbePackageFile(probePackages, 'dsh-client-ui-workspace', 'src/client/locales.ts')
    if (locales === undefined) {
      add(items, { id: 'probe.copy', status: 'unverified', detail: 'dsh-client-ui-workspace/src/client/locales.ts is not present in the probe tree' })
    } else {
      const localSource = readFileSync(join(repoRoot, 'packages', 'local-plugin', 'src', 'client', 'workspace-delete-copy.ts'), 'utf8')
      const copy = parseDshCopy(localSource)
      if (copy.en === undefined || copy.zh === undefined) {
        add(items, { id: 'probe.copy', status: 'fail', detail: 'could not parse DSH_COPY from workspace-delete-copy.ts' })
      } else {
        const descriptions = {
          en: extractDeleteDesc(locales, 'en'),
          zh: extractDeleteDesc(locales, 'zh'),
        }
        const problems = copyProblems(/** @type {{ en: { claim: string }, zh: { claim: string } }} */ (copy), descriptions)
        if (problems.length === 0) {
          add(items, { id: 'probe.copy', status: 'ok', detail: 'both delete.desc claims and the quoted-name assumption still match' })
        } else {
          add(items, { id: 'probe.copy', status: 'needs-agent', detail: `${problems.join('; ')} — decide how DSH_COPY and its test should change` })
        }
      }
    }

    // Terminal Remote face versus the patched list.
    const typert = readProbePackageFile(probePackages, 'dsh-api-terminal-controller', 'lib/typert.host.js')
    if (typert === undefined) {
      add(items, { id: 'probe.terminal-face', status: 'unverified', detail: 'terminal controller typert module is not present in the probe tree' })
    } else {
      const source = readFileSync(join(repoRoot, 'packages', 'local-plugin', 'src', 'remote', 'terminal-controller.ts'), 'utf8')
      const face = terminalFaceMethods(typert)
      const patched = patchedTerminalMethods(source)
      const unpatched = unpatchedTerminalMethods(face, patched)
      if (face.length === 0) {
        add(items, { id: 'probe.terminal-face', status: 'fail', detail: 'could not read terminalController members from the target typert module' })
      } else if (unpatched.length > 0) {
        add(items, {
          id: 'probe.terminal-face',
          status: 'needs-agent',
          detail: `target terminal face has unpatched method(s): ${unpatched.join(', ')}; decide whether each can be routed remotely`,
        })
      } else {
        add(items, { id: 'probe.terminal-face', status: 'ok', detail: `all ${String(face.length)} terminal face method(s) are in PATCHED_TERMINAL_METHODS` })
      }
    }

    // Declared stock shapes against the target runtime's own prototypes.
    const contractSource = readFileSync(join(repoRoot, 'packages', 'local-plugin', 'src', 'remote', 'patch-contract.ts'), 'utf8')
    const tables = parseSignatureTables(contractSource)
    const unmeasurable = unmeasurableShapes(contractSource)
    const uncoveredRequired = shapeUncoveredRequired(parseRequiredMethods(contractSource), tables)
    if (uncoveredRequired.length > 0) {
      add(items, {
        id: 'probe.required-shapes',
        status: 'info',
        detail: 'required method(s) are name-checked only (no declared stock shape): '
          + uncoveredRequired.map(entry => `${entry.constant} (${entry.methods.join(', ')})`).join('; '),
      })
    }
    /** @type {Awaited<ReturnType<typeof capture>>} */
    let captured = []
    try {
      captured = await capture(version, probePackages)
    } catch (error) {
      add(items, { id: 'probe.stock-shapes', status: 'unverified', detail: `could not capture target stock shapes: ${errorText(error)}` })
    }
    if (captured.length > 0) {
      const capturedServices = new Set(captured.map(entry => entry.service))
      const uncovered = new Set()
      for (const entry of captured) {
        if (entry.service === 'userApproval' && capturedServices.has('approval')) continue
        const service = entry.service === 'userApproval' ? 'approval' : entry.service
        const { expected, missingTables } = expectedShapesForService(tables, service)
        if (missingTables.length > 0) {
          if (unmeasurable[service] === undefined && service !== 'subprocess' && service !== 'fs' && service !== 'sandbox' && service !== 'workingDirectory' && service !== 'workspaceChanges') {
            uncovered.add(`${service} (${missingTables.join(', ')})`)
          }
          continue
        }
        if (unmeasurable[service] !== undefined) continue
        if (Object.keys(expected).length === 0) {
          add(items, { id: `probe.shapes.${service}`, status: 'info', detail: 'no declared stock shape table; name-checked only' })
          continue
        }
        const problems = shapeMismatches(expected, entry.shapes)
        if (problems.length > 0) {
          add(items, { id: `probe.shapes.${service}`, status: 'needs-agent', detail: `${problems.join('; ')} — update the declared shape or the adapter` })
        } else if (Object.keys(expected).length > 0) {
          add(items, { id: `probe.shapes.${service}`, status: 'ok', detail: `${String(Object.keys(expected).length)} declared method shape(s) match` })
        }
      }
      const declaredServices = Object.keys((await import('../lib/dsh-release.mjs')).SIGNATURE_TABLES_BY_SERVICE)
      const notCaptured = declaredServices.filter(service => !capturedServices.has(service) && !(service === 'approval' && capturedServices.has('userApproval')))
      if (uncovered.size > 0) {
        add(items, { id: 'probe.stock-shapes-uncovered', status: 'info', detail: `captured services with no declared signature table: ${[...uncovered].join(', ')}` })
      }
      if (notCaptured.length > 0) {
        add(items, {
          id: 'probe.stock-shapes-not-captured',
          status: 'info',
          detail: `declared services with no capture entry (name-checked by runtime, not shape-checked here): ${notCaptured.join(', ')}`,
        })
      }
      const unmeasurableNames = Object.keys(unmeasurable)
      if (unmeasurableNames.length > 0) {
        add(items, { id: 'probe.stock-shapes-unmeasurable', status: 'info', detail: `declared unmeasurable: ${unmeasurableNames.join(', ')}` })
      }
    }

    if (options.compareLibs) {
      const oldDir = join(scratch, 'old')
      const oldVersion = checkVersions().target
      if (oldVersion === undefined) {
        add(items, { id: 'probe.libs', status: 'fail', detail: 'could not read the current DSH_TARGET for comparison' })
      } else {
        const oldInstall = installProbeRuntime(oldVersion, oldDir, [...probePackagesToInstall])
        if (!oldInstall.ok) {
          add(items, { id: 'probe.libs', status: 'fail', detail: oldInstall.detail })
        } else {
          const result = compareLibs(join(oldDir, 'node_modules', '@deepseek-ai'), join(freshDir, 'node_modules', '@deepseek-ai'))
          add(items, {
            id: 'probe.libs',
            status: result.differing.length === 0 && result.missingInNew.length === 0 ? 'info' : 'info',
            detail: `differing lib/: ${result.differing.join(', ') || '(none)'}`
              + `; missing in new: ${result.missingInNew.join(', ') || '(none)'}`
              + `; new only: ${result.missingInOld.join(', ') || '(none)'}`,
          })
        }
      }
    }
  } finally {
    if (options.keep) process.stderr.write(`probe kept at ${scratch}\n`)
    else rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * `check` subcommand.
 *
 * @param {string} version
 * @param {{ json: boolean, probe: boolean, pluginTarball?: string, compareLibs: boolean, keep: boolean }} options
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
      planRewrites(items, current.target, version, true)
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

  const files = planRewrites(items, current.target, version, options.dryRun)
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
    if (flag === '--plugin-tarball') {
      const value = rest[index + 1]
      if (value === undefined) usage()
      flags['plugin-tarball'] = value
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
      ...typeof flags['plugin-tarball'] === 'string' ? { pluginTarball: flags['plugin-tarball'] } : {},
    })
  }
  return runBump(/** @type {string} */ (version), { dryRun: flags['dry-run'] === true, json })
}

const code = await main()
process.exitCode = code

export { escapeRegExp, dshDevDependencies, oldVersionLines }
