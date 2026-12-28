import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InstallerError, NodeProvisionError, installerErrorForExit } from '@dsh-waypoint/installer'
import { resolveConfig } from '../../src/config.ts'
import { LocalError } from '../../src/errors.ts'
import {
  agentVersionDiffers,
  agentVersionMatches,
  agentVersionTransition,
  installerCodeOf,
  installerUi,
  isPermanentInstallFailure,
  remainingBudgetMs,
  RemoteProvisioner,
  findAgentTarball,
  resolveRemoteDshVersion,
  waitForAgentReady,
} from '../../src/remote/provisioner.ts'
import { parseSshTarget } from '../../src/ssh/target.ts'

describe('agent install target', () => {
  it('never prefers a registry package over the bundled tarball', async () => {
    // The registry copy can carry the same version as a locally built bundle
    // while shipping different code (a stale `cordis.patch.yml`, for one), and
    // `dsh plugin add <version>` then leaves the profile untouched. Only the
    // uploaded tarball is used, so no npm-spec helper exists any more.
    const module = await import('../../src/remote/provisioner.ts')
    assert.equal('agentPackageSpecFor' in module, false)
  })

  it('requires the installed agent to match the requested version', () => {
    assert.equal(agentVersionMatches('0.2.10', '0.2.10'), true)
    assert.equal(agentVersionMatches('v0.2.10+build.7', '0.2.10'), true)
    assert.equal(agentVersionMatches('0.2.10-rc.1', '0.2.10'), false)
    assert.equal(agentVersionMatches('0.2.9', '0.2.10'), false)
    assert.equal(agentVersionMatches('0.2.9', undefined), true)
  })

  it('treats any version difference as needing a reinstall', () => {
    // Equality, not ordering: a bundle can change behaviour without bumping its
    // version, and "not older" is what let a stale agent keep running.
    assert.equal(agentVersionDiffers('0.2.9', '0.2.10'), true)
    assert.equal(agentVersionDiffers('0.2.11', '0.2.10'), true)
    assert.equal(agentVersionDiffers('0.2.10', '0.2.10'), false)
    assert.equal(agentVersionDiffers('v0.2.10+build.7', '0.2.10'), false)
    assert.equal(agentVersionDiffers(undefined, '0.2.10'), true)
    assert.equal(agentVersionDiffers('', '0.2.10'), true)
    // Nothing to compare against means nothing to fix.
    assert.equal(agentVersionDiffers('0.2.9', undefined), false)
    assert.equal(agentVersionDiffers('0.2.9', ''), false)
  })

  it('waits for an old pid but fails on a newly started wrong-version agent', () => {
    assert.equal(agentVersionTransition('0.2.9', 100, '0.2.10', true, 100), 'wait')
    assert.equal(agentVersionTransition('0.2.9', 200, '0.2.10', true, 100), 'mismatch')
    assert.equal(agentVersionTransition('0.2.9', 200, '0.2.10', true, undefined), 'mismatch')
    assert.equal(agentVersionTransition('0.2.9', 200, '0.2.10', false, undefined), 'wait')
    assert.equal(agentVersionTransition('0.2.10', 200, '0.2.10', true, 100), 'ready')
  })

})

describe('remote DSH version selection', () => {
  it('follows the local runtime', () => {
    assert.equal(resolveRemoteDshVersion('0.3.0-rc.2'), '0.3.0-rc.2')
    assert.equal(resolveRemoteDshVersion(' 0.3.0-rc.2 '), '0.3.0-rc.2')
  })

  it('lets a manual upgrade override the local version', () => {
    assert.equal(resolveRemoteDshVersion('0.3.0-rc.1', '0.3.0-rc.2'), '0.3.0-rc.2')
    assert.equal(resolveRemoteDshVersion('0.3.0-rc.2', '  '), '0.3.0-rc.2')
  })

  it('falls back when the local runtime version is unknown', () => {
    assert.equal(resolveRemoteDshVersion(undefined), '0.4.0-rc.1')
    assert.equal(resolveRemoteDshVersion('   '), '0.4.0-rc.1')
  })
})

