/**
 * Pure decisions for adapting the repository to a new DSH release.
 *
 * The CLI in `scripts/release/adapt/adapt-dsh.mjs` orchestrates network, temporary
 * profiles and writes; everything here is computable from text so it can be
 * tested without a registry or a real host. The functions deliberately do not
 * guess at policy: a mismatch in a copy string, a support range or a stock
 * method shape is reported for an agent to resolve, never silently rewritten.
 *
 * @module scripts/lib/dsh-release
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { VERSION, planSiteRewrites } from './dsh-version.mjs'

const SEMVER_EXACT = new RegExp(`^${VERSION}$`, 'u')
const DSH_PACKAGE = /^@deepseek-ai\/dsh-[a-z0-9-]+$/u

/**
 * Whether a string is an exact semver, prerelease included.
 *
 * @param {string} value Candidate.
 * @returns {boolean} True for X.Y.Z or X.Y.Z-prerelease.
 */
export function isExactVersion(value) {
  return SEMVER_EXACT.test(value)
}

/**
 * Escape a literal for use inside a regular expression.
 *
 * @param {string} value Literal text.
 * @returns {string} Escaped text.
 */
export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Read the DSH package names and pinned versions out of `pnpm-workspace.yaml`.
 *
 * The workspace file is simple YAML with two lists that matter here. A full YAML
 * parser would be a new dependency for a shape this repository controls; the
 * line-oriented reader keeps comments and formatting out of the way and reports
 * anything that does not look like an override.
 *
 * @param {string} text Contents of `pnpm-workspace.yaml`.
 * @returns {{ overrides: Record<string, string>, minimumReleaseAgeExclude: string[], problems: string[] }}
 */
