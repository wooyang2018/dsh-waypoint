/**
 * The restart button restarts the deployment the host actually has.
 *
 * It used to run `systemctl --user restart dsh-waypoint-agent.service` over
 * SSH. That command is correct only for a `systemd` deployment: a host with no
 * reachable user manager — a container, most commonly — is a `nohup` deployment
 * the install path had already fallen back to, so every click failed with a bare
 * `exit 4` whose only advice was to reinstall. That is minutes of `npm install`
 * to restart a process that is running right there.
 *
 * Both halves are asserted here because the defect was the seam between them:
 * the service has to reach the provisioner's restart (which reads the host's
 * start mode), and it has to hand over the model environment the process reads
 * only at startup, or the host comes back without credentials.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { resolveConfig } from '../../src/config.ts'
import { LocalError } from '../../src/errors.ts'
import type { RemoteProvisioner } from '../../src/remote/provisioner.ts'
import { RemoteHostsService } from '../../src/service.ts'

const temporary: string[] = []

after(async () => {
  await Promise.all(temporary.map(dir => rm(dir, { recursive: true, force: true })))
})

/** Cordis stand-in: no config editor, so nothing is mirrored from this profile. */
function fakeContext() {
  return {
    get: () => undefined,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    emit() {},
  } as never
}

/** Records what the service asked the remote to do. */
function fakeProvisioner() {
  const calls: { readonly kind: 'install' | 'restart'; readonly options: Record<string, unknown> }[] = []
  const provisioner = {
    restartRemote: async (_target: unknown, options: Record<string, unknown> = {}) => {
      calls.push({ kind: 'restart', options })
    },
    ensureInstalled: async (_target: unknown, options: Record<string, unknown> = {}) => {
      calls.push({ kind: 'install', options })
    },
  }
  return { calls, provisioner: provisioner as unknown as RemoteProvisioner }
}

/** Build a service with one unconnected host over an isolated state directory. */
async function fixture(provisioner?: RemoteProvisioner) {
  const home = await mkdtemp(join(tmpdir(), 'dshwp-restart-'))
  temporary.push(home)
  const stateDir = join(home, 'waypoint')
  const config = resolveConfig(
    {
      stateDir,
      sshConfigPath: join(home, 'ssh-config'),
      autoProvision: false,
      // The host is unreachable on purpose: the restart is what the assertions
      // are about, and the connect that follows it fails fast.
      probeTimeoutMs: 1_000,
      connectTimeoutMs: 1_000,
    },
    { DSH_HOME: home },
  )
  const fake = fakeProvisioner()
  const service = new RemoteHostsService(fakeContext(), config, {
    localDshVersion: '0.3.0-rc.2',
    resolveModelKey: async () => 'sk-local-test',
    provisioner: provisioner ?? fake.provisioner,
    // The fixture host is unreachable, so the readiness probe can never answer.
    // The restart script's own wait is what the product relies on; a test that
    // sat out the full 90 s margin would measure the clock, not the code.
    restartReadyTimeoutMs: 0,
  })
  await service.start()
  const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
  return { service, host, calls: fake.calls }
}

describe('restart remote DSH', () => {
  it('restarts through the provisioner instead of a systemd command of its own', async () => {
    // The provisioner's restart reads the host's start mode and renders the
    // matching script, which is the whole fix: a `nohup` host is restarted by
    // re-running its nohup launch, not by a systemd command that cannot work.
    const { service, host, calls } = await fixture()
    try {
      // The restart itself succeeds; the connect that follows fails, because the
      // fixture host is not reachable.
      await assert.rejects(service.restart(host.id))
      assert.deepEqual(calls.map(call => call.kind), ['restart'], 'a restart must not install')
    } finally {
      await service.dispose()
    }
  })

  it('re-publishes the model environment the restarting process reads at startup', async () => {
    // The proxy environment is read only when the process starts. A restart that
    // dropped it would bring the host back healthy and unable to answer a single
    // prompt, which is a worse failure than the one it replaced.
    const { service, host, calls } = await fixture()
    try {
      await assert.rejects(service.restart(host.id))
      const restart = calls[0]?.options ?? {}
      assert.equal(restart.modelBaseUrl, 'http://127.0.0.1:47821')
      assert.equal(typeof restart.modelApiKey, 'string')
      assert.notEqual(restart.modelApiKey, 'sk-local-test', 'the remote must never receive the real key')
    } finally {
      await service.dispose()
    }
  })

  it('falls back to a real install when the host has no runtime to restart', async () => {
    // `install/runtime-missing` is the restart script's own code for "there is no
    // `dsh` at the prefix I was told about". Only a reinstall repairs that, so the
    // button follows it rather than reporting a restart that can never succeed.
    const home = await mkdtemp(join(tmpdir(), 'dshwp-restart-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false, probeTimeoutMs: 1_000, connectTimeoutMs: 1_000 },
      { DSH_HOME: home },
    )
    const calls: string[] = []
    const provisioner = {
      restartRemote: async () => {
        calls.push('restart')
        throw new LocalError('agent/unavailable', 'dsh is missing', {
          details: { installerCode: 'install/runtime-missing' },
        })
      },
      ensureInstalled: async () => {
        calls.push('install')
      },
    } as unknown as RemoteProvisioner
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => 'sk-local-test',
      provisioner,
      restartReadyTimeoutMs: 0,
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await assert.rejects(service.restart(host.id))
      assert.deepEqual(calls, ['restart', 'install'])
    } finally {
      await service.dispose()
    }
  })
})