describe('provisioning budget arithmetic', () => {
  it('never reports a negative remaining budget', () => {
    assert.equal(remainingBudgetMs(1_000, 400), 600)
    assert.equal(remainingBudgetMs(1_000, 1_000), 0)
    assert.equal(remainingBudgetMs(1_000, 1_500), 0)
  })

  it('gives the wait phase only the budget left after installation', async () => {
    const start = 1_000
    let now = start + 599_950
    const deadline = start + 600_000
    const probeTimeouts: number[] = []
    const sleeps: number[] = []
    await assert.rejects(
      async () => await waitForAgentReady({
        targetLabel: 'user@example.test:22',
        expectedVersion: undefined,
        baselineKnown: false,
        baselinePid: undefined,
        deadline,
        budgetMs: 600_000,
        probeTimeoutMs: 10_000,
        discover: async (timeoutMs) => {
          probeTimeouts.push(timeoutMs)
          throw new Error('not up yet')
        },
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'agent/unavailable')
        assert.match((error as Error).message, /did not start within 600 seconds/u)
        assert.equal((error as { details?: { reason?: string } }).details?.reason, 'not up yet')
        return true
      },
    )
    assert.deepEqual(probeTimeouts, [50], 'the probe timeout is capped by the 50 ms left, not probeTimeoutMs')
    assert.deepEqual(sleeps, [50], 'the poll pause is capped by the remaining budget')
  })

  it('reports the configured seconds and upgrade wording when a version was expected', async () => {
    let now = 0
    await assert.rejects(
      async () => await waitForAgentReady({
        targetLabel: 'user@example.test:22',
        expectedVersion: '0.4.0',
        baselineKnown: true,
        baselinePid: 100,
        deadline: 120_000,
        budgetMs: 90_000,
        probeTimeoutMs: 5_000,
        discover: async () => {
          throw new Error('still booting')
        },
        now: () => now,
        sleep: async () => { now = 120_000 },
      }),
      (error: unknown) => {
        assert.match((error as Error).message, /did not upgrade to 0\.4\.0 within 90 seconds/u)
        assert.deepEqual((error as { ui?: unknown }).ui, {
          key: 'error.agentStartTimeout',
          params: { expected: '0.4.0' },
        })
        return true
      },
    )
  })

  it('fails a newly started wrong version immediately without waiting for the budget', async () => {
    let attempts = 0
    const sleeps: number[] = []
    await assert.rejects(
      async () => await waitForAgentReady({
        targetLabel: 'user@example.test:22',
        expectedVersion: '0.4.0',
        baselineKnown: true,
        baselinePid: 100,
        deadline: 10_000_000,
        budgetMs: 10_000_000,
        probeTimeoutMs: 5_000,
        discover: async () => {
          attempts += 1
          return {
            kind: 'live' as const,
            latencyMs: 1,
            state: {
              version: 2,
              token: 'x'.repeat(32),
              port: 40001,
              pid: 200,
              startedAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
              agentVersion: '0.3.0',
              dshVersion: '0.3.0',
              url: 'http://127.0.0.1:40001',
            },
          }
        },
        now: () => 0,
        sleep: async (ms) => { sleeps.push(ms) },
      }),
      (error: unknown) => {
        assert.deepEqual((error as { ui?: unknown }).ui, {
          key: 'error.agentVersionMismatch',
          params: { expected: '0.4.0', actual: '0.3.0' },
        })
        return true
      },
    )
    assert.equal(attempts, 1)
    assert.deepEqual(sleeps, [], 'a deterministic mismatch does not sleep or retry')
  })

  it('stops before probing once the shared deadline has passed', async () => {
    let attempts = 0
    await assert.rejects(
      async () => await waitForAgentReady({
        targetLabel: 'user@example.test:22',
        expectedVersion: undefined,
        baselineKnown: false,
        baselinePid: undefined,
        deadline: 500,
        budgetMs: 60_000,
        probeTimeoutMs: 1_000,
        discover: async () => {
          attempts += 1
          throw new Error('unreachable')
        },
        now: () => 500,
        sleep: async () => {},
      }),
      /did not start within 60 seconds/u,
    )
    assert.equal(attempts, 0)
  })
})

