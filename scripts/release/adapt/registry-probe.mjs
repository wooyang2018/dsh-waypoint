/**
 * Registry checks and the throwaway-profile probe for adapting to a new DSH release.
 *
 * `adapt-dsh.mjs` orchestrates; this module owns the parts that talk to the
 * outside world — the npm registry, the GitHub release tag, and a temporary
 * profile installed from the target release. Keeping them apart from the CLI lets
 * the orchestrator stay a sequence of checks without a 500-line function mixing
 * subprocesses, filesystem reads and judgement.
 *
 * Every check appends an `Item` to the caller's list rather than returning a
 * value: one status shape (`ok`, `fail`, `unverified`, `needs-agent`, `info`) is
 * what `emit()` prints and what decides the exit code.
 *
 * @module scripts/release/adapt/registry-probe
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { npmInvocation, pnpmInvocation } from '../../lib/package-manager.mjs'
import { readManifest, repoRoot } from '../../lib/paths.mjs'
import { readRegistryVersion } from '../../lib/registry.mjs'
import {
  SIGNATURE_TABLES_BY_SERVICE,
  compareLibs,
  copyProblems,
  dshDevDependencies,
  expectedShapesForService,
  extractDeleteDesc,
  findInstalledPackages,
  parseDshCopy,
  parseRequiredMethods,
  parseSignatureTables,
  patchedTerminalMethods,
  rangeAdmits,
  readWorkspacePins,
  shapeMismatches,
  shapeUncoveredRequired,
  terminalFaceMethods,
  unmeasurableShapes,
  unpatchedTerminalMethods,
} from '../../lib/dsh-release.mjs'
import { checkVersions } from '../../lib/dsh-version.mjs'
import { capture } from '../../dev/capture-stock-shapes.mjs'

const npm = npmInvocation()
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

/**
 * Read the first useful lines of a command failure.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function errorText(error) {
  if (typeof error === 'object' && error !== null && 'stderr' in error) {
    const stderr = String(error.stderr).trim()
    if (stderr !== '') return stderr.split('\n').slice(0, 3).join(' / ')
  }
  return error instanceof Error ? error.message : String(error)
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
export function checkDistTags(items) {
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
 * Check that every DSH package pinned by workspace overrides exists at the target version.
 *
 * @param {Item[]} items
 * @param {string} version Target version.
 */
export function checkRegistryCompleteness(items, version) {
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
export function checkSupportRange(items, version) {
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
export async function checkReleaseTag(items, version) {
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
export async function runProbe(items, version, options) {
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
      const declaredServices = Object.keys(SIGNATURE_TABLES_BY_SERVICE)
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
