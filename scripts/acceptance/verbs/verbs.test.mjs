/**
 * Registry invariants for the step vocabulary.
 *
 * The only way a verb can disappear without any other test noticing is a key
 * claimed by two registries: the later spread wins, and a scenario that names the
 * verb still finds *a* verb under that name.
 *
 * @module scripts/acceptance/verbs/verbs.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FAULT_VERBS } from './fault-verbs.mjs'
import { FORWARD_VERBS } from './forward-verbs.mjs'
import { UI_VERBS } from './ui-verbs.mjs'
import { MODEL_FIXTURE_VERBS } from './model-fixture-verbs.mjs'
import { LOCAL_MODEL_VERBS } from './local-model-verbs.mjs'
import { assertNoVerbCollisions, CORE_VERBS, VERB_OWNERSHIP, VERBS } from './verbs.mjs'

test('no two registries claim the same verb', () => {
  const parts = [CORE_VERBS, UI_VERBS, FORWARD_VERBS, FAULT_VERBS, MODEL_FIXTURE_VERBS, LOCAL_MODEL_VERBS]
  const contributed = parts.reduce((total, part) => total + Object.keys(part).length, 0)
  assert.equal(Object.keys(VERBS).length, contributed)
})

test('each registry owns only its own prefixes', () => {
  // The three prefix exceptions (`remote.*` in forward and core, `host.wait-connected`
  // in fault) are declared in `VERB_OWNERSHIP`; anything else is a verb filed by
  // accident, and the next reader would look for it in the file its prefix names.
  const registries = {
    core: CORE_VERBS,
    ui: UI_VERBS,
    forward: FORWARD_VERBS,
    fault: FAULT_VERBS,
    model: { ...MODEL_FIXTURE_VERBS, ...LOCAL_MODEL_VERBS },
  }
  /** @type {Record<string, readonly string[]>} */
  const owned = VERB_OWNERSHIP
  for (const [owner, table] of Object.entries(registries)) {
    const allowed = owned[owner]
    assert.ok(allowed !== undefined, `${owner} has no entry in VERB_OWNERSHIP`)
    for (const key of Object.keys(table)) {
      const prefix = key.split('.')[0] ?? ''
      assert.ok(allowed.includes(prefix), `${key} lives in ${owner}, but "${prefix}" is not one of its prefixes`)
    }
  }
})

test('the collision check names the key it would lose', () => {
  /** @type {import('./verbs.mjs').Verb} */
  const verb = async () => ({})
  assert.throws(
    () => assertNoVerbCollisions([{ 'x.y': verb }, { 'x.y': verb }], { 'x.y': verb }),
    /x\.y claimed by more than one registry/u,
  )
})

/**
 * One `env.certify` run over a host description, returning its checks.
 *
 * @param {Array<{ pid: string, home: string, cwd: string }>} processes
 * @param {import('../env.mjs').Requirements} [requirements]
 * @param {string} [reprobeVersion] Version a fresh post-provision probe reports, when the test declares one.
 * @returns {Promise<import('../checks.mjs').Check[]>}
 */
async function certifyWith(processes, requirements = {}, reprobeVersion = undefined) {
  /** @type {import('../checks.mjs').Check[]} */
  const checks = []
  const certify = CORE_VERBS['env.certify']
  assert.ok(certify !== undefined, 'the certify verb must exist')
  /** @type {import('../env.mjs').EnvFacts} */
  const facts = {
    user: 'user00',
    os: 'Linux',
    arch: 'x86_64',
    kernel: '5.4',
    nodePath: '/usr/bin/node',
    nodeVersion: 'v22',
    npmPrefix: '/usr/lib/node_modules',
    dshPath: '/usr/bin/dsh',
    dshVersion: '0.3.0-rc.2',
    pnpm: '11.21.0',
    python: 'Python 3.11',
    git: 'git version 2.43',
    profiles: 'web',
    deepseekModules: 0,
    npmLockfile: false,
    pnpmLockfile: true,
    agentPackage: true,
    agentPackageVersion: '1.5.1',
    systemdBus: true,
    tmpFreeGb: 10,
    homeFreeGb: 20,
    processes,
  }
  await certify({
    step: 'step1',
    destination: 'native3',
    checks,
    args: {},
    scratch: {},
    requirements,
    ...reprobeVersion === undefined ? {} : { reprobe: async () => ({ ...facts, agentPackageVersion: reprobeVersion }) },
    outDir: '.',
    api: undefined,
    page: undefined,
    hostLogPath: undefined,
    state: { present: false, agentVersion: '', dshVersion: '', port: 0, pid: 0, pidAlive: false, startedAt: '' },
    facts,
  })
  return checks
}