describe('ensureInstalled provisioning budget', () => {
  const target = parseSshTarget('user@example.test:22')
  const expectedVersion = /dsh-waypoint-agent-(.+)\.tgz$/u.exec(findAgentTarball())?.[1] ?? ''
  const state = (overrides: Record<string, unknown>) => ({
    version: 2,
    token: 'x'.repeat(32),
    port: 40_001,
    pid: 100,
    startedAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    agentVersion: 'old',
    dshVersion: '0.3.0-rc.4',
    url: 'http://127.0.0.1:40001',
    ...overrides,
  })

  it('feeds the installation and readiness wait from one deadline and reports ready', async () => {
    const clock = { now: 1_000 }
    const probeTimeouts: Array<number | undefined> = []
    const installTimeouts: Array<number | undefined> = []
    const progress: string[] = []
    const provisioner = new RemoteProvisioner(
      resolveConfig({ provisionTimeoutMs: 600_000, probeTimeoutMs: 10_000 }),
      '0.3.0-rc.4',
      undefined,
      {
        now: () => clock.now,
        handInstalledProfile: async () => {},
        discover: (async (_target: unknown, options: { timeoutMs?: number }) => {
          probeTimeouts.push(options.timeoutMs)
          if (probeTimeouts.length === 1) {
            return { kind: 'not-running', state: state({}), reason: 'pid-dead', latencyMs: 1 }
          }
          return { kind: 'live', state: state({ port: 40_001, pid: 200, agentVersion: expectedVersion }), latencyMs: 1 }
        }) as never,
        provision: (async (options: { timeoutMs?: number }) => {
          installTimeouts.push(options.timeoutMs)
          clock.now += 599_950
          return { stdout: '', stderr: '', remoteTarball: '/remote/agent.tgz' }
        }) as never,
      },
    )
    await provisioner.ensureInstalled(target, { onProgress: code => progress.push(code) })
    assert.deepEqual(installTimeouts, [600_000], 'installation receives the full budget at entry')
    assert.deepEqual(
      probeTimeouts,
      [10_000, 50],
      'baseline uses probeTimeoutMs; the readiness poll is capped by the 50 ms left in the shared budget',
    )
    assert.ok(progress.includes('waitingWeb'))
    assert.ok(progress.includes('waitingAgent'))
    assert.ok(progress.includes('agentReady'))
  })

  it('does not wait for an agent when remoteStart is none', async () => {
    const clock = { now: 0 }
    let probes = 0
    let installs = 0
    const progress: string[] = []
    const provisioner = new RemoteProvisioner(
      resolveConfig({ provisionTimeoutMs: 600_000, remoteStart: 'none' }),
      '0.3.0-rc.4',
      undefined,
      {
        now: () => clock.now,
        handInstalledProfile: async () => {},
        discover: (async () => {
          probes += 1
          return { kind: 'not-running', state: state({}), reason: 'pid-dead', latencyMs: 1 }
        }) as never,
        provision: (async () => {
          installs += 1
          return { stdout: '', stderr: '', remoteTarball: '/remote/agent.tgz' }
        }) as never,
      },
    )
    await provisioner.ensureInstalled(target, { onProgress: code => progress.push(code) })
    assert.equal(probes, 1, 'only the baseline probe ran')
    assert.equal(installs, 1)
    assert.ok(progress.includes('installed'))
    assert.equal(progress.includes('waitingWeb'), false)
  })

  it('does not start the installer once the budget is already exhausted', async () => {
    const clock = { now: 0 }
    let installs = 0
    const provisioner = new RemoteProvisioner(
      resolveConfig({ provisionTimeoutMs: 600_000 }),
      '0.3.0-rc.4',
      undefined,
      {
        now: () => clock.now,
        handInstalledProfile: async () => {},
        discover: (async () => {
          clock.now += 600_001
          return { kind: 'not-running', state: state({}), reason: 'pid-dead', latencyMs: 1 }
        }) as never,
        provision: (async () => {
          installs += 1
          return { stdout: '', stderr: '', remoteTarball: '/remote/agent.tgz' }
        }) as never,
      },
    )
    await assert.rejects(
      async () => await provisioner.ensureInstalled(target),
      (error: unknown) => {
        assert.ok(error instanceof LocalError)
        assert.equal(error.code, 'agent/unavailable')
        assert.match(error.message, /remote install timed out after 600000ms/u)
        return true
      },
    )
    assert.equal(installs, 0, 'no bootstrap is started without budget')
  })
})

