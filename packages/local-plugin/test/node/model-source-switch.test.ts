/**
 * A model-source switch restarts the host instead of reinstalling it.
 *
 * Both paths reach the host over SSH and differ only in the script they run, so
 * the provisioner is the seam that tells them apart. Before this, a switch
 * re-ran `npm install` and `dsh plugin add` for a host whose runtime and agent
 * package were unchanged — the step that could wait on the remote profile lock
 * until the card looked stuck.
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
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'dshwp-model-switch-'))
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
    provisioner: fake.provisioner,
  })
  await service.start()
  const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
  return { service, host, calls: fake.calls }
}

describe('model source switch', () => {
  it('records an explicit source at add time and defaults an unchosen host to proxy', async () => {
    const { service } = await fixture()
    try {
      const chosen = await service.add({
        sshTarget: 'user@127.0.0.1:2',
        autoConnect: false,
        modelSource: 'direct',
      })
      assert.equal(service.view(chosen.id).modelSource, 'direct')
      const unchosen = await service.add({ sshTarget: 'user@127.0.0.1:3', autoConnect: false })
      assert.equal(service.view(unchosen.id).modelSource, 'proxy')
    } finally {
      await service.dispose()
    }
  })

  it('restarts the remote instead of reinstalling it', async () => {
    const { service, host, calls } = await fixture()
    try {
      // The restart itself succeeds; the connect that follows is what fails,
      // because the fixture host is not reachable.
      await assert.rejects(service.setModelSource(host.id, 'proxy'))
      assert.deepEqual(calls.map(call => call.kind), ['restart'], 'a switch must not install')
      const restart = calls[0]?.options ?? {}
      assert.equal(restart.modelBaseUrl, 'http://127.0.0.1:47821')
      assert.equal(typeof restart.modelApiKey, 'string')
      assert.notEqual(restart.modelApiKey, 'sk-local-test', 'the remote must never receive the real key')
      assert.equal(service.view(host.id).modelSource, 'proxy')
    } finally {
      await service.dispose()
    }
  })

  it('writes no local model environment when the host goes back to direct', async () => {
    const { service, host, calls } = await fixture()
    try {
      await assert.rejects(service.setModelSource(host.id, 'proxy'))
      await assert.rejects(service.setModelSource(host.id, 'direct'))
      assert.deepEqual(calls.map(call => call.kind), ['restart', 'restart'])
      const directRestart = calls[1]?.options ?? {}
      assert.equal('modelBaseUrl' in directRestart, false, 'direct must not send a local model endpoint')
      assert.equal('modelApiKey' in directRestart, false, 'direct must not send the local key')
      assert.equal('modelRoutes' in directRestart, false, 'direct must not publish the local provider overlay')
      assert.equal(service.view(host.id).modelSource, 'direct')
    } finally {
      await service.dispose()
    }
  })

  it('falls back to a real install when the host has no runtime to restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-model-switch-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false, probeTimeoutMs: 1_000, connectTimeoutMs: 1_000 },
      { DSH_HOME: home },
    )
    const calls: string[] = []
    const provisioner = {
      restartRemote: async () => {
        calls.push('restart')
        // What the restart script reports when `$DSH_BIN` is gone: nothing was
        // ever installed on this host, so only the install path can help.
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
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await assert.rejects(service.setModelSource(host.id, 'proxy'))
      assert.deepEqual(calls, ['restart', 'install'])
    } finally {
      await service.dispose()
    }
  })

  it('refuses the proxy source when this machine has no local key', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-model-switch-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false },
      { DSH_HOME: home },
    )
    const fake = fakeProvisioner()
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => undefined,
      provisioner: fake.provisioner,
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      await assert.rejects(service.setModelSource(host.id, 'proxy'), /DEEPSEEK_API_KEY/u)
      assert.equal(fake.calls.length, 0, 'nothing may reach the host without a key to forward')
      assert.equal(service.view(host.id).modelSource, 'proxy', 'an unchosen host still uses the hardcoded proxy default')
    } finally {
      await service.dispose()
    }
  })

  it('refuses to connect an unchosen host on the default proxy when this machine has no local key', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dshwp-model-switch-'))
    temporary.push(home)
    const config = resolveConfig(
      { stateDir: join(home, 'waypoint'), sshConfigPath: join(home, 'ssh-config'), autoProvision: false },
      { DSH_HOME: home },
    )
    const fake = fakeProvisioner()
    const service = new RemoteHostsService(fakeContext(), config, {
      localDshVersion: '0.3.0-rc.2',
      resolveModelKey: async () => undefined,
      provisioner: fake.provisioner,
    })
    try {
      await service.start()
      const host = await service.add({ sshTarget: 'user@127.0.0.1:1', autoConnect: false })
      assert.equal(service.view(host.id).modelSource, 'proxy')
      await assert.rejects(
        service.connect(host.id),
        (error: { code?: string; ui?: { key?: string } }) =>
          error.code === 'agent/unavailable' && error.ui?.key === 'error.modelKeyMissing',
      )
      assert.equal(fake.calls.length, 0, 'nothing may reach the host without a key to forward')
    } finally {
      await service.dispose()
    }
  })
})
