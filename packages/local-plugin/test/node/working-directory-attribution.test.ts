import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WorkspaceAttribution } from '../../src/mirror/attribution.ts'

describe('replayed working directory attribution', () => {
  it('records rc5 workspace-root/change and ignores the retired working-directory/change', () => {
    const record = {
      id: 'w1',
      hostId: 'h',
      kind: 'workspace',
      anchor: '/local/anchor',
      remoteRoot: '/work/proj',
    }
    const attribution = new WorkspaceAttribution({
      ctx: {} as never,
      clock: { now: () => 0, stamp: () => new Date(0).toISOString() },
      records: () => [record as never],
      sessionRecords: () => [],
      runtimes: () => [],
      isRemoved: () => false,
    })
    attribution.noteReplayedDirectory('h', {
      seq: 1,
      type: 'workspace-root/change',
      data: { cwd: '/work/proj/sub' },
    } as never)
    assert.equal(attribution.mintedContextForPath('/work/proj/sub')?.hostId, 'h')
    attribution.noteReplayedDirectory('h', {
      seq: 2,
      type: 'working-directory/change',
      data: { cwd: '/work/proj/old' },
    } as never)
    assert.equal(attribution.mintedContextForPath('/work/proj/old'), undefined)
  })
})