describe('host state after an action fails', () => {
  it('schedules a reconnect when the restart itself fails', async () => {
    // `provision`, `upgrade` and the model-source switch all schedule a reconnect
    // from their catch. A restart that did not meant a transient failure — an SSH
    // hiccup during the script, a host that was slow to come back — parked the
    // host in `error` until someone clicked again, which is the outcome a restart
    // button exists to avoid.
    const home = await mkdtemp(join(tmpdir(), 'dshwp-restart-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false, probeTimeoutMs: 1_000, connectTimeoutMs: 1_000 },
      { DSH_HOME: home },
    )
    const provisioner = {
      restartRemote: async () => {
        throw new LocalError('agent/unavailable', 'the restart script could not reach the host')
      },
      ensureInstalled: async () => {},
    } as unknown as RemoteProvisioner
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => 'sk-local-test',
      provisioner,
      restartReadyTimeoutMs: 0,
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await assert.rejects(service.restart(host.id))
      const view = service.list().find(candidate => candidate.id === host.id)
      // `#scheduleReconnect` moves the row to `connecting` and arms the retry; the
      // failure itself stays readable on `error`/`errorCode` while it counts down,
      // which is why the assertion is about the retry and not about the phase.
      assert.equal(view?.phase, 'connecting')
      assert.notEqual(view?.retry, null, 'a transient restart failure is retried')
      assert.equal(view?.retry?.attempt, 1)
      assert.equal(view?.errorCode, 'agent/unavailable', 'and the cause is still on the row')
    } finally {
      await service.dispose()
    }
  })

  it('clears the retry countdown and the progress detail on disconnect', async () => {
    // The card renders `retry` before `detail`, so a disconnected host that kept
    // either would show a countdown for a reconnect `#clearReconnect` had just
    // cancelled, and then the stage it was in when it stopped. `#scheduleReconnect`
    // already clears both together when it gives up; disconnect had the same
    // requirement and missed it.
    // A provisioner whose restart *itself* fails, so the row carries the retry
    // and the stage that disconnect has to clear. `fixture()`'s stub succeeds and
    // the failure lands in the connect that follows, which is a different path.
    const home = await mkdtemp(join(tmpdir(), 'dshwp-restart-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false, probeTimeoutMs: 1_000, connectTimeoutMs: 1_000 },
      { DSH_HOME: home },
    )
    const failing = {
      restartRemote: async () => {
        throw new LocalError('agent/unavailable', 'the restart script could not reach the host')
      },
      ensureInstalled: async () => {},
    } as unknown as RemoteProvisioner
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => 'sk-local-test',
      provisioner: failing,
      restartReadyTimeoutMs: 0,
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await assert.rejects(service.restart(host.id))
      const retrying = service.list().find(candidate => candidate.id === host.id)
      assert.notEqual(retrying?.retry, null, 'a failed restart leaves a scheduled retry')
      assert.notEqual(retrying?.detail, null, 'and the stage it failed in')

      const disconnected = await service.disconnect(host.id)
      assert.equal(disconnected.phase, 'disconnected')
      assert.equal(disconnected.retry, null, 'no countdown for a reconnect that was cancelled')
      assert.equal(disconnected.detail, null, 'no progress stage for work that is not running')
      assert.equal(disconnected.error, null)
    } finally {
      await service.dispose()
    }
  })
})

describe('the paused-provisioning surface', () => {
  it('starts with no install-blocked code, so the card has nothing to explain', async () => {
    // The field exists so the card can say "retrying is suppressed, and by what".
    // A fresh host must not show that sentence: an absent record and a cleared one
    // have to look the same, or every host would claim its provisioning is paused.
    const { service, host } = await fixture()
    try {
      const view = service.list().find(candidate => candidate.id === host.id)
      assert.equal(view?.installBlocked, null)
    } finally {
      await service.dispose()
    }
  })

  it('drops the record when the host is removed, so re-adding starts clean', async () => {
    // The id is derived from the SSH destination, so a re-add of the same target
    // inherits the record unless removal drops it — and the user who removes a host
    // is the one who has just changed something about it. A retry budget or a
    // suppression record that outlived the host would make that fix look ignored.
    const home = await mkdtemp(join(tmpdir(), 'dshwp-restart-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false, probeTimeoutMs: 1_000, connectTimeoutMs: 1_000 },
      { DSH_HOME: home },
    )
    const provisioner = { restartRemote: async () => {}, ensureInstalled: async () => {} } as unknown as RemoteProvisioner
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => 'sk-local-test',
      provisioner,
      restartReadyTimeoutMs: 0,
    })
    try {
      await service.start()
      const first = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await service.remove(first.id)
      assert.equal(service.list().some(candidate => candidate.id === first.id), false)
      const again = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      assert.equal(again.id, first.id, 'the id is derived from the destination')
      assert.equal(again.installBlocked, null, 'a re-added host starts with no suppression')
    } finally {
      await service.dispose()
    }
  })
})