describe('installer failure surfacing', () => {
  it('reads the installer code off a bootstrap failure', () => {
    assert.equal(installerCodeOf(installerErrorForExit(23)), 'install/npm-missing')
    assert.equal(installerCodeOf(installerErrorForExit(22)), 'install/node-outdated')
  })

  it('ignores failures that carry no installer code', () => {
    assert.equal(installerCodeOf(new Error('ssh: connection refused')), undefined)
    assert.equal(installerCodeOf('a string'), undefined)
    assert.equal(installerCodeOf(installerErrorForExit(7)), undefined)
  })

  it('recognises a failure from a second copy of the installer module', () => {
    // The plugin can load the installer twice (source plus built bundle), which
    // breaks `instanceof`; the structural check must still recover the code.
    const foreign = Object.assign(new Error('remote install failed: no npm'), {
      installerCode: 'install/npm-missing',
      exitCode: 23,
    })
    assert.ok(!(foreign instanceof InstallerError))
    assert.equal(installerCodeOf(foreign), 'install/npm-missing')
    // Anything unknown is ignored rather than trusted.
    assert.equal(installerCodeOf({ installerCode: 'install/not-a-real-code' }), undefined)
    assert.equal(installerCodeOf({ installerCode: 42 }), undefined)
  })

  it('names the actionable causes instead of one generic message', () => {
    const keyFor = (exit: number): string => installerUi(installerErrorForExit(exit)).key
    assert.equal(keyFor(21), 'error.agentInstallNodeMissing')
    assert.equal(keyFor(22), 'error.agentInstallNodeOutdated')
    assert.equal(keyFor(23), 'error.agentInstallNoNpm')
    assert.equal(keyFor(29), 'error.agentInstallProfileLocked')
    assert.equal(keyFor(30), 'error.agentRuntimeMissing')
    // Everything else the bootstrap reports is generic: the stderr tail names it.
    assert.equal(keyFor(24), 'error.agentInstallFailed')
    assert.equal(keyFor(25), 'error.agentInstallFailed')
    assert.equal(keyFor(32), 'error.agentInstallFailed')
  })

  it('keeps the generic message for anything unmapped', () => {
    assert.equal(installerUi(new Error('boom')).key, 'error.agentInstallFailed')
    // 26 is retired, so nothing maps it: the log carries whatever the run said.
    assert.equal(installerUi(installerErrorForExit(26)).key, 'error.agentInstallFailed')
  })

  it('tells the operator which Node.js version is required', () => {
    const ui = installerUi(installerErrorForExit(22))
    assert.equal(ui.params?.required, '22.19.0')
  })
})

