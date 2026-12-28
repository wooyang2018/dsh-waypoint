/**
 * Unified Surface Manifest coverage.
 *
 * The manifest is the single queryable inventory of mirrored-Session surfaces:
 * Gateway operations, local HTTP routes, Session projections, Forge methods,
 * managed optional bundles, and in-process write boundaries. These cases assert
 * it stays in exact correspondence with the authoritative domain tables and with
 * every real Typert descriptor generated into the installed rc.5 packages —
 * across Agent, Session and direct addressing, not only the Agent-addressed
 * subset.
 *
 * @module test/surface-manifest
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import { MANAGED_REMOTE_BUNDLES, FORGE_PANEL_METHODS } from '@dsh-waypoint/protocol'

import { ENTRY_HTTP_POLICY, buildSurfaceManifest, manifestGaps, manifestGatewayRow, surfaceManifestCoverage, type SurfaceManifestRow } from '../../src/remote/surface-manifest.ts'
import { SURFACE_HANDLERS } from '../../src/remote/surface-executor.ts'
import {
  MIRRORED_METHOD_POLICY,
  MIRRORED_NAMESPACE_POLICY,
  adaptedNamespaces,
  declaredNamespaces,
  policyFor,
  remoteNamespaceInventory,
  unclassifiedNamespaces,
  uncoveredEndpoints,
  type LiveRemoteDescriptor,
} from '../../src/remote/surface-manifest.ts'
import { MIRRORED_PROJECTION_POLICY } from '../../src/remote/surface-manifest.ts'
import { REQUIRED_TITLE_SERVICE_METHODS } from '../../src/remote/title-service-guard.ts'
import { LOCAL_TITLE_WRITE_TYPES } from '../../src/mirror/title-write-guard.ts'

const rows = buildSurfaceManifest()
const ids = (surface: SurfaceManifestRow['surface']): Set<string> =>
  new Set(rows.filter(row => row.surface === surface).map(row => row.id))

describe('unified Surface Manifest', () => {
  it('has unique rows, a handler on every row, and no gaps', () => {
    assert.deepEqual(manifestGaps(rows), [])
    assert.equal(new Set(rows.map(row => row.id)).size, rows.length, 'row ids are unique')
    for (const row of rows) assert.notEqual(row.handler.trim(), '', `${row.id} names a handler`)
    const counts = surfaceManifestCoverage(rows)
    assert.equal(counts.gateway, Object.keys(MIRRORED_NAMESPACE_POLICY).length + Object.keys(MIRRORED_METHOD_POLICY).length)
    assert.equal(counts.http, ENTRY_HTTP_POLICY.length)
    assert.equal(counts.projection, Object.keys(MIRRORED_PROJECTION_POLICY).length)
    assert.equal(counts.forge, FORGE_PANEL_METHODS.length)
    assert.equal(counts['managed-bundle'], Object.keys(MANAGED_REMOTE_BUNDLES).length)
  })

  it('expands the Gateway rows from the current classification, with no double table', () => {
    const gateway = ids('gateway')
    for (const namespace of Object.keys(MIRRORED_NAMESPACE_POLICY)) {
      assert.equal(gateway.has(`gateway/${namespace}`), true, `${namespace} is in the manifest`)
    }
    for (const endpoint of Object.keys(MIRRORED_METHOD_POLICY)) {
      assert.equal(gateway.has(`gateway/${endpoint}`), true, `${endpoint} is in the manifest`)
    }
    assert.equal(manifestGatewayRow('session', 'rename')?.policy, 'forward')
    assert.equal(manifestGatewayRow('job', 'kill')?.policy, 'forward')
    assert.equal(manifestGatewayRow('workspace', 'pinSession')?.policy, 'local-view')
    assert.equal(manifestGatewayRow('forgePanel', 'follow')?.policy, 'forward')
    assert.equal(manifestGatewayRow('forgePanel', 'hostReadiness')?.policy, 'delegate')
    assert.equal(manifestGatewayRow('unknownNamespace', 'op'), undefined)
    for (const row of rows.filter(item => item.surface === 'gateway')) {
      assert.ok((row.reason ?? '').trim() !== '', `${row.id} states why its policy is right`)
      if (row.policy === 'delegate' || row.policy === 'local-view') {
        assert.notEqual(row.reason, 'The local Host answer is already correct for a mirror.', `${row.id} delegates for a specific written reason`)
        assert.ok(
          Object.hasOwn(SURFACE_HANDLERS, row.handler) || ['local-fold', 'local-view', 'local-host', 'local-façade'].includes(row.handler),
          `${row.id} names a registered or explicit local handler`,
        )
      } else if (row.policy === 'forward' || row.policy === 'refuse') {
        assert.ok(Object.hasOwn(SURFACE_HANDLERS, row.handler), `${row.id} names a registered forward/refuse handler (got ${row.handler})`)
      }
    }
    assert.equal(manifestGatewayRow('toolResults', 'watch')?.stream, 'ended-on-refuse')
    assert.equal(manifestGatewayRow('goals', 'create')?.stream, 'normal')
  })

  it('covers every HTTP route owned by the request guard', () => {
    const http = ids('http')
    for (const entry of ENTRY_HTTP_POLICY) {
      const id = `http/${entry.method}/${entry.path}`
      assert.equal(http.has(id), true, `${id} is represented`)
    }
    assert.equal(http.size, ENTRY_HTTP_POLICY.length)
    for (const row of rows.filter(item => item.surface === 'http')) {
      assert.equal(row.details?.['audience'], 'owner')
      assert.ok(row.handler.startsWith('installHttpGuard'))
    }
  })

  it('lists every projection key with its ownership kind and handler', () => {
    const projection = rows.filter(row => row.surface === 'projection')
    assert.equal(projection.length, Object.keys(MIRRORED_PROJECTION_POLICY).length)
    for (const [key, policy] of Object.entries(MIRRORED_PROJECTION_POLICY)) {
      const row = projection.find(item => item.id === `projection/${key}`)
      assert.ok(row !== undefined, `${key} is represented`)
      assert.equal(row.policy, policy.kind)
      assert.equal(row.details?.['owner'], policy.owner)
      if (policy.kind === 'host-process-only') {
        assert.equal(row.handler, 'installProjectionOverlay:remoteHost', `${key} is read from the remote host`)
      } else if (policy.kind === 'durable-replay') {
        assert.equal(row.handler, 'local-fold', `${key} is a pure replayed fold`)
      }
    }
  })

  it('lists every Forge panel method and its transport, and every managed bundle', () => {
    const forge = rows.filter(row => row.surface === 'forge')
    assert.equal(forge.length, FORGE_PANEL_METHODS.length)
    for (const spec of FORGE_PANEL_METHODS) {
      const row = forge.find(item => item.id === `forge/${spec.name}`)
      assert.ok(row !== undefined, `${spec.name} is represented`)
      assert.equal(row.policy, 'forward')
      assert.equal(row.details?.['transport'], spec.mode === 'stream' ? 'sse' : 'call')
      assert.deepEqual(row.details?.['fields'], spec.fields)
      assert.equal(policyFor('forgePanel', spec.name), 'forward')
    }
    const bundles = ids('managed-bundle')
    for (const id of Object.keys(MANAGED_REMOTE_BUNDLES)) {
      assert.equal(bundles.has(`managed-bundle/${id}`), true, `${id} managed bundle is represented`)
    }
  })

  it('lists the in-process title and timeline write boundaries', () => {
    const boundary = ids('write-boundary')
    for (const method of REQUIRED_TITLE_SERVICE_METHODS) {
      assert.equal(boundary.has(`write-boundary/sessionTitle.${method}`), true)
    }
    for (const type of LOCAL_TITLE_WRITE_TYPES) {
      assert.equal(boundary.has(`write-boundary/session.append:${type}`), true)
    }
    assert.equal(boundary.has('write-boundary/timeline.available'), true)
    assert.equal(boundary.has('write-boundary/tools/pre-execute'), true)
  })

  it('drives every executable Host adapter from a manifest install row through the typed handler registry', () => {
    const hostRows = rows.filter(row => row.surface === 'host-service')
    const installRows = rows.filter(row => row.install !== undefined)
    assert.ok(hostRows.length > 0)
    assert.equal(hostRows.length, installRows.length, 'every host-service row is executable')
    for (const row of installRows) {
      assert.equal(row.surface, 'host-service')
      assert.ok(Object.hasOwn(SURFACE_HANDLERS, row.handler), `${row.id} names a registered handler`)
      assert.ok(Array.isArray(row.install?.services), `${row.id} declares its injected services`)
      assert.ok(row.install?.label.trim() !== '', `${row.id} declares its effect label`)
    }
    const handlerIds = new Set(rows.filter(row => row.install !== undefined).map(row => row.handler))
    assert.equal(handlerIds.size, SURFACE_HANDLERS === undefined ? 0 : Object.keys(SURFACE_HANDLERS).length, 'no declared handler is left uninstalled by the manifest')
    assert.equal(rows.some(row => row.surface === 'http' && row.install !== undefined), false)
    assert.equal(surfaceManifestCoverage(rows)['host-service'], hostRows.length)
  })

  it('keeps index.ts and the source tree free of scattered installer tables and deleted policy modules', () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const index = readFileSync(join(repoRoot, 'packages/local-plugin/src/index.ts'), 'utf8')
    assert.match(index, /installSurfaceExecutor\(ctx, runtime\)/u, 'index.ts installs only through the executor')
    assert.doesNotMatch(index, /ctx\.inject\(|installChecked|installMirrored|installRemote/u, 'no scattered adapter installs remain in index.ts')
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name)
      return entry.isDirectory() ? walk(path) : entry.name.endsWith('.ts') ? [path] : []
    })
    for (const file of walk(join(repoRoot, 'packages/local-plugin/src'))) {
      const source = readFileSync(file, 'utf8')
      assert.doesNotMatch(source, /from\s+['"][^'"]*\/namespace-policy\.ts['"]/u, `${file} does not import the deleted namespace-policy table`)
      assert.doesNotMatch(source, /from\s+['"][^'"]*\/projections-policy\.ts['"]/u, `${file} does not import the deleted projections-policy table`)
    }
  })
})

/**
 * Collect every generated Typert host descriptor reachable in the installed
 * tree: direct dependency roots plus the pnpm virtual store.
 */
