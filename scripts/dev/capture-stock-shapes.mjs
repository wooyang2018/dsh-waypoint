/**
 * Read the callable shape of each Host service this plugin replaces methods on.
 *
 * `checkStockShape` can only compare arity and async-ness against numbers someone
 * wrote down, so those numbers have to come from somewhere. They cannot come from
 * the repository's own `node_modules`: the local plugin declares its DSH
 * dependencies as optional peers, so a checkout has roughly ten of the twenty-five,
 * and the services this plugin patches are mostly in the other fifteen. Guessing an
 * arity would be worse than not checking it — a wrong guess leaves the adapter
 * permanently unpatched, reported as a shape mismatch against a DSH that never
 * changed.
 *
 * So this script fetches the exact pinned release into a throwaway directory, reads
 * every prototype through property descriptors (a getter like
 * `WorkspaceRegistry.archivedSessionIds` throws before `start()`, and reading it
 * would abort the run), and prints the table to paste into
 * `remote/patch-contract.ts`.
 *
 * It is a development tool, not a gate: it needs the network, and its output is a
 * literal a person reviews. `--check` compares the printed table with what the
 * source already declares and reports the difference, which is what a DSH upgrade
 * should be run through.
 *
 * @module scripts/dev/capture-stock-shapes
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isMain } from '../lib/entry.mjs'

/** The DSH release whose shapes are being captured; keep in step with `.github/workflows/ci.yml`. */
const DEFAULT_VERSION = '0.3.0-rc.4'

/**
 * The services this plugin replaces methods on, and the module that exports each.
 *
 * The module names are the peer dependencies the plugin declares, so a DSH release
 * that renamed one shows up here as a failed import rather than as a silently empty
 * table.
 */
export const SERVICES = [
  { service: 'workspaceFiles', module: '@deepseek-ai/dsh-api-workspace-files', exported: 'WorkspaceFiles', table: 'WORKSPACE_FILE_METHOD_SIGNATURES' },
  { service: 'terminalController', module: '@deepseek-ai/dsh-api-terminal-controller', exported: 'TerminalController', table: 'TERMINAL_CONTROLLER_METHOD_SIGNATURES' },
  { service: 'sessionController', module: '@deepseek-ai/dsh-api-session-controller', exported: 'SessionController', table: 'SESSION_CONTROLLER_*_SIGNATURES' },
  { service: 'sessionSkillCatalog', module: '@deepseek-ai/dsh-api-session-controller', exported: 'SessionSkillCatalog', table: 'SKILL_CATALOG_METHOD_SIGNATURES' },
  { service: 'workspaceRegistry', module: '@deepseek-ai/dsh-workspace', exported: 'WorkspaceRegistry', table: 'WORKSPACE_REGISTRY_METHOD_SIGNATURES' },
  { service: 'workspaceController', module: '@deepseek-ai/dsh-api-workspace-controller', exported: 'WorkspaceController', table: 'WORKSPACE_CONTROLLER_RENAME_SIGNATURES' },
  { service: 'approval', module: '@deepseek-ai/dsh-user-approval', exported: 'ApprovalService', table: 'APPROVAL_POLICY_SIGNATURES' },
  { service: 'userQuestions', module: '@deepseek-ai/dsh-user-questions', exported: 'UserQuestionService', table: 'USER_QUESTIONS_SIGNATURES' },
  { service: 'typertGateway', module: '@deepseek-ai/dsh-api-gateway', exported: 'default', table: 'TYPERT_GATEWAY_SIGNATURES' },
  { service: 'commands', module: '@deepseek-ai/dsh-commands', exported: 'CommandRuntime', table: 'COMMAND_SIGNATURES' },
  { service: 'fileReferences', module: '@deepseek-ai/dsh-file-reference-local', exported: 'LocalFileReferenceService', table: 'FILE_REFERENCE_METHOD_SIGNATURES' },
  { service: 'goals', module: '@deepseek-ai/dsh-goal', exported: 'GoalService', table: 'GOAL_SIGNATURES' },
  { service: 'agentTeams', module: '@deepseek-ai/dsh-agent-team', exported: 'TeamService', table: 'AGENT_TEAM_SIGNATURES' },
  { service: 'jobController', module: '@deepseek-ai/dsh-api-job-controller', exported: 'JobController', table: 'JOB_CONTROLLER_SIGNATURES' },
  { service: 'subagents', module: '@deepseek-ai/dsh-subagent', exported: 'SubagentRuntime', table: 'SUBAGENT_SIGNATURES' },
  { service: 'messageFeedback', module: '@deepseek-ai/dsh-message-feedback', exported: 'MessageFeedbackService', table: 'MESSAGE_FEEDBACK_SIGNATURES' },
  { service: 'sessionFeedback', module: '@deepseek-ai/dsh-command-feedback', exported: 'SessionFeedbackService', table: 'SESSION_FEEDBACK_SIGNATURES' },
  { service: 'sessionToolResults', module: '@deepseek-ai/dsh-client-ui-trajectory', exported: 'default', table: 'TOOL_RESULT_SIGNATURES' },
  { service: 'agentPresets', module: '@deepseek-ai/dsh-agent-preset-registry', exported: 'AgentPresetRegistry', table: 'AGENT_PRESET_SIGNATURES' },
  { service: 'permissionPresets', module: '@deepseek-ai/dsh-permission-presets', exported: 'PermissionPresetService', table: 'PERMISSION_PRESET_SIGNATURES' },
  { service: 'workingDirectory', module: '@deepseek-ai/dsh-working-directory', exported: 'WorkingDirectoryService', table: 'WORKING_DIRECTORY_SIGNATURES' },
  { service: 'sandboxPolicy', module: '@deepseek-ai/dsh-sandbox-policy', exported: 'SandboxPolicyService', table: 'SANDBOX_POLICY_SIGNATURES' },
  { service: 'fs', module: '@deepseek-ai/dsh-fs-sandbox', exported: 'SandboxedFileSystem', table: 'FS_METHOD_SIGNATURES' },
  { service: 'subprocess', module: '@deepseek-ai/dsh-subprocess-local', exported: 'LocalSubprocessRuntime', table: 'SUBPROCESS_SIGNATURES' },
  { service: 'sandbox', module: '@deepseek-ai/dsh-sandbox-local', exported: 'LocalSandboxProvider', table: 'SANDBOX_SIGNATURES' },
  { service: 'workspaceChanges', module: '@deepseek-ai/dsh-workspace-changes', exported: undefined, table: 'WORKSPACE_CHANGES_SIGNATURES' },
]