export function readWorkspacePins(text) {
  /** @type {Record<string, string>} */
  const overrides = {}
  /** @type {string[]} */
  const minimumReleaseAgeExclude = []
  /** @type {string[]} */
  const problems = []
  let section = ''
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const top = /^([A-Za-z][A-Za-z0-9]*):\s*/u.exec(line)
    if (top !== null) {
      section = top[1] ?? ''
      continue
    }
    if (section === 'minimumReleaseAgeExclude') {
      const entry = /^\s*-\s*(['"]?)([^'"]+)\1\s*$/u.exec(line)
      if (entry === null) continue
      minimumReleaseAgeExclude.push(entry[2] ?? '')
      continue
    }
    if (section === 'overrides') {
      const entry = /^\s*(['"]?)(@deepseek-ai\/dsh-[a-z0-9-]+)\1:\s*([^\s#]+)\s*$/u.exec(line)
      if (entry === null) continue
      if (!isExactVersion(entry[3] ?? '')) {
        problems.push(`pnpm-workspace.yaml:${String(index + 1)}: override ${entry[2]} has a non-exact value ${entry[3]}`)
        continue
      }
      overrides[entry[2] ?? ''] = entry[3] ?? ''
    }
  }
  if (Object.keys(overrides).length === 0) problems.push('pnpm-workspace.yaml has no @deepseek-ai/dsh-* overrides')
  return { overrides, minimumReleaseAgeExclude, problems }
}

/**
 * Move the DSH versions in `pnpm-workspace.yaml` without changing its membership.
 *
 * `overrides` is the set of packages this workspace resolves; `minimumReleaseAgeExclude`
 * repeats the same packages with `@version`. Cordis is deliberately not a DSH
 * package and is never touched. The rewrite is in place; a member whose version
 * is not the expected old target is reported rather than guessed at.
 *
 * @param {string} text Contents of `pnpm-workspace.yaml`.
 * @param {string} oldVersion Version the file currently pins.
 * @param {string} newVersion Version to write.
 * @returns {{ text: string, changed: number, problems: string[] }}
 */
export function planWorkspaceRewrite(text, oldVersion, newVersion) {
  /** @type {string[]} */
  const problems = []
  /** @type {string[]} */
  const lines = text.split(/\r?\n/u)
  let section = ''
  let changed = 0
  const rewritten = lines.map((line, index) => {
    const top = /^([A-Za-z][A-Za-z0-9]*):\s*/u.exec(line)
    if (top !== null) {
      section = top[1] ?? ''
      return line
    }
    if (section === 'minimumReleaseAgeExclude') {
      const entry = /^(\s*-\s*)(['"]?)(@deepseek-ai\/dsh-[a-z0-9-]+)@([^'"]+)(\2)\s*$/u.exec(line)
      if (entry === null) return line
      if (entry[4] !== oldVersion) {
        problems.push(`pnpm-workspace.yaml:${String(index + 1)}: ${entry[3]} pins ${entry[4]}, expected ${oldVersion}`)
        return line
      }
      changed += 1
      return `${entry[1]}${entry[2]}${entry[3]}@${newVersion}${entry[5]}`
    }
    if (section === 'overrides') {
      const entry = /^(\s*)(['"]?)(@deepseek-ai\/dsh-[a-z0-9-]+)\2:\s*([^\s#]+)(\s*)$/u.exec(line)
      if (entry === null) return line
      if (entry[4] !== oldVersion) {
        problems.push(`pnpm-workspace.yaml:${String(index + 1)}: override ${entry[3]} is ${entry[4]}, expected ${oldVersion}`)
        return line
      }
      changed += 1
      return `${entry[1]}${entry[2]}${entry[3]}${entry[2]}: ${newVersion}${entry[5]}`
    }
    return line
  })
  return { text: rewritten.join(text.includes('\r\n') ? '\r\n' : '\n'), changed, problems }
}

/**
 * Move DSH devDependency pins in one package manifest, preserving formatting.
 *
 * Only keys whose current value is exactly the old target are rewritten; a DSH
 * devDependency on another version is reported so a partial bump is visible.
 *
 * @param {string} text `package.json` contents.
 * @param {string} oldVersion Version the manifest currently pins.
 * @param {string} newVersion Version to write.
 * @returns {{ text: string, changed: number, problems: string[] }}
 */
export function planManifestRewrite(text, oldVersion, newVersion) {
  /** @type {string[]} */
  const problems = []
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch {
    return { text, changed: 0, problems: ['not valid JSON'] }
  }
  /** @type {Record<string, unknown>} */
  const dev = manifest?.devDependencies ?? {}
  let result = text
  let changed = 0
  for (const [name, value] of Object.entries(dev)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    if (typeof value !== 'string') continue
    if (value !== oldVersion) {
      problems.push(`${name} is ${value}, expected ${oldVersion}`)
      continue
    }
    const pattern = new RegExp(`("${escapeRegExp(name)}"\\s*:\\s*")${escapeRegExp(oldVersion)}(")`, 'gu')
    if (!pattern.test(result)) {
      problems.push(`${name} was not found as a quoted string in the manifest`)
      continue
    }
    result = result.replace(pattern, `$1${newVersion}$2`)
    changed += 1
  }
  return { text: result, changed, problems }
}

/**
 * Every file a baseline bump rewrites mechanically.
 *
 * The site table, `pnpm-workspace.yaml`, and the three manifests are moved
 * together; tests, source adapters, peer ranges and CHANGELOG are deliberately
 * absent. A synthetic tree can be supplied through `read` and `root` so the plan
 * is exercised without touching this checkout.
 *
 * @param {object} options
 * @param {string} options.oldVersion Version the tree currently pins.
 * @param {string} options.newVersion Version to write.
 * @param {(path: string) => string | undefined} options.read File reader.
 * @returns {{ files: Record<string, string>, problems: string[] }} Rewrites and problems.
 */
export function planDeclaredRewrites({ oldVersion, newVersion, read }) {
  /** @type {string[]} */
  const problems = []
  /** @type {Record<string, string>} */
  const files = {}
  const sites = planSiteRewrites({ oldVersion, newVersion, read })
  problems.push(...sites.problems)
  Object.assign(files, sites.files)

  const workspacePath = 'pnpm-workspace.yaml'
  const workspaceText = read(workspacePath)
  if (workspaceText === undefined) {
    problems.push(`${workspacePath} is not readable`)
  } else {
    const workspace = planWorkspaceRewrite(workspaceText, oldVersion, newVersion)
    problems.push(...workspace.problems)
    if (workspace.changed > 0) files[workspacePath] = workspace.text
  }

  for (const path of ['package.json', 'packages/local-plugin/package.json', 'packages/remote-agent/package.json']) {
    const text = read(path)
    if (text === undefined) {
      problems.push(`${path} is not readable`)
      continue
    }
    const manifest = planManifestRewrite(text, oldVersion, newVersion)
    problems.push(...manifest.problems.map(problem => `${path}: ${problem}`))
    if (manifest.changed > 0) files[path] = manifest.text
  }
  return { files, problems }
}

/**
 * Whether a regenerated lockfile carries only the new target.
 *
 * @param {string} text Lockfile contents.
 * @param {string} oldVersion Old target version.
 * @param {string} newVersion New target version.
 * @returns {string[]} Problems, empty when the lockfile is clean.
 */
export function lockfileProblems(text, oldVersion, newVersion) {
  const newCount = countVersionOccurrences(text, newVersion)
  const oldCount = countVersionOccurrences(text, oldVersion)
  if (newCount === 0) return [`lockfile has no occurrence of ${newVersion}`]
  if (oldCount !== 0) return [`lockfile still has ${String(oldCount)} occurrence(s) of ${oldVersion}`]
  return []
}

/**
 * Whether one semver version lies inside a comparator pair such as the manifests' range.
 *
 * The repository supports a single line, so the range evaluator needs only the
 * `>=lower <upper` shape the manifests use; anything else is reported as
 * unsupported rather than silently declared satisfied.
 *
 * @param {string} range Declared range.
 * @param {string} version Candidate version.
 * @returns {{ supported: boolean, admitted: boolean }}
 */
export function rangeAdmits(range, version) {
  const match = /^\s*>=\s*(\S+)\s+<\s*(\S+)\s*$/u.exec(range)
  if (match === null || !isExactVersion(match[1] ?? '') || !isExactVersion(match[2] ?? '')) {
    return { supported: false, admitted: false }
  }
  const lower = /** @type {string} */ (match[1])
  const upper = /** @type {string} */ (match[2])
  return {
    supported: true,
    admitted: compareVersions(version, lower) >= 0 && compareVersions(version, upper) < 0,
  }
}

/**
 * Compare two exact semver versions, including prerelease ordering.
 *
 * @param {string} left First version.
 * @param {string} right Second version.
 * @returns {number} Negative, zero or positive.
 */
export function compareVersions(left, right) {
  const [, coreA = '', preA = ''] = /^(\d+\.\d+\.\d+)(?:-(.+))?$/u.exec(left) ?? []
  const [, coreB = '', preB = ''] = /^(\d+\.\d+\.\d+)(?:-(.+))?$/u.exec(right) ?? []
  const a = coreA.split('.').map(Number)
  const b = coreB.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) < (b[index] ?? 0) ? -1 : 1
  }
  if (preA === '' && preB === '') return 0
  if (preA === '') return 1
  if (preB === '') return -1
  const partsA = preA.split('.')
  const partsB = preB.split('.')
  for (let index = 0; index < Math.max(partsA.length, partsB.length); index += 1) {
    const x = partsA[index]
    const y = partsB[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/u.test(x)
    const yn = /^\d+$/u.test(y)
    if (xn && yn) return Number(x) < Number(y) ? -1 : 1
    if (xn !== yn) return xn ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * Extract the `delete.desc` value for one locale from DSH's `locales.ts`.
 *
 * The packaged locale JSON files contain only `{ "meta": … }`; the sentence lives
 * in the source dictionary, which is why the adaptation check reads the source
 * text rather than a locale asset.
 *
 * @param {string} source Contents of `src/client/locales.ts`.
 * @param {'en' | 'zh'} locale Dictionary name.
 * @returns {string | undefined} The value, or undefined when the shape changed.
 */
export function extractDeleteDesc(source, locale) {
  const block = new RegExp(`export\\s+const\\s+${locale}\\s*=\\s*\\{([\\s\\S]*?)\\n\\}`, 'u').exec(source)
  if (block === null) return undefined
  const entry = /^\s*'delete\.desc':\s*(['"])((?:[^\\]|\\.)*?)\1\s*,?\s*$/mu.exec(block[1] ?? '')
  if (entry === null) return undefined
  return (entry[2] ?? '').replace(/\\(['"\\])/gu, '$1')
}

/**
 * Check the four copy fragments and the name-quoting assumption against DSH.
 *
 * @param {{ en: { claim: string }, zh: { claim: string } }} copy The plugin's `DSH_COPY`.
 * @param {{ en: string | undefined, zh: string | undefined }} descriptions DSH values.
 * @returns {string[]} Problems, empty when every assumption still holds.
 */
export function copyProblems(copy, descriptions) {
  /** @type {string[]} */
  const problems = []
  for (const locale of /** @type {const} */ (['en', 'zh'])) {
    const description = descriptions[locale]
    if (description === undefined) {
      problems.push(`could not read ${locale} delete.desc from DSH locales.ts`)
      continue
    }
    if (!description.includes(copy[locale].claim)) {
      problems.push(`DSH ${locale} delete.desc no longer contains the claim ${JSON.stringify(copy[locale].claim)}`)
    }
    if (!description.includes('“{name}”') && !description.includes('"{name}"')) {
      problems.push(`DSH ${locale} delete.desc no longer quotes {name} with a typographic or ASCII quote pair`)
    }
  }
  return problems
}

/**
 * Read the two claims and replacements from `workspace-delete-copy.ts`.
 *
 * The client source is TypeScript, which a plain `node` script cannot import.
 * Parsing the narrow literal shape keeps the adaptation check runnable without
 * a loader and reports a changed shape instead of guessing a copy string.
 *
 * @param {string} source Contents of `packages/local-plugin/src/client/workspace-delete-copy.ts`.
 * @returns {{ en?: { claim: string, replacement: string }, zh?: { claim: string, replacement: string } }}
 */
export function parseDshCopy(source) {
  /** @type {{ en?: { claim: string, replacement: string }, zh?: { claim: string, replacement: string } }} */
  const copy = {}
  for (const locale of /** @type {const} */ (['en', 'zh'])) {
    const block = new RegExp(`\\b${locale}:\\s*\\{([\\s\\S]*?)\\}`, 'u').exec(source)
    if (block === null) continue
    const claim = /claim:\s*(['"])((?:[^\\]|\\.)*?)\1/u.exec(block[1] ?? '')
    const replacement = /replacement:\s*(['"])((?:[^\\]|\\.)*?)\1/u.exec(block[1] ?? '')
    if (claim === null || replacement === null) continue
    copy[locale] = {
      claim: (claim[2] ?? '').replace(/\\(['"\\])/gu, '$1'),
      replacement: (replacement[2] ?? '').replace(/\\(['"\\])/gu, '$1'),
    }
  }
  return copy
}

/**
 * Count exact occurrences of a version in a lockfile.
 *
 * Substring counting would treat `1.2.3` as present inside `1.2.30`, which is the
 * exact mistake the release preflight had to fix for README versions.
 *
 * @param {string} text Lockfile contents.
 * @param {string} version Version to count.
 * @returns {number} Exact occurrences.
 */
export function countVersionOccurrences(text, version) {
  const pattern = new RegExp(`(?<![0-9A-Za-z.-])${escapeRegExp(version)}(?![0-9A-Za-z.-])`, 'gu')
  return [...text.matchAll(pattern)].length
}

/**
 * Locate every installed `@deepseek-ai/*` package under one dependency tree.
 *
 * pnpm with `nodeLinker: hoisted` still places transitive packages inside a
 * parent's `node_modules` when versions or peer sets differ, so a single lookup
 * at the profile root misses the Remote service packages. This walks all
 * `node_modules` directories once and records the first path per package name.
 *
 * @param {string} root Directory to search.
 * @returns {Record<string, string>} Package name to absolute package directory.
 */
export function findInstalledPackages(root) {
  /** @type {Record<string, string>} */
  const found = {}
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = join(current, entry.name)
      if (entry.name === '@deepseek-ai') {
        let scoped
        try {
          scoped = readdirSync(full, { withFileTypes: true })
        } catch {
          continue
        }
        for (const packageEntry of scoped) {
          if (!packageEntry.isDirectory()) continue
          const name = `@deepseek-ai/${packageEntry.name}`
          if (!(name in found)) found[name] = join(full, packageEntry.name)
          // A scoped package can carry its own node_modules; push it too.
          const nested = join(full, packageEntry.name, 'node_modules')
          if (existsSync(nested)) stack.push(nested)
        }
        continue
      }
      if (entry.name === 'node_modules') {
        stack.push(full)
        continue
      }
      if (entry.name.startsWith('.')) continue
      const nested = join(full, 'node_modules')
      if (existsSync(nested)) stack.push(nested)
    }
  }
  return found
}

/**
 * Method names the terminal Remote face exposes, from a generated typert module.
 *
 * @param {string} source Contents of `lib/typert.host.js`.
 * @returns {string[]} Method names, in declaration order.
 */
export function terminalFaceMethods(source) {
  const key = source.indexOf('"key": "terminalController"')
  if (key === -1) return []
  const tail = source.slice(key)
  const end = tail.indexOf('"types":') === -1 ? tail.length : tail.indexOf('"types":')
  const section = tail.slice(0, end)
  /** @type {string[]} */
  const names = []
  for (const match of section.matchAll(/"kind":\s*"method"[\s\S]{0,400}?"name":\s*"([^"]+)"/gu)) {
    names.push(match[1] ?? '')
  }
  return names
}

/**
 * Names in the plugin's `PATCHED_TERMINAL_METHODS` declaration.
 *
 * @param {string} source Contents of `packages/local-plugin/src/remote/terminal-controller.ts`.
 * @returns {string[]} Method names.
 */
export function patchedTerminalMethods(source) {
  const block = /export const PATCHED_TERMINAL_METHODS\s*=\s*\[([\s\S]*?)\]\s*as const/u.exec(source)
  if (block === null) return []
  return [...(block[1] ?? '').matchAll(/'([^']+)'/gu)].map(match => match[1] ?? '')
}

/**
 * Whether the terminal face contains a method the plugin does not patch.
 *
 * @param {readonly string[]} face Methods the Host exposes.
 * @param {readonly string[]} patched Methods the plugin replaces.
 * @returns {string[]} Methods missing from the patch list.
 */
export function unpatchedTerminalMethods(face, patched) {
  const known = new Set(patched)
  return face.filter(name => !known.has(name))
}

/**
 * Parse the signature tables declared in `remote/patch-contract.ts`.
 *
 * @param {string} source Contents of `patch-contract.ts`.
 * @returns {Record<string, Record<string, { arity: number, returnsPromise?: boolean }>>} Table name to method shapes.
 */
export function parseSignatureTables(source) {
  /** @type {Record<string, Record<string, { arity: number, returnsPromise?: boolean }>>} */
  const tables = {}
  for (const block of source.matchAll(/export const ([A-Z0-9_]+_SIGNATURES)\s*:\s*Readonly<Record<string,\s*StockMethodSignature>>\s*=\s*\{([\s\S]*?)\n\}/gu)) {
    const name = block[1] ?? ''
    /** @type {Record<string, { arity: number, returnsPromise?: boolean }>} */
    const table = {}
    for (const entry of (block[2] ?? '').matchAll(/^\s*([A-Za-z0-9_]+):\s*\{\s*arity:\s*(\d+)(?:,\s*returnsPromise:\s*(true|false))?\s*\}/gmu)) {
      const method = entry[1] ?? ''
      /** @type {{ arity: number, returnsPromise?: boolean }} */
      const shape = { arity: Number(entry[2] ?? '0') }
      if (entry[3] !== undefined) shape.returnsPromise = entry[3] === 'true'
      table[method] = shape
    }
    tables[name] = table
  }
  return tables
}

/** Signature table names owned by each service. */
export const SIGNATURE_TABLES_BY_SERVICE = {
  workspaceFiles: ['WORKSPACE_FILE_METHOD_SIGNATURES'],
  terminalController: ['TERMINAL_CONTROLLER_METHOD_SIGNATURES'],
  sessionSkillCatalog: ['SKILL_CATALOG_METHOD_SIGNATURES'],
  sessionController: [
    'SESSION_CONTROLLER_QUEUE_SIGNATURES',
    'SESSION_CONTROLLER_RENAME_SIGNATURES',
    'SESSION_CONTROLLER_FORK_SIGNATURES',
    'SESSION_CONTROLLER_MODEL_SIGNATURES',
  ],
  workspaceRegistry: ['WORKSPACE_REGISTRY_METHOD_SIGNATURES'],
  workspaceController: ['WORKSPACE_CONTROLLER_RENAME_SIGNATURES'],
  fileReferences: ['FILE_REFERENCE_METHOD_SIGNATURES'],
  approval: ['APPROVAL_POLICY_SIGNATURES'],
  userQuestions: ['USER_QUESTIONS_SIGNATURES'],
  typertGateway: ['TYPERT_GATEWAY_SIGNATURES'],
  commands: ['COMMAND_SIGNATURES'],
  goals: ['GOAL_SIGNATURES'],
  agentTeams: ['AGENT_TEAM_SIGNATURES'],
  jobController: ['JOB_CONTROLLER_SIGNATURES'],
  subagents: ['SUBAGENT_SIGNATURES'],
  messageFeedback: ['MESSAGE_FEEDBACK_SIGNATURES'],
  sessionFeedback: ['SESSION_FEEDBACK_SIGNATURES'],
  sessionToolResults: ['TOOL_RESULT_SIGNATURES'],
  agentPresets: ['AGENT_PRESET_SIGNATURES'],
  permissionPresets: ['PERMISSION_PRESET_SIGNATURES'],
  workingDirectory: ['WORKING_DIRECTORY_SIGNATURES'],
  sandboxPolicy: ['SANDBOX_POLICY_SIGNATURES'],
  fs: ['FS_METHOD_SIGNATURES'],
  subprocess: ['SUBPROCESS_SIGNATURES'],
  sandbox: ['SANDBOX_SIGNATURES'],
  workspaceChanges: ['WORKSPACE_CHANGES_SIGNATURES'],
}

/**
 * Signature tables for optional methods: compared only when the method exists.
 *
 * A release that has dropped the optional surface is not a mismatch. A release
 * that still exposes it under another call shape is reported like any required
 * shape mismatch.
 */
export const OPTIONAL_SIGNATURE_TABLES_BY_SERVICE = {
  sessionController: ['SESSION_CONTROLLER_PATH_SIGNATURES'],
}

/**
 * Required method lists declared in `remote/patch-contract.ts`.
 *
 * The adaptation probe uses this to name every method that is checked for
 * presence at runtime but has no stock-shape table to compare against, so
 * "not shape-checked" is reported instead of looking green.
 *
 * @param {string} source Contents of `patch-contract.ts`.
 * @returns {Record<string, string[]>} Constant name to method names.
 */
export function parseRequiredMethods(source) {
  /** @type {Record<string, string[]>} */
  const lists = {}
  for (const block of source.matchAll(/export const (REQUIRED_[A-Z0-9_]+|OPTIONAL_[A-Z0-9_]+)\s*=\s*\[([\s\S]*?)\]\s*as const/gu)) {
    const name = block[1] ?? ''
    lists[name] = [...(block[2] ?? '').matchAll(/'([^']+)'/gu)].map(match => match[1] ?? '')
  }
  return lists
}

/**
 * Method names that have no stock-shape declaration in the signature tables.
 *
 * @param {Record<string, string[]>} required Parsed `REQUIRED_*` / `OPTIONAL_*` lists.
 * @param {Record<string, Record<string, { arity: number }>>} tables Parsed signature tables.
 * @returns {{ constant: string, methods: string[] }[]} Lists whose methods are not shape-checked.
 */
export function shapeUncoveredRequired(required, tables) {
  const checked = new Set()
  for (const table of Object.values(tables)) for (const method of Object.keys(table)) checked.add(method)
  /** @type {{ constant: string, methods: string[] }[]} */
  const uncovered = []
  for (const [constant, methods] of Object.entries(required)) {
    const missing = methods.filter(method => !checked.has(method))
    if (missing.length > 0) uncovered.push({ constant, methods: missing })
  }
  return uncovered
}

/**
 * Services whose stocks shapes the plugin declares it cannot measure, with reasons.
 *
 * Read from the contract file instead of repeating the list so a new unmeasurable
 * service does not silently disappear from the "not checked" report.
 *
 * @param {string} source Contents of `patch-contract.ts`.
 * @returns {Record<string, string>} Service name to reason.
 */
export function unmeasurableShapes(source) {
  const block = /export const UNMEASURABLE_STOCK_SHAPES\s*:\s*Readonly<Record<string,\s*string>>\s*=\s*\{([\s\S]*?)\n\}/u.exec(source)
  if (block === null) return {}
  /** @type {Record<string, string>} */
  const result = {}
  for (const entry of (block[1] ?? '').matchAll(/^\s*([A-Za-z0-9_]+):\s*'((?:[^'\\]|\\.)*)',?\s*$/gmu)) {
    result[entry[1] ?? ''] = (entry[2] ?? '').replace(/\\'/gu, "'")
  }
  return result
}

/**
 * Expected signature shapes for one captured service.
 *
 * @param {Record<string, Record<string, { arity: number, returnsPromise?: boolean }>>} tables Parsed tables.
 * @param {string} service Service name.
 * @returns {{ expected: Record<string, { arity: number, returnsPromise?: boolean }>, missingTables: string[] }}
 */
export function expectedShapesForService(tables, service) {
  const names = SIGNATURE_TABLES_BY_SERVICE[/** @type {keyof typeof SIGNATURE_TABLES_BY_SERVICE} */ (service)] ?? []
  /** @type {Record<string, { arity: number, returnsPromise?: boolean }>} */
  const expected = {}
  /** @type {string[]} */
  const missingTables = []
  for (const name of names) {
    const table = tables[name]
    if (table === undefined) {
      missingTables.push(name)
      continue
    }
    Object.assign(expected, table)
  }
  return { expected, missingTables }
}

/**
 * Shape declarations for methods a service may omit.
 *
 * @param {Record<string, Record<string, { arity: number, returnsPromise?: boolean }>>} tables Parsed tables.
 * @param {string} service Service name.
 * @returns {Record<string, { arity: number, returnsPromise?: boolean }>} Optional method shapes.
 */
export function optionalShapesForService(tables, service) {
  /** @type {Record<string, { arity: number, returnsPromise?: boolean }>} */
  const shapes = {}
  const names = /** @type {Record<string, string[]>} */ (OPTIONAL_SIGNATURE_TABLES_BY_SERVICE)[service] ?? []
  for (const name of names) Object.assign(shapes, tables[name] ?? {})
  return shapes
}

/**
 * Compare declared stock shapes against the shapes captured from a DSH release.
 *
 * @param {Record<string, { arity: number, returnsPromise?: boolean }>} expected Declared shapes.
 * @param {Record<string, { arity: number, returnsPromise: boolean }> | undefined} captured Captured shapes.
 * @returns {string[]} Human-readable mismatches.
 */
export function shapeMismatches(expected, captured) {
  if (captured === undefined) return ['service class not found in the target package']
  /** @type {string[]} */
  const problems = []
  for (const [method, want] of Object.entries(expected)) {
    const found = captured[method]
    if (found === undefined) {
      problems.push(`${method}: absent on target prototype`)
      continue
    }
    if (found.arity !== want.arity) {
      problems.push(`${method}: arity ${String(found.arity)}, declared ${String(want.arity)}`)
    }
    if (want.returnsPromise !== undefined && found.returnsPromise !== want.returnsPromise) {
      problems.push(`${method}: async=${String(found.returnsPromise)}, declared ${String(want.returnsPromise)}`)
    }
  }
  return problems
}

/**
 * Hash every file under a package `lib` directory.
 *
 * @param {string} directory Directory to walk.
 * @returns {Record<string, string>} Relative path to sha256.
 */
export function hashTree(directory) {
  /** @type {Record<string, string>} */
  const hashes = {}
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) {
        const relativePath = relative(directory, full).replaceAll('\\', '/')
        hashes[relativePath] = createHash('sha256').update(readFileSync(full)).digest('hex')
      }
    }
  }
  return Object.fromEntries(Object.entries(hashes).sort(([left], [right]) => left.localeCompare(right)))
}

/**
 * Compare two `node_modules/@deepseek-ai` trees by each package's `lib/` contents.
 *
 * @param {string} oldModules Directory containing the old `@deepseek-ai` packages.
 * @param {string} newModules Directory containing the new ones.
 * @returns {{ compared: number, differing: string[], missingInNew: string[], missingInOld: string[] }}
 */
export function compareLibs(oldModules, newModules) {
  const oldPackages = findInstalledPackages(oldModules)
  const newPackages = findInstalledPackages(newModules)
  const oldNames = Object.keys(oldPackages)
  if (oldNames.length === 0 || Object.keys(newPackages).length === 0) {
    throw new Error(
      `compareLibs needs dependency roots containing node_modules, not a package scope directory: `
      + `old=${String(oldNames.length)} package(s), new=${String(Object.keys(newPackages).length)} package(s)`,
    )
  }
  const newNames = new Set(Object.keys(newPackages))
  const oldSet = new Set(oldNames)
  /** @type {string[]} */
  const differing = []
  /** @type {string[]} */
  const missingInNew = []
  /** @type {string[]} */
  const missingInOld = []
  for (const name of oldNames) {
    if (!newNames.has(name)) {
      missingInNew.push(name.replace('@deepseek-ai/', ''))
      continue
    }
    const oldLib = join(oldPackages[name] ?? '', 'lib')
    const newLib = join(newPackages[name] ?? '', 'lib')
    let oldHash, newHash
    try {
      if (!statSync(oldLib).isDirectory() || !statSync(newLib).isDirectory()) continue
      oldHash = hashTree(oldLib)
      newHash = hashTree(newLib)
    } catch {
      continue
    }
    if (JSON.stringify(oldHash) !== JSON.stringify(newHash)) differing.push(name.replace('@deepseek-ai/', ''))
  }
  for (const name of newNames) if (!oldSet.has(name)) missingInOld.push(name.replace('@deepseek-ai/', ''))
  return { compared: oldNames.length, differing, missingInNew, missingInOld }
}

/**
 * Re-read `package.json` devDependencies for a specific version.
 *
 * @param {string} text Manifest contents.
 * @returns {Record<string, string>} DSH devDependencies.
 */
export function dshDevDependencies(text) {
  try {
    const manifest = JSON.parse(text)
    /** @type {Record<string, string>} */
    const result = {}
    for (const [name, value] of Object.entries(manifest?.devDependencies ?? {})) {
      if (name.startsWith('@deepseek-ai/dsh-') && typeof value === 'string') result[name] = value
    }
    return result
  } catch {
    return {}
  }
}

/**
 * Whether a package name is a DSH package (as opposed to Cordis or a sibling).
 *
 * @param {string} name Package name.
 * @returns {boolean} True for `@deepseek-ai/dsh-*`.
 */
export function isDshPackage(name) {
  return DSH_PACKAGE.test(name)
}

/**
 * Read a file's lines matching an old version, for the review list after a bump.
 *
 * @param {string} text File contents.
 * @param {string} oldVersion Version to look for.
 * @returns {{ line: number, text: string }[]} Matching lines.
 */
export function oldVersionLines(text, oldVersion) {
  const pattern = new RegExp(`(?<![0-9A-Za-z.-])${escapeRegExp(oldVersion)}(?![0-9A-Za-z.-])`, 'u')
  const lines = text.split(/\r?\n/u)
  /** @type {{ line: number, text: string }[]} */
  const result = []
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index] ?? '')) result.push({ line: index + 1, text: (lines[index] ?? '').trim() })
  }
  return result
}

/**
 * Packages the adaptation probe installs beside the runtime that do not follow
 * the DSH release train. Their versions stay fixed in both compared trees.
 *
 * Several capture packages import a peer on their module-evaluation path; with
 * autoInstallPeers off, hoisting only some of them leaves those ESM imports
 * unresolved even though the runtime itself installs. They are published but
 * outside the DSH-versioned override list.
 */
const PROBE_FIXED_PACKAGES = new Map([
  ['@deepseek-ai/cordis-plugin-group', '1.2.1'],
  ['@deepseek-ai/cordis-plugin-include', '1.2.1'],
  ['@deepseek-ai/cordis-plugin-loader', '1.2.1'],
])

/**
 * @typedef {object} ProbePackagePlan
 * @property {Map<string, string>} packages Package name to spec for one release.
 * @property {string[]} versioned Packages that follow the DSH version.
 */

/**
 * Build the package set an adaptation probe installs for one release.
 *
 * The workspace overrides, the DSH devDependencies and the captured services are
 * all versioned with DSH: they must be pinned to the release whose tree is being
 * built, never to whichever release the repository currently targets. Only the
 * fixed non-DSH packages keep their own versions.
 *
 * @param {string} version DSH release to pin the versioned packages to.
 * @param {{ overrideNames?: readonly string[], devDependencyNames?: readonly string[], serviceModules?: readonly string[] }} inputs Package names the probe needs beside the runtime.
 * @returns {ProbePackagePlan} The install specs and which names are release-versioned.
 */
export function planProbePackages(version, inputs = {}) {
  const packages = new Map()
  const versioned = new Set([
    ...(inputs.overrideNames ?? []),
    ...(inputs.devDependencyNames ?? []),
    ...(inputs.serviceModules ?? []),
    '@deepseek-ai/dsh-anonymous-user-id',
  ])
  for (const name of versioned) packages.set(name, version)
  for (const [name, spec] of PROBE_FIXED_PACKAGES) packages.set(name, spec)
  return { packages, versioned: [...versioned] }
}

/**
 * Resolve one previous release's probe package set.
 *
 * A package the target introduced has no previous-release tarball. Leave it out
 * of the old tree so the comparison reports it as new-only instead of failing
 * the whole install; a registry answer that cannot be read is different — it
 * proves nothing and must stop the comparison rather than silently mixing
 * releases.
 *
 * @param {ProbePackagePlan} plan Plan built for the previous release.
 * @param {string} version Previous DSH release.
 * @param {(name: string, version: string) => { state: string, failure?: string }} lookup Registry availability answer for `name@version`.
 * @returns {{ packages: Map<string, string>, absent: string[], unknown: string[] }} Install specs plus unavailable and unverified names.
 */
export function resolveOldProbePackages(plan, version, lookup) {
  const versioned = new Set(plan.versioned)
  const packages = new Map()
  for (const [name, spec] of plan.packages) {
    if (!versioned.has(name)) packages.set(name, spec)
  }
  /** @type {string[]} */
  const absent = []
  /** @type {string[]} */
  const unknown = []
  for (const name of plan.versioned) {
    const answer = lookup(name, version)
    if (answer.state === 'published') packages.set(name, version)
    else if (answer.state === 'absent') absent.push(name)
    else unknown.push(`${name}: ${String(answer.failure ?? 'unknown')}`)
  }
  return { packages, absent, unknown }
}

/**
 * Find packages in a previous-release probe tree that are not that release.
 *
 * The comparison is only evidence if both sides are the releases they claim to
 * be. A versioned package installed from the target release in the old tree
 * turns the diff into a target-against-target comparison for exactly the
 * packages the adaptation is most concerned with, so report it as a failure.
 *
 * @param {Record<string, string>} installed Package name to installed directory.
 * @param {readonly string[]} names Release-versioned packages expected in this tree.
 * @param {string} expectedVersion Release the tree was asked to install.
 * @param {(directory: string) => string | undefined} readVersion Reads one installed package's version.
 * @returns {string[]} Offending `name@actual` entries; empty when every present package matches.
 */
export function mixedProbeVersions(installed, names, expectedVersion, readVersion) {
  /** @type {string[]} */
  const offending = []
  for (const name of names) {
    const directory = installed[name]
    if (directory === undefined) continue
    const actual = readVersion(directory)
    if (actual !== expectedVersion) offending.push(`${name}@${String(actual ?? 'unreadable')}`)
  }
  return offending
}

export { VERSION }