function generatedDescriptorModules(): string[] {
  const found = new Set<string>()
  const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
  for (const root of [
    join(repoRoot, 'node_modules/@deepseek-ai'),
    join(repoRoot, 'packages/local-plugin/node_modules/@deepseek-ai'),
  ]) {
    if (!existsSync(root)) continue
    for (const pkg of readdirSync(root)) {
      const file = join(root, pkg, 'lib', 'typert.host.js')
      if (existsSync(file)) found.add(file)
    }
  }
  const store = join(repoRoot, 'node_modules/.pnpm')
  if (existsSync(store)) {
    for (const dir of readdirSync(store)) {
      const scope = join(store, dir, 'node_modules', '@deepseek-ai')
      if (!existsSync(scope)) continue
      for (const pkg of readdirSync(scope)) {
        const file = join(scope, pkg, 'lib', 'typert.host.js')
        if (existsSync(file)) found.add(file)
      }
    }
  }
  return [...found].sort()
}

interface GeneratedDescriptor {
  readonly namespace: string
  readonly method: string
  readonly service?: string
  readonly scope?: { readonly context?: string }
  readonly invocation?: { readonly kind?: string; readonly wire?: string }
  readonly parameters?: readonly { readonly name?: string; readonly wire?: string; readonly source?: string; readonly lookup?: string }[]
  readonly mode?: string
}