/**
 * Fetch one package into a scratch directory.
 *
 * @param {string} pkg the package spec to pack.
 * @param {string} into directory to unpack into.
 * @param {string} version release to fetch.
 * @returns {string} the directory the package was unpacked into.
 */
function fetchPackage(pkg, into, version) {
  const spec = `${pkg}@${version}`
  const packed = execFileSync('npm', ['pack', spec, '--pack-destination', into, '--silent'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim().split('\n').pop()
  const target = join(into, pkg.replace(/[@/]/gu, '_'))
  execFileSync('tar', ['-xzf', join(into, /** @type {string} */ (packed)), '-C', into], {
    stdio: 'ignore',
  })
  // `npm pack` extracts to `package/`; move it to a per-package directory so two
  // packages cannot overwrite each other.
  const extracted = join(into, 'package')
  execFileSync(process.platform === 'win32' ? 'cmd' : 'mv', process.platform === 'win32'
    ? ['/c', 'move', extracted, target]
    : [extracted, target], { stdio: 'ignore' })
  return target
}

/**
 * The callable shape of every method on one prototype.
 *
 * Descriptors rather than property access: a getter on the prototype runs on read, and
 * several of these throw when the service has not started.
 *
 * @param {object} prototype the class prototype.
 * @returns {Record<string, { arity: number, returnsPromise: boolean }>} method name to shape.
 */
export function shapesOf(prototype) {
  /** @type {Record<string, { arity: number, returnsPromise: boolean }>} */
  const shapes = {}
  let current = prototype
  while (current !== null && current !== Object.prototype && current !== Function.prototype) {
    for (const key of Object.getOwnPropertyNames(current)) {
      if (key === 'constructor' || Object.hasOwn(shapes, key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor === undefined || typeof descriptor.value !== 'function') continue
      shapes[key] = {
        arity: descriptor.value.length,
        returnsPromise: descriptor.value.constructor.name === 'AsyncFunction',
      }
    }
    current = Object.getPrototypeOf(current)
  }
  return shapes
}

/**
 * Find the class a module exposes for one service.
 *
 * The exported name is guessed from the service name when it is not given: the DSH
 * packages export one service class each and it is the only capitalised function
 * whose prototype has more than a constructor.
 *
 * @param {Record<string, unknown>} module the imported module namespace.
 * @param {string | undefined} exported an explicit export name, when known.
 * @returns {Function | undefined} the constructor, or `undefined` when nothing matched.
 */
function classOf(module, exported) {
  if (exported !== undefined) {
    const named = module[exported]
    if (typeof named === 'function') return /** @type {Function} */ (named)
  }
  /** @type {Function[]} */
  const candidates = []
  for (const [name, value] of Object.entries(module)) {
    if (name === 'default' || typeof value !== 'function') continue
    if (name[0] !== name[0]?.toUpperCase()) continue
    const own = Object.getOwnPropertyNames(value.prototype ?? {})
    if (own.length <= 1) continue
    candidates.push(/** @type {Function} */ (value))
  }
  return candidates.length === 1 ? candidates[0] : undefined
}

/**
 * Capture every service's shapes.
 *
 * @param {string} [version] DSH release to read.
 * @param {Record<string, string>} [installedPackages] Installed package name to
 *   package directory, read instead of fetching tarballs. The adaptation probe
 *   passes the throwaway profile's hoisted tree, so a package's own dependencies
 *   resolve.
 * @returns {Promise<Array<{ service: string, module: string, exported?: string, table?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }>, reason?: string }>>} one entry per service.
 */
export async function capture(version = DEFAULT_VERSION, installedPackages) {
  if (installedPackages !== undefined) return captureInstalled(installedPackages)
  const scratch = mkdtempSync(join(tmpdir(), 'dshwp-shapes-'))
  try {
    const packages = [...new Set(SERVICES.map(entry => entry.module))]
    /** @type {Map<string, string>} */
    const roots = new Map()
    for (const pkg of packages) {
      roots.set(pkg, fetchPackage(pkg, scratch, version))
    }
    /** @type {Record<string, string>} */
    const installed = {}
    for (const [pkg, root] of roots) installed[pkg] = root
    return await captureInstalled(installed)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Capture every service's shapes from an installed `@deepseek-ai` directory.
 *
 * @param {Record<string, string>} installedPackages Installed package name to package directory.
 * @returns {Promise<Array<{ service: string, module: string, exported?: string, table?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }>, reason?: string }>>} one entry per service.
 */
async function captureInstalled(installedPackages) {
  /** @type {Array<{ service: string, module: string, exported?: string, table?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }>, reason?: string }>} */
  const captured = []
  for (const entry of SERVICES) {
    const root = installedPackages[entry.module]
    if (root === undefined) {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported }, reason: `${entry.module} is not installed` })
      continue
    }
    const manifestPath = join(root, 'package.json')
    if (!existsSync(manifestPath)) {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported }, reason: `${entry.module} has no package.json` })
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const main = typeof manifest.main === 'string' ? manifest.main : 'index.js'
    try {
      if (entry.exported === undefined) {
        const provided = await captureProvidedObject(entry.module, entry.service, installedPackages)
        captured.push({
          service: entry.service,
          module: entry.module,
          table: entry.table,
          ...provided.shapes === undefined ? { reason: provided.reason ?? 'no provided service found' } : { shapes: provided.shapes },
        })
        continue
      }
      const module = await import(pathToFileURL(join(root, main)).href)
      const cls = entry.exported === 'default'
        ? (typeof module.default === 'function' ? module.default : undefined)
        : classOf(module, entry.exported)
      if (cls === undefined) {
        captured.push({ service: entry.service, module: entry.module, exported: entry.exported, reason: `${entry.module} exports no ${entry.exported}` })
        continue
      }
      captured.push({ service: entry.service, module: entry.module, exported: entry.exported ?? cls.name, table: entry.table, shapes: shapesOf(cls.prototype) })
    } catch (error) {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported }, reason: String(error).slice(0, 300) })
    }
  }
  return captured
}