describe('permanent install failures', () => {
  it('stops retrying when no retry can change the cause', () => {
    // Re-uploading the agent and re-running the bootstrap cannot install a
    // Node.js or add npm.
    for (const exit of [21, 22, 23]) {
      assert.equal(isPermanentInstallFailure(installerErrorForExit(exit)), true, `exit ${String(exit)}`)
    }
  })

  it('stops retrying when another process holds the profile lock', () => {
    assert.equal(isPermanentInstallFailure(installerErrorForExit(29)), true)
  })

  it('keeps retrying transient failures and the generic install code', () => {
    // Network failures clear on their own; install/failed is the generic code
    // whose stderr names whether a retry can help.
    assert.equal(isPermanentInstallFailure(installerErrorForExit(24)), false)
    assert.equal(isPermanentInstallFailure(new Error('ssh: connection refused')), false)
    assert.equal(isPermanentInstallFailure(installerErrorForExit(7)), false)
  })

  it('maps node provisioning failures to their own sentences', () => {
    const unsupported = new NodeProvisionError('node/unsupported-platform', 'no')
    assert.equal(installerUi(unsupported).key, 'error.nodeUnsupported')
    assert.equal(installerUi(new NodeProvisionError('node/no-downloader', 'no')).key, 'error.nodeUnsupported')
    assert.equal(installerUi(new NodeProvisionError('node/verify-failed', 'no')).key, 'error.nodeVerifyFailed')
    assert.equal(installerUi(new NodeProvisionError('node/install-failed', 'no')).key, 'error.nodeInstallFailed')
    // A host that cannot take a Node.js, has no downloader, or produced one
    // that does not verify will answer the same way on every attempt.
    assert.equal(isPermanentInstallFailure(unsupported), true)
  })

  it('retries a Node.js install that failed on the network', () => {
    // `node/install-failed` is the nvm download failing, which is the same
    // class of cause as any other transient network error here. Treating it as
    // permanent would block a host until someone clicked Reinstall by hand.
    assert.equal(isPermanentInstallFailure(new NodeProvisionError('node/install-failed', 'no')), false)
  })

  it('sees the code through the wrapper that provisioning failures arrive in', () => {
    // `ensureInstalled` catches the installer error and rethrows a LocalError
    // carrying the code under `details.installerCode`. Only the raw shape was
    // read before, so every wrapped failure looked transient: a host with no
    // Node.js re-ran the whole bootstrap on each reconnect and `#installBlocked`
    // was never populated.
    const wrapped = new LocalError('agent/unavailable', '远端自动安装失败：no node', {
      details: { host: 'user@example.invalid', installerCode: 'install/node-missing' },
      retryable: true,
      cause: installerErrorForExit(21),
    })
    assert.equal(isPermanentInstallFailure(wrapped), true)

    const wrappedTransient = new LocalError('agent/unavailable', 'boom', {
      details: { installerCode: 'install/failed' },
      retryable: true,
    })
    assert.equal(isPermanentInstallFailure(wrappedTransient), false)
  })

  it('sees a permanent code through the structural check the double-load path needs', () => {
    // `instanceof InstallerError` fails when the installer is loaded twice (source
    // and built bundle), so `installerCodeOf` falls back to reading the property.
    // Built as a plain object for exactly that reason — no prototype link.
    const doubleLoaded = { installerCode: 'install/profile-locked' }
    assert.equal(installerCodeOf(doubleLoaded), 'install/profile-locked')
    assert.equal(isPermanentInstallFailure(doubleLoaded), true)

    // A generic failure still has to survive the structural check, or its card
    // falls back to whatever wrapper text the caller supplied.
    const generic = { installerCode: 'install/failed' }
    assert.equal(installerCodeOf(generic), 'install/failed')
    assert.equal(isPermanentInstallFailure(generic), false)
  })

  it('ignores a wrapped code that is not a known installer code', () => {
    const bogus = new LocalError('agent/unavailable', 'boom', {
      details: { installerCode: 'install/not-a-real-code' },
      retryable: true,
    })
    assert.equal(isPermanentInstallFailure(bogus), false)
    // A null code is what the wrapper writes when the failure had none.
    const nulled = new LocalError('agent/unavailable', 'boom', {
      details: { installerCode: null },
      retryable: true,
    })
    assert.equal(isPermanentInstallFailure(nulled), false)
  })

})
