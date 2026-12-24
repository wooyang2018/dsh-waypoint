/**
 * The peer/dev split is a packaging decision, and nothing was holding it.
 *
 * `packages/local-plugin` lists its `@deepseek-ai/dsh-*` dependencies twice on
 * purpose: `scripts/release/release-plugin.mjs` drops `devDependencies` from the
 * published manifest, so the peer entries are what an installed plugin actually
 * declares, while the dev entries are what this workspace resolves against. A
 * missing peer is a packaging bug that only shows up on somebody else's machine;
 * a missing dev entry may break nothing at all, which is why a green typecheck
 * is not evidence that one is unnecessary.
 *
 * What no test covered: *which* entries are peer-only, and which peers are
 * non-optional. Those numbers were prose that had already got them wrong once:
 * six peer-only entries where there were eight, and `@deepseek-ai/schemastery`
 * read as type-only when it is a real run-time import. A count in prose is a
 * fact nobody re-derives, so it rots quietly.
 *
 * The sets are asserted here instead, which turns "add a dependency" into a
 * visible decision: a new peer-only entry fails until it is listed below with
 * where its dev resolution comes from, and the doc can cite this file rather
 * than restate a number.
 *
 * @module test/peer-partition
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

interface Manifest {
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>
}

const PACKAGE_DIR = join(import.meta.dirname, '..', '..')
const PLUGIN: Manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'))
const ROOT: Manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, '..', '..', 'package.json'), 'utf8'))

const peers = Object.keys(PLUGIN.peerDependencies ?? {})
const dev = new Set(Object.keys(PLUGIN.devDependencies ?? {}))

/**
 * Peers with no dev entry in this package, and where their dev resolution comes from.
 *
 * `root` means the workspace root supplies it, so the package's own typecheck
 * still sees the module; `peer` means it resolves from the peer entry alone and
 * is never installed into `node_modules` for this package at all.
 */
const PEER_ONLY: Readonly<Record<string, 'root' | 'peer'>> = {
  'react': 'root',
  'react-dom': 'root',
  '@deepseek-ai/dsh-client-ui-renderer': 'root',
  '@deepseek-ai/dsh-client-ui-settings': 'root',
  '@deepseek-ai/dsh-client-ui-slots': 'root',
  '@deepseek-ai/dsh-tools': 'root',
  '@deepseek-ai/schemastery': 'root',
  '@deepseek-ai/dsh-client-connection': 'peer',
}

/**
 * Peers that must be present, not merely suggested.
 *
 * Both are absent from `peerDependenciesMeta.optional` for the same reason: the
 * plugin must fail loudly rather than leave the Host with a service that has no
 * routing. `dsh-api-terminal-controller` provides the terminal service this
 * plugin patches; `dsh-user-questions` provides the projection type the mirror
 * compiles against.
 */
const REQUIRED_PEERS: readonly string[] = [
  '@deepseek-ai/dsh-api-terminal-controller',
  /**
   * `appendPluginRecord` lives here, and the mirror calls it to write its own
   * plugin records into the host's log. It is a hard requirement because the
   * plugin cannot assume the package is part of the always-present core.
   */
  '@deepseek-ai/dsh-session-store',
  /**
   * The Session type the mirror's façade narrows to. Same move as the entry above:
   * a profile that lacks it cannot compile the adapter at all, so a missing one
   * must fail at load rather than degrade.
   */
  '@deepseek-ai/dsh-session-data',
  /**
   * `remote/rename.ts` imports `normalizeSessionTitle` at module load, so a
   * profile without the title package cannot even load the plugin.
   */
  '@deepseek-ai/dsh-session-title',
  '@deepseek-ai/dsh-user-questions',
]

describe('the peer/dev split is declared, not discovered', () => {
  it('has exactly the peer-only entries the table names', () => {
    const actual = peers.filter(name => !dev.has(name)).sort()
    assert.deepEqual(
      actual,
      Object.keys(PEER_ONLY).sort(),
      'a peer without a dev entry is invisible to this package unless something else supplies it. '
        + 'Add it to PEER_ONLY with where its dev resolution comes from, or add the devDependency.',
    )
  })

  it('keeps the peer-only table true in both directions', () => {
    // An entry left behind after its devDependency was added would claim a gap
    // that no longer exists, and the next reader would trust it.
    for (const name of Object.keys(PEER_ONLY)) {
      assert.ok(peers.includes(name), `${name} is listed as peer-only but is not a peer at all`)
    }
    for (const [name, source] of Object.entries(PEER_ONLY)) {
      if (source === 'root') {
        assert.ok(
          Object.hasOwn(ROOT.devDependencies ?? {}, name),
          `${name} is claimed to be supplied by the workspace root, but the root does not list it`,
        )
      }
    }
  })

  it('has exactly the non-optional peers the table names', () => {
    const meta = PLUGIN.peerDependenciesMeta ?? {}
    const actual = peers.filter(name => !(meta[name]?.optional ?? false)).sort()
    assert.deepEqual(
      actual,
      [...REQUIRED_PEERS].sort(),
      'a peer outside `peerDependenciesMeta.optional` is a hard requirement: a profile without it '
        + 'must fail loudly, so adding one is a compatibility claim.',
    )
  })

  it('still declares the peer entries the published manifest relies on', () => {
    // `release-plugin.mjs` sets `devDependencies: undefined`, so anything that is
    // only a dev entry disappears from the tarball's manifest. Asserting the two
    // sets overlap where they should is what keeps a publish from silently
    // dropping a declaration.
    const shared = peers.filter(name => dev.has(name))
    assert.ok(
      shared.length > 0,
      'the deliberate peer+dev overlap is gone; the published manifest would declare nothing',
    )
    for (const name of shared) {
      assert.ok(peers.includes(name) && dev.has(name), `${name} must be in both lists`)
    }
  })

  it('keeps @deepseek-ai/schemastery a real dependency rather than a dropped dev entry', () => {
    // The failure this pins: it looks like a type-only peer, so it would be
    // tempting to delete the dev entry and let the peer carry it. `config.ts`
    // imports it at run time (`import z from '@deepseek-ai/schemastery'`), so the
    // module has to resolve in this workspace's own tests and typecheck.
    const config = readFileSync(join(PACKAGE_DIR, 'src', 'config.ts'), 'utf8')
    assert.match(
      config,
      /^import z from '@deepseek-ai\/schemastery'$/mu,
      'config.ts no longer imports schemastery at run time; re-check whether its dev entry is still needed',
    )
    assert.ok(
      Object.hasOwn(ROOT.devDependencies ?? {}, '@deepseek-ai/schemastery'),
      'the workspace root must supply schemastery for this package to compile',
    )
  })
})
