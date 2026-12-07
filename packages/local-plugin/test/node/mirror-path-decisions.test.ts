/**
 * Which namespace a directory name belongs to, proved without the host's spelling.
 *
 * The defect these cases exist for shipped in 1.4.0: a forwarded subagent start
 * asked "does this path begin with `/`" before asking which local anchor owns it,
 * and on POSIX the anchor *is* such a path. The suite that covered it stayed green
 * on the machine it was written on, because a Windows anchor begins with a drive
 * letter, so the failing shape only ever appeared on a Linux CI host. That is why
 * the decision is a pure function taking the platform: the POSIX shape is provable
 * from any host now.
 *
 * The world here is a map rather than the real attribution, for the same reason:
 * a fixture whose inputs come from `tmpdir()` proves the host's spelling, not the
 * rule.
 *
 * @module test/mirror-path-decisions
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { anchorContains, classifyDirectory } from '../../src/mirror/anchor-path.ts'
import type { DirectoryWorld } from '../../src/mirror/anchor-path.ts'
import { canonicalPath } from '../../src/mirror/util.ts'

/** The remote root every fixture workspace stands in for. */
const REMOTE_ROOT = '/srv/project'

/** A label that does not exist on any host, so the local disk cannot resolve it. */
const ANCHORS = '/dsh-waypoint-test/anchors'

/** The POSIX anchor: absolute here, which is what made the 1.4.0 ordering wrong. */
const POSIX_ANCHOR = `${ANCHORS}/host-1/ws-1`

/** The Windows anchor: absolute by drive letter, the shape a Windows run proves. */
const WINDOWS_ANCHOR = 'C:\\dsh-waypoint-test\\anchors\\host-1\\ws-1'

/**
 * A world whose anchors are fixed entries, so nothing touches the filesystem.
 *
 * @param anchors Anchor path to its host and remote root.
 * @returns a {@link DirectoryWorld} answering from that map.
 */
function world(anchors: Record<string, { hostId: string; remoteRoot: string }>): DirectoryWorld {
  /** Both namespaces in one spelling, as the real attribution compares them. */
  const normalized = (path: string): string => path.split('\\').join('/')
  return {
    remoteFileContext(path) {
      const asked = normalized(path)
      for (const [anchor, workspace] of Object.entries(anchors)) {
        const base = normalized(anchor).replace(/\/+$/u, '')
        if (asked === base || asked.startsWith(`${base}/`)) {
          return { hostId: workspace.hostId, remoteRoot: workspace.remoteRoot, anchor }
        }
      }
      return undefined
    },
  }
}

/** One host's workspace, as the fixtures below describe it. */
const HOST_1: DirectoryWorld = world({ [POSIX_ANCHOR]: { hostId: 'host-1', remoteRoot: REMOTE_ROOT } })

describe('the namespace of a directory name', () => {
  it('is the anchor when a local anchor owns it — on every platform', () => {
    // The regression: a leading `/` is not evidence of the remote world, because
    // on POSIX the anchor itself is spelled that way.
    for (const platform of ['win32', 'linux'] as const) {
      const classified = classifyDirectory(`${POSIX_ANCHOR}/packages/app`, platform, HOST_1)
      assert.equal(classified.kind, 'anchor', `${platform}: the anchor must win over the leading slash`)
      if (classified.kind !== 'anchor') return
      assert.equal(classified.remotePath, `${REMOTE_ROOT}/packages/app`)
      assert.equal(classified.workspace.hostId, 'host-1')
    }
  })

  it('translates a Windows anchor below it, on every platform', () => {
    const workspace: DirectoryWorld = world({
      [WINDOWS_ANCHOR]: { hostId: 'host-1', remoteRoot: REMOTE_ROOT },
    })
    for (const platform of ['win32', 'linux'] as const) {
      const classified = classifyDirectory(`${WINDOWS_ANCHOR}\\src`, platform, workspace)
      assert.equal(classified.kind, 'anchor', platform)
      if (classified.kind !== 'anchor') return
      assert.equal(classified.remotePath, `${REMOTE_ROOT}/src`)
    }
  })

  it('maps the anchor itself, and drops a trailing separator', () => {
    const withSlash = classifyDirectory(`${POSIX_ANCHOR}/`, 'win32', HOST_1)
    assert.equal(withSlash.kind, 'anchor')
    if (withSlash.kind !== 'anchor') return
    assert.equal(withSlash.remotePath, REMOTE_ROOT)
  })

  it('is the host\'s when no anchor owns a POSIX path, and says whether this machine could hold it', () => {
    const linux = classifyDirectory('/srv/project/src', 'linux', world({}))
    assert.deepEqual(linux, { kind: 'remote', path: '/srv/project/src', localPossible: true })
    const windows = classifyDirectory('/srv/project/src', 'win32', world({}))
    assert.deepEqual(windows, { kind: 'remote', path: '/srv/project/src', localPossible: false })
  })

  it('is unknown for a spelling that cannot name the remote world', () => {
    for (const path of ['packages/app', '', 'C:\\project', '\\\\server\\share\\x']) {
      assert.deepEqual(classifyDirectory(path, 'win32', world({})), { kind: 'unknown', path })
    }
  })

  it('answers the anchor of another host rather than refusing here', () => {
    // Whether that other host is acceptable is the caller's decision: the subagent
    // start refuses it, and `workingDirectory.set` refuses it, but the namespace
    // question itself is only "which anchor owns this".
    const world2: DirectoryWorld = world({
      '/dsh-waypoint-test/anchors/host-2/ws-9': { hostId: 'host-2', remoteRoot: '/srv/other' },
    })
    const classified = classifyDirectory('/dsh-waypoint-test/anchors/host-2/ws-9/x', 'linux', world2)
    assert.equal(classified.kind, 'anchor')
    if (classified.kind !== 'anchor') return
    assert.equal(classified.workspace.hostId, 'host-2')
  })

  it('translates a missing suffix that reaches the anchor through a link', t => {
    // The shape macOS produces for `/var` (and Windows for a junction): the world
    // matches the *resolved* anchor, while the caller holds a spelling that reaches
    // it through the link and names a file that does not exist yet.
    const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-decisions-'))
    try {
      mkdirSync(join(root, 'target'), { recursive: true })
      const link = join(root, 'link')
      try {
        symlinkSync(join(root, 'target'), link, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        t.skip('this host cannot create a directory link without elevation')
        return
      }
      const anchor = canonicalPath(join(root, 'target'))
      // A world that only knows the resolved spelling, which is what attribution
      // produces (it canonicalizes the record's anchor *and* the path it is asked
      // about), so this double has to resolve the query the same way.
      const throughLink: DirectoryWorld = {
        remoteFileContext(path) {
          return anchorContains(anchor, canonicalPath(path))
            ? { hostId: 'host-1', remoteRoot: REMOTE_ROOT, anchor }
            : undefined
        },
      }
      const classified = classifyDirectory(join(link, 'missing', 'file.ts'), process.platform, throughLink)
      assert.equal(classified.kind, 'anchor')
      if (classified.kind !== 'anchor') return
      assert.equal(classified.remotePath, `${REMOTE_ROOT}/missing/file.ts`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