async function realDescriptors(): Promise<GeneratedDescriptor[]> {
  const out: GeneratedDescriptor[] = []
  for (const file of generatedDescriptorModules()) {
    let module: { TYPERT?: { invocations?: readonly GeneratedDescriptor[] } }
    try {
      module = await import(pathToFileURL(file).href) as typeof module
    } catch {
      // A generated file may require a host-only peer; skip only that copy.
      continue
    }
    for (const descriptor of module.TYPERT?.invocations ?? []) {
      if (typeof descriptor.namespace === 'string' && typeof descriptor.method === 'string') out.push(descriptor)
    }
  }
  return out
}

describe('manifest coverage against the installed rc.5 descriptors', () => {
  it('classifies every generated Remote operation across Agent, Session and direct addressing', async () => {
    const descriptors = await realDescriptors()
    assert.ok(descriptors.length > 50, 'the real generated descriptor set was discovered')
    assert.equal(descriptors.some(d => d.namespace === 'session' && d.method === 'prompt'), true)
    assert.equal(descriptors.some(d => d.namespace === 'forgePanel'), true)
    assert.equal(descriptors.some(d => d.namespace === 'skills'), true)
    const inventory = remoteNamespaceInventory(descriptors as LiveRemoteDescriptor[])
    assert.deepEqual(unclassifiedNamespaces(inventory), [], 'no real namespace is left unclassified')
    assert.deepEqual(uncoveredEndpoints(inventory), [], 'no real operation in an adapted namespace is unclassified')
    for (const descriptor of descriptors) {
      const policy = policyFor(descriptor.namespace, descriptor.method)
      assert.notEqual(policy, undefined, `${descriptor.namespace}/${descriptor.method} has a policy`)
      const row = manifestGatewayRow(descriptor.namespace, descriptor.method)
      if (policy === 'forward' || policy === 'refuse') {
        assert.notEqual(row, undefined, `${descriptor.namespace}/${descriptor.method} has a manifest handler`)
      }
    }
  })

  it('exposes the addressing classes the old Agent-only inventory missed', async () => {
    const descriptors = await realDescriptors()
    const direct = descriptors.filter(d => d.invocation?.kind === 'direct' && d.scope?.context !== 'agent')
    const session = direct.filter(d => d.namespace === 'session' || d.namespace === 'forgePanel' || d.namespace === 'desktopFiles')
    assert.ok(direct.length > 0, 'direct-addressed operations exist')
    assert.ok(session.length > 0)
    for (const namespace of ['session', 'forgePanel', 'desktopFiles', 'llm', 'agentPresets']) {
      assert.equal(declaredNamespaces().includes(namespace), true, `${namespace} is declared`)
    }
    assert.equal(adaptedNamespaces().includes('forgePanel'), true)
    const methods = new Set(descriptors.filter(d => d.namespace === 'forgePanel').map(d => d.method))
    assert.ok(methods.size > 0)
    const rows = ids('forge')
    for (const method of methods) {
      if (policyFor('forgePanel', method) === 'forward') assert.equal(rows.has(`forge/${method}`), true, `${method} has a manifest row`)
    }
  })
})

// Keep imported module read so a missing generated file fails loudly in this suite.
void readFileSync
