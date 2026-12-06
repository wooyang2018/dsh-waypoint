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
    dshVersion: '0.2.2-rc.5',
    pnpm: '11.21.0',
    python: 'Python 3.11.6',
    git: 'git version 2.43.7',
    profiles: 'web ',
    deepseekModules: 0,
    npmLockfile: false,
    pnpmLockfile: true,
    systemdBus: false,
    tmpFreeGb: 44,
    homeFreeGb: 49,
    processes: [{ pid: '4242', home: '/data/home/dev/.dsh', cwd: '/data/home/dev' }],
    ...overrides,
  }
}

/** @param {Partial<import('./env.mjs').AgentState>} [overrides] */
function state(overrides = {}) {
  return { present: true, agentVersion: '1.1.4', dshVersion: '0.2.2-rc.5', port: 38775, pid: 2363033, pidAlive: true, startedAt: '', ...overrides }
}

test('a clean host certifies ok and still reports the nohup deployment', () => {
  const result = certify(facts(), state(), { dshVersion: '0.2.2-rc.5', agent: true })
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
  const result = certify(facts({ dshVersion: '0.2.2-rc.3' }), state(), { dshVersion: '0.2.2-rc.5' })
  assert.equal(result.status, 'invalid')
  assert.match(result.problems.join(' '), /!= required 0\.2\.2-rc\.5/u)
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

test('missing python3 only blocks a scenario that declares it', () => {
  assert.equal(certify(facts({ python: '' }), state(), { agent: true, python3: true }).status, 'invalid')
  const optional = certify(facts({ python: '' }), state(), { agent: true, python3: false })
  assert.equal(optional.status, 'ok')
  assert.match(optional.warnings.join(' '), /scenarios that need it will be skipped/u)
})

test('a host with no dsh web process is a warning, not a refusal: provisioning can start it', () => {
  const result = certify(facts({ processes: [] }), state({ present: false }), { agent: false })
  assert.equal(result.status, 'ok')
  assert.match(result.warnings.join(' '), /no dsh web process/u)
})
