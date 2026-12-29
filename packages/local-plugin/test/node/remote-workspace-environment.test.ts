/**
 * The environment refusal codes survive the local service boundary.
 *
 * The browser dialog classifies a failed folder save by the owning Host's rc.1
 * code. `RemoteHostsService` wraps every remote `RemoteProtocolError` in a local
 * `LocalError`, keeping the remote code under `details.remoteCode` together
 * with the remote details (for `resources-invalid`, the list the caller sent).
 * This pins that preservation for the two environment codes the dialog branches
 * on; the dialog's own mapping is covered in `test/client/`.
 *
 * @module test/remote-workspace-environment
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  PROTOCOL_VERSION,
  RemoteProtocolError,
  httpStatusForCode,
} from '@dsh-waypoint/protocol'
import { remoteFailureFor } from '../../src/service.ts'

describe('environment refusal codes across the local boundary', () => {
  it('keeps workspace/environment-resources-invalid and the sent resources', () => {
    const failure = remoteFailureFor(new RemoteProtocolError({
      code: 'workspace/environment-resources-invalid',
      message: 'environment directory does not resolve',
      details: { resources: [{ kind: 'dir', path: '/srv/missing' }] },
    }))
    assert.equal(failure.code, 'agent/error')
    assert.equal(failure.details.remoteCode, 'workspace/environment-resources-invalid')
    assert.deepEqual(failure.details.resources, [{ kind: 'dir', path: '/srv/missing' }])
  })

  it('keeps workspace/environment-not-found and workspace/not-found', () => {
    for (const code of ['workspace/environment-not-found', 'workspace/not-found'] as const) {
      const failure = remoteFailureFor(new RemoteProtocolError({
        code,
        message: `${code} message`,
        details: { environmentId: 'env-1' },
      }))
      assert.equal(failure.code, 'agent/error')
      assert.equal(failure.details.remoteCode, code)
    }
  })

  it('maps the new codes to the same HTTP statuses as the stock controller', () => {
    assert.equal(httpStatusForCode('workspace/environment-not-found'), 404)
    assert.equal(httpStatusForCode('workspace/environment-resources-invalid'), 400)
    assert.equal(httpStatusForCode('workspace/not-found'), 404)
  })

  it('declares workspace.environment in the protocol capability union', () => {
    // Wire *types*, so there is no runtime list; this pins the spelling the
    // agent advertises and the local service checks.
    const capability: import('@dsh-waypoint/protocol').AgentCapability = 'workspace.environment'
    assert.equal(capability, 'workspace.environment')
    assert.equal(PROTOCOL_VERSION, PROTOCOL_VERSION)
  })
})