test('certification counts dsh web processes per DSH_HOME, not host-wide', async () => {
  // The operator's own agent and the run's throwaway home are two separate
  // deployments. Counting them together failed every scenario on a host that was
  // already in use, while the failure this rule names is two processes writing
  // *one* agent.json.
  const pass = await certifyWith([
    { pid: '1', home: '/home/user00/.dsh', cwd: '/home/user00' },
    { pid: '2', home: '/tmp/waypoint-acceptance/dsh-home', cwd: '/tmp' },
  ])
  assert.equal(pass.find(check => check.id === 'step1.core.process-hygiene')?.status, 'pass')

  const fail = await certifyWith([
    { pid: '3', home: '/tmp/waypoint-acceptance/dsh-home', cwd: '/tmp' },
    { pid: '4', home: '/tmp/waypoint-acceptance/dsh-home', cwd: '/tmp' },
  ])
  assert.equal(fail.find(check => check.id === 'step1.core.process-hygiene')?.status, 'fail')
})

test('the certified build of the agent is reported as its own check', async () => {
  const checks = await certifyWith(
    [{ pid: '1', home: '/home/user00/.dsh', cwd: '/home/user00' }],
    { agentVersion: '1.5.1' },
  )
  const build = checks.find(check => check.id === 'step1.core.agent-build')
  assert.equal(build?.status, 'pass')
  assert.match(String(build?.detail), /1\.5\.1/u)
})

test('a scenario that compares no agent build gets no check for it', async () => {
  // The gate is `requires.agentVersion`; without it the verb must not invent a
  // failure about a fact the scenario never declared.
  const checks = await certifyWith([{ pid: '1', home: '/home/user00/.dsh', cwd: '/home/user00' }])
  assert.equal(checks.find(check => check.id === 'step1.core.agent-build'), undefined)
})

test('an agent build the run replaces on connect is compared after provisioning', async () => {
  // A scenario that declares `autoProvision` provisions the agent during the
  // connect it performs, so whatever the pre-run probe reads is the state this run
  // replaces — empty on a throwaway home, or the previous run's build on a second
  // run against it. `certify()` already downgrades that fact to a warning; the
  // step's own check must not turn it back into a failure, and must not skip the
  // claim either: it reads the deployed package again and asserts that build.
  const checks = await certifyWith(
    [{ pid: '1', home: '/tmp/waypoint-carriers/dsh-home', cwd: '/tmp' }],
    { agentVersion: '1.6.0-dev-new', pluginConfig: { autoProvision: true } },
    '1.6.0-dev-new',
  )
  const build = checks.find(check => check.id === 'step1.core.agent-build')
  assert.equal(build?.status, 'pass')
  assert.match(String(build?.detail), /1\.5\.1 -> 1\.6\.0-dev-new after provisioning/u)
})

test('a package that is still stale after provisioning fails the build check', async () => {
  const checks = await certifyWith(
    [{ pid: '1', home: '/tmp/waypoint-carriers/dsh-home', cwd: '/tmp' }],
    { agentVersion: '1.6.0-dev-new', pluginConfig: { autoProvision: true } },
    '1.5.1',
  )
  const build = checks.find(check => check.id === 'step1.core.agent-build')
  assert.equal(build?.status, 'fail')
})