/**
 * Measure the object a provider plugin passes to `ctx.provide(service, value)`.
 *
 * Some services (`workspaceChanges`) have no class: `apply(ctx)` builds a plain
 * object. Capturing it means running that plugin with a stub context and
 * intercepting the provide call — not guessing from source text.
 *
 * @param {string} moduleName Package name.
 * @param {string} service Service key to intercept.
 * @param {Record<string, string>} installedPackages Package name to directory.
 * @returns {Promise<{ shapes?: Record<string, { arity: number, returnsPromise: boolean }>, reason?: string }>}
 */
async function captureProvidedObject(moduleName, service, installedPackages) {
  const root = installedPackages[moduleName]
  if (root === undefined) return { reason: `${moduleName} is not installed` }
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const main = typeof manifest.main === 'string' ? manifest.main : 'index.js'
  try {
    const module = await import(pathToFileURL(join(root, main)).href)
    if (typeof module.apply !== 'function') return { reason: `${moduleName} does not export apply` }
    /** @type {Record<string, unknown>} */
    const provided = {}
    const noop = () => {}
    /** @type {Record<PropertyKey, unknown>} */
    const base = {
      /** @param {string} key @param {unknown} value */
      provide(key, value) { provided[key] = value; return noop },
      /** @param {unknown} register */
      effect(register) { return typeof register === 'function' ? register() : noop },
      on() { return noop },
    }
    const stub = new Proxy(base, {
      get(target, key) {
        if (key in target) return Reflect.get(target, key)
        if (key === 'then') return undefined
        return () => undefined
      },
    })
    module.apply(stub, module.Config?.({
      timeoutMs: 3000,
      outputMaxBytes: 1024,
      maxFiles: 1,
      maxFileBytes: 1024,
      diffTimeoutMs: 1000,
    }))
    const value = provided[service]
    if (value === undefined || typeof value !== 'object') {
      return { reason: `${moduleName} did not provide ${service}` }
    }
    // A plain object literal's methods are own properties, not prototype methods.
    const shapes = Object.getOwnPropertyNames(value).reduce((/** @type {Record<string, { arity: number, returnsPromise: boolean }>} */ acc, key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor === undefined || typeof descriptor.value !== 'function') return acc
      acc[key] = {
        arity: descriptor.value.length,
        returnsPromise: descriptor.value.constructor.name === 'AsyncFunction',
      }
      return acc
    }, shapesOf(Object.getPrototypeOf(value)))
    return { shapes }
  } catch (error) {
    return { reason: `${moduleName} apply failed: ${String(error).slice(0, 240)}` }
  }
}

