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
    localDshVersion: '0.2.2-rc.5',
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
    // Both variables and the provider overlay are read only when the process
    // starts. A restart that dropped them would bring the host back healthy and
    // unable to answer a single prompt, which is a worse failure than the one it
    // replaced.
    const { service, host, calls } = await fixture()
    try {
      await assert.rejects(service.restart(host.id))
      const restart = calls[0]?.options ?? {}
      assert.equal(restart.modelBaseUrl, 'https://api.deepseek.com/anthropic')
      assert.equal(restart.modelApiKey, 'sk-local-test')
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
      localDshVersion: '0.2.2-rc.5',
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
