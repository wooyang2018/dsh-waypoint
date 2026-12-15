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

/** The DSH release whose shapes are being captured; keep in step with `.github/workflows/ci.yml`. */
const DEFAULT_VERSION = '0.3.0-rc.2'

/**
 * The services this plugin replaces methods on, and the module that exports each.
 *
 * The module names are the peer dependencies the plugin declares, so a DSH release
 * that renamed one shows up here as a failed import rather than as a silently empty
 * table.
 */
export const SERVICES = [
  { service: 'workspaceFiles', module: '@deepseek-ai/dsh-api-workspace-files', exported: 'WorkspaceFiles' },
  { service: 'subprocess', module: '@deepseek-ai/dsh-subprocess', exported: 'SubprocessRuntime' },
  { service: 'sandbox', module: '@deepseek-ai/dsh-sandbox', exported: 'SandboxProvider' },
  { service: 'fs', module: '@deepseek-ai/dsh-fs', exported: 'FileSystem' },
  { service: 'terminalController', module: '@deepseek-ai/dsh-api-terminal-controller', exported: 'TerminalController' },
  { service: 'workingDirectory', module: '@deepseek-ai/dsh-working-directory', exported: 'WorkingDirectoryService' },
  { service: 'workspaceChanges', module: '@deepseek-ai/dsh-workspace-changes', exported: undefined },
  { service: 'sessionController', module: '@deepseek-ai/dsh-api-session-controller', exported: 'SessionController' },
  { service: 'workspaceRegistry', module: '@deepseek-ai/dsh-workspace', exported: 'WorkspaceRegistry' },
  { service: 'workspaceController', module: '@deepseek-ai/dsh-api-workspace-controller', exported: 'WorkspaceController' },
  { service: 'userApproval', module: '@deepseek-ai/dsh-user-approval', exported: 'ApprovalService' },
  { service: 'userQuestions', module: '@deepseek-ai/dsh-user-questions', exported: 'UserQuestionService' },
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
  for (const key of Object.getOwnPropertyNames(prototype)) {
    if (key === 'constructor') continue
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key)
    if (descriptor === undefined || typeof descriptor.value !== 'function') continue
    shapes[key] = {
      arity: descriptor.value.length,
      returnsPromise: descriptor.value.constructor.name === 'AsyncFunction',
    }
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
 * @returns {Promise<Array<{ service: string, module: string, exported?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }> }>>} one entry per service.
 */
export async function capture(version = DEFAULT_VERSION, installedPackages) {
  if (installedPackages !== undefined) return captureInstalled(installedPackages)
  const scratch = mkdtempSync(join(tmpdir(), 'dshwp-shapes-'))
  /** @type {Array<{ service: string, module: string, exported?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }> }>} */
  const captured = []
  try {
    const packages = [...new Set(SERVICES.map(entry => entry.module))]
    /** @type {Map<string, string>} */
    const roots = new Map()
    for (const pkg of packages) {
      roots.set(pkg, fetchPackage(pkg, scratch, version))
    }
    for (const entry of SERVICES) {
      const root = /** @type {string} */ (roots.get(entry.module))
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      const main = typeof manifest.main === 'string' ? manifest.main : 'index.js'
      const module = await import(pathToFileURL(join(root, main)).href)
      const cls = classOf(module, entry.exported)
      if (cls === undefined) {
        captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported } })
        continue
      }
      captured.push({ service: entry.service, module: entry.module, exported: entry.exported ?? cls.name, shapes: shapesOf(cls.prototype) })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return captured
}

/**
 * Capture every service's shapes from an installed `@deepseek-ai` directory.
 *
 * @param {Record<string, string>} installedPackages Installed package name to package directory.
 * @returns {Promise<Array<{ service: string, module: string, exported?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }> }>>} one entry per service.
 */
async function captureInstalled(installedPackages) {
  /** @type {Array<{ service: string, module: string, exported?: string, shapes?: Record<string, { arity: number, returnsPromise: boolean }> }>} */
  const captured = []
  for (const entry of SERVICES) {
    const root = installedPackages[entry.module]
    if (root === undefined) {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported } })
      continue
    }
    const manifestPath = join(root, 'package.json')
    if (!existsSync(manifestPath)) {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported } })
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const main = typeof manifest.main === 'string' ? manifest.main : 'index.js'
    try {
      const module = await import(pathToFileURL(join(root, main)).href)
      const cls = classOf(module, entry.exported)
      if (cls === undefined) {
        captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported } })
        continue
      }
      captured.push({ service: entry.service, module: entry.module, exported: entry.exported ?? cls.name, shapes: shapesOf(cls.prototype) })
    } catch {
      captured.push({ service: entry.service, module: entry.module, ...entry.exported === undefined ? {} : { exported: entry.exported } })
    }
  }
  return captured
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
    lines.push(`export const ${entry.service.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}_METHOD_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {`)
    for (const method of methods) {
      const shape = entry.shapes[method]
      if (shape === undefined) {
        lines.push(`  // ${method}: not present on ${entry.module}@${version}`)
        continue
      }
      lines.push(`  ${method}: { arity: ${String(shape.arity)}, returnsPromise: ${String(shape.returnsPromise)} },`)
    }
    lines.push('}', '')
  }
  return lines.join('\n')
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const version = process.argv[2] ?? DEFAULT_VERSION
  const captured = await capture(version)
  for (const entry of captured) {
    if (entry.shapes === undefined) {
      process.stderr.write(`${entry.service}: no class found in ${entry.module}\n`)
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
}