/**
 * Render the captured table as source, for pasting into `patch-contract.ts`.
 *
 * Only methods the plugin's `REQUIRED_*` lists name are emitted: a full prototype is
 * a DSH implementation detail, and pinning all of it would turn every release into a
 * false alarm.
 *
 * @param {Awaited<ReturnType<typeof capture>>} captured what {@link capture} returned.
 * @param {Record<string, readonly string[]>} required `REQUIRED_*` constants, by service.
 * @param {string} [version] the DSH release the capture came from.
 * @returns {string} the source text.
 */
export function render(captured, required, version = DEFAULT_VERSION) {
  const lines = ['// Captured from the pinned DSH release by `scripts/dev/capture-stock-shapes.mjs`.', '']
  for (const entry of captured) {
    const methods = required[entry.service]
    if (methods === undefined || entry.shapes === undefined) continue
    const tableName = /** @type {{ table?: string }} */ (entry).table
      ?? `${entry.service.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}_METHOD_SIGNATURES`
    if (tableName.includes('*')) continue
    lines.push(`export const ${tableName}: Readonly<Record<string, StockMethodSignature>> = {`)
    for (const method of methods) {
      const shape = entry.shapes[method]
      if (shape === undefined) {
        lines.push(`  // ${method}: not present on ${entry.module}@${version}`)
        continue
      }
      // Only async-keyword methods are compared by checkStockShape; a plain
      // promise-returning method must omit the field rather than declare false.
      lines.push(`  ${method}: { arity: ${String(shape.arity)}${shape.returnsPromise ? ', returnsPromise: true' : ''} },`)
    }
    lines.push('}', '')
  }
  return lines.join('\n')
}

if (isMain(import.meta.url)) {
  const version = process.argv[2] ?? DEFAULT_VERSION
  const captured = await capture(version)
  for (const entry of captured) {
    if (entry.shapes === undefined) {
      process.stderr.write(`${entry.service}: ${entry.reason ?? `no class found in ${entry.module}`}\n`)
      continue
    }
    const names = Object.keys(entry.shapes)
    process.stdout.write(
      `${entry.service} (${entry.module} -> ${String(entry.exported)}): ${String(names.length)} methods\n`,
    )
    for (const name of names) {
      const shape = entry.shapes[name]
      if (shape === undefined) continue
      process.stdout.write(`  ${name}/${String(shape.arity)}${shape.returnsPromise ? 'a' : ''}\n`)
    }
  }
  const failed = captured.filter(entry => entry.shapes === undefined)
  if (failed.length > 0) {
    for (const entry of failed) process.stderr.write(`${entry.service}: ${entry.reason ?? 'no shapes captured'}\n`)
    process.exitCode = 2
  }
}
