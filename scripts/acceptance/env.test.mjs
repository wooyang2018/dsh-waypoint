/**
 * The alarm for {@link certify}.
 *
 * Every case here is a state a real host has been in, or a state that would make
 * an acceptance result meaningless:
 *
 * - the npm-installed profile, whose only symptom is that **every** Session
 *   resume fails;
 * - two `dsh web` processes sharing one `DSH_HOME`, which is what corrupted
 *   `agent.json` on the first host this harness certified;
 * - a state file naming a pid that has already exited.
 *
 * The function is pure, so these cost nothing and cannot flake — unlike starting
 * two real DSH hosts to reproduce the same condition.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { certify } from './env.mjs'

/**
 * A certified-clean host, before the test changes one thing about it.
 *
 * @param {Partial<import('./env.mjs').EnvFacts>} [overrides]
 * @returns {import('./env.mjs').EnvFacts}
 */
function facts(overrides = {}) {
  return {
    os: 'TencentOS Server 4.2',
    arch: 'x86_64',
    kernel: '5.15.0-generic',
    user: 'dev',
    nodePath: '/data/home/dev/.nvm/versions/node/v26.13.1/bin/node',
    nodeVersion: 'v26.13.1',
    npmPrefix: '/data/home/dev/.nvm/versions/node/v26.13.1',
    dshPath: '/data/home/dev/.nvm/versions/node/v26.13.1/bin/dsh',
    dshVersion: '0.3.0-rc.2',
    pnpm: '11.21.0',
    python: 'Python 3.11.6',
    git: 'git version 2.43.7',
    profiles: 'web ',
    deepseekModules: 0,
    npmLockfile: false,
    pnpmLockfile: true,
    agentPackage: true,
    agentPackageVersion: '1.1.4-dev-20261212-030045-b1n4',
    systemdBus: false,
    tmpFreeGb: 44,
    homeFreeGb: 49,
    processes: [{ pid: '4242', home: '/data/home/dev/.dsh', cwd: '/data/home/dev' }],
    ...overrides,
  }
}

/** @param {Partial<import('./env.mjs').AgentState>} [overrides] */
function state(overrides = {}) {
  return { present: true, agentVersion: '1.1.4', dshVersion: '0.3.0-rc.2', port: 38775, pid: 2363033, pidAlive: true, startedAt: '', ...overrides }
}

test('a clean host certifies ok and still reports the nohup deployment', () => {
  const result = certify(facts(), state(), { dshVersion: '0.3.0-rc.2', agent: true })
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.problems, [])
  assert.match(result.warnings.join(' '), /nohup/u)
})

test('a profile with @deepseek-ai packages is the npm-install damage', () => {
  const result = certify(facts({ deepseekModules: 7 }), state(), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /installed by hand/u)
})

test('a package-lock.json alone is enough to refuse the profile', () => {
  const result = certify(facts({ npmLockfile: true }), state(), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /package-lock\.json/u)
})

test('two dsh web processes sharing one DSH_HOME are refused', () => {
  const shared = facts({
    processes: [
      { pid: '111', home: '/data/home/dev/.dsh', cwd: '/' },
      { pid: '222', home: '/data/home/dev/.dsh', cwd: '/' },
    ],
  })
  const result = certify(shared, state(), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /2 dsh web processes share/u)
})

test('two dsh web processes with separate homes are normal', () => {
  const separate = facts({
    processes: [
      { pid: '111', home: '/data/home/dev/.dsh', cwd: '/' },
      { pid: '222', home: '/tmp/other-home', cwd: '/' },
    ],
  })
  assert.equal(certify(separate, state(), { agent: true }).status, 'ok')
})

test('a scenario that declares singleProcess refuses a second process in another home', () => {
  // The default rule is per DSH_HOME, because a second home is usually the
  // operator's own agent. A scenario that restarts the remote cannot tell which
  // process answered, so it asks for the stricter fact — and until this was read,
  // `requires.singleProcess` changed nothing at all.
  const separate = facts({
    processes: [
      { pid: '111', home: '/data/home/dev/.dsh', cwd: '/' },
      { pid: '222', home: '/tmp/other-home', cwd: '/' },
    ],
  })
  const strict = certify(separate, state(), { agent: true, singleProcess: true })
  assert.equal(strict.status, 'invalid')
  assert.match(strict.problems.join(' '), /requires\.singleProcess/u)

  // One process satisfies both readings.
  assert.equal(certify(facts(), state(), { agent: true, singleProcess: true }).status, 'ok')
})

test('an old node is a hard stop, because the installer refuses it too', () => {
  const result = certify(facts({ nodeVersion: 'v20.11.0' }), state(), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /older than 22\.19/u)
})

test('a version-manager shell that hides node is a hard stop', () => {
  const result = certify(facts({ nodePath: '', nodeVersion: '' }), state(), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /no node on the login shell PATH/u)
})

test('a dsh version that is not the build target is refused', () => {
  const result = certify(facts({ dshVersion: '0.3.0-rc.1' }), state(), { dshVersion: '0.3.0-rc.2' })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /!= required 0\.3\.0-rc\.2/u)
})

test('an absent agent state is refused when the scenario needs the agent', () => {
  const result = certify(facts(), state({ present: false, pidAlive: false }), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /never been provisioned/u)
})

test('a state file naming a dead pid is refused', () => {
  const result = certify(facts(), state({ pidAlive: false }), { agent: true })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /is not running/u)
})

test('a throwaway home left with a dead pid is a warning when the run provisions on connect', () => {
  // The home outlives the process: the next scenario finds yesterday's agent.json
  // naming a pid that is gone. With autoProvision the connect replaces it, so the
  // dead pid is not a fact the run will measure, exactly as an absent file is not.
  const result = certify(facts(), state({ pidAlive: false }), { agent: true, pluginConfig: { autoProvision: true } })
  assert.equal(result.status, 'ok')
  assert.match(result.warnings.join(' '), /is not running/u)
  assert.match(result.warnings.join(' '), /replaced on connect/u)
})

test('missing python3 refuses the host, whatever the scenario declares', () => {
  // The harness reads `agent.json`, calls the agent's own routes and restarts the
  // host through `python3` heredocs, and `run.mjs` calls `readAgentState` before
  // `certify()` ever runs. So this is not a per-scenario requirement: without the
  // interpreter the read yields an empty pid, which `requires.agent` reports as
  // "agent.json records pid 0, which is not running" — a confident diagnosis of a
  // defect that is not there.
  const withoutInterpreter = facts({ python: '' })
  for (const requirements of [{ agent: true }, { agent: true, python3: false }, {}]) {
    const result = certify(withoutInterpreter, state(), requirements)
    assert.equal(result.status, 'invalid', `python3 must block ${JSON.stringify(requirements)}`)
    assert.match(result.problems.join(' '), /python3 is missing on the host/u)
    // The message must name the real cause. Reading it as an agent problem is
    // what made this expensive: the run failed on `pid 0` instead.
    assert.doesNotMatch(result.problems.join(' '), /pid/u)
  }
})

test('a host with no dsh web process is a warning, not a refusal: provisioning can start it', () => {
  const result = certify(facts({ processes: [] }), state({ present: false }), { agent: false })
  assert.equal(result.status, 'ok')
  assert.match(result.warnings.join(' '), /no dsh web process/u)
})

test('a host carrying another build of the agent is refused', () => {
  // The failure this gate exists for is silent, not red: the plugin under test
  // comes from this checkout while the agent on the host is whatever another DSH
  // client last pushed, so a protocol drift between the two halves reads as a
  // product defect in whichever half reports it.
  const result = certify(
    facts({ agentPackageVersion: '1.5.1-dev-20261211-085058-tbox' }),
    state(),
    { agent: true, agentVersion: '1.5.1-dev-20261212-031039-1b00' },
  )
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /carries agent 1\.5\.1-dev-20261211/u)
})

test('a checkout with no packed agent cannot certify a host against itself', () => {
  // An empty comparison would read as "matches" — the same shape of mistake as
  // skipping the check entirely, which is what made this rule advisory.
  const result = certify(facts(), state(), { agent: true, agentVersion: '' })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /no plugin archive/u)
})

test('a host that never received an agent package is refused before the run', () => {
  const result = certify(
    facts({ agentPackage: false, agentPackageVersion: '' }),
    state(),
    { agent: true, agentVersion: '1.5.1' },
  )
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /never provisioned there/u)
})

test('an unreadable agent package is refused instead of compared', () => {
  const result = certify(
    facts({ agentPackage: true, agentPackageVersion: '' }),
    state(),
    { agent: true, agentVersion: '1.5.1' },
  )
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /could not read the version/u)
})

test('agent.json naming another build than the deployed package is only a warning', () => {
  // The state file is written by whichever process started, so it can still name
  // a build the package on disk no longer is — that is the "desktop overwrote
  // it" fingerprint. The package decides, so this must not block a run whose
  // agent is in fact the right one.
  const result = certify(
    facts({ agentPackageVersion: '1.5.1' }),
    state({ agentVersion: '1.4.0' }),
    { agent: true, agentVersion: '1.5.1' },
  )
  assert.equal(result.status, 'ok')
  assert.match(result.warnings.join(' '), /agent\.json records 1\.4\.0/u)
})

test('the agent build is not compared unless a scenario asks for it', () => {
  // Scenarios that measure the provisioning path itself, and older runs whose
  // artifacts are folded again, must not start failing on a fact they never
  // declared — the rule everywhere else in `certify`.
  const result = certify(facts({ agentPackage: false, agentPackageVersion: '' }), state(), { agent: true })
  assert.equal(result.status, 'ok')
})

test('a stale agent is a warning, not a refusal, when the run provisions on connect', () => {
  // `autoProvision: true` is the one shape where the stale package is not what
  // the run measures: the driver reconciles the agent to this build on connect,
  // which is exactly the path `AGENTS.md` pre-authorizes for acceptance runs.
  // Refusing here would make the only self-healing shape unusable.
  const result = certify(
    facts({ agentPackageVersion: '1.5.1-dev-20261211-085058-tbox' }),
    state(),
    { agent: true, agentVersion: '1.5.1-dev-20261212-031039-1b00', pluginConfig: { autoProvision: true } },
  )
  assert.equal(result.status, 'ok')
  assert.match(result.warnings.join(' '), /replaced on connect/u)
})

test('the harness default still refuses a stale agent', () => {
  // Stated as its own case because it is the opposite of the one above and the
  // two are one config key apart: with `autoProvision: false` nothing in the run
  // installs anything, so a stale agent stays stale for all of it.
  const result = certify(
    facts({ agentPackageVersion: '1.5.1-dev-20261211-085058-tbox' }),
    state(),
    { agent: true, agentVersion: '1.5.1-dev-20261212-031039-1b00', pluginConfig: { autoProvision: false } },
  )
  assert.equal(result.status, 'invalid')
})
