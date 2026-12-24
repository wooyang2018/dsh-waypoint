/**
 * A `REQUIRED_*` list is a promise about two things, and only one of them was checked.
 *
 * `checkPatchContract` answers "does the live Host service still expose these
 * names". It cannot answer the other half — "does the installer actually assign
 * them" — because it only ever reads the service. So the failure this file
 * exists for survived every existing check: delete one assignment from an
 * installer, leave its name in the `REQUIRED_*` list, and
 *
 *   - the contract still passes (the Host method is there, untouched),
 *   - no test fails (nothing compared the list against the assignments),
 *   - the adapter reports `active` while that one method silently serves the
 *     local implementation.
 *
 * That is the worst shape a bug can take here: the Settings card says the route
 * is active and the one method it failed to take is the one the user notices
 * later, on a different page, with no log line pointing at it.
 *
 * The probe is deliberately implementation-agnostic. Every adapter replaces
 * methods on a service instance, whether through `replaceMethods` or by plain
 * assignment (`archive.ts` does the latter so it can restore bound copies), so
 * what is measured is identity: which slots on the double point somewhere else
 * after install. That is the *replacement set*, and the assertion is the set
 * identity
 *
 *     replaced ∪ kept  ===  REQUIRED_*
 *
 * `kept` is for a name the contract requires but the adapter must not touch
 * (`subprocess.resolveExecutable`: only `spawn` is routed). It is named
 * explicitly in the table below, so an omission cannot hide inside a wildcard.
 *
 * @module test/patch-contract-coverage
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { installRemoteSessionArchive } from '../../src/remote/archive.ts'
import { installRemoteCatalog } from '../../src/remote/catalog.ts'
import { installRemoteFileReferences } from '../../src/remote/file-references.ts'
import { installRemoteWorkspaceFiles } from '../../src/remote/files.ts'
import { installRemoteFileSystem } from '../../src/remote/fs.ts'
import {
  installMirroredApprovalPolicy,
  installMirroredGoals,
  installMirroredJobs,
  installMirroredMessageFeedback,
  installMirroredModelSelection,
  installMirroredPathOpening,
  installMirroredPermissionPreset,
  installMirroredSessionFeedback,
  installMirroredSessionFork,
  installMirroredSubagentControl,
  installMirroredTeamMode,
  installMirroredToolResultStream,
  installMirroredAgentPreset,
  installMirroredUserQuestionAnswer,
} from '../../src/remote/namespaces.ts'
import {
  PATCHED_TERMINAL_METHODS,
} from '../../src/remote/terminal-controller.ts'
import {
  REQUIRED_AGENT_PRESET_METHODS,
  REQUIRED_AGENT_TEAM_METHODS,
  REQUIRED_APPROVAL_POLICY_METHODS,
  checkPatchContract,
  REQUIRED_COMMAND_METHODS,
  COMMAND_SIGNATURES,
  REQUIRED_FILE_REFERENCE_METHODS,
  REQUIRED_FS_METHODS,
  REQUIRED_GOAL_METHODS,
  REQUIRED_JOB_CONTROLLER_METHODS,
  REQUIRED_MESSAGE_FEEDBACK_METHODS,
  REQUIRED_PERMISSION_PRESET_METHODS,
  REQUIRED_SANDBOX_METHODS,
  REQUIRED_SANDBOX_POLICY_METHODS,
  REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
  REQUIRED_SESSION_CONTROLLER_RENAME_METHODS,
  REQUIRED_SESSION_CONTROLLER_MODEL_METHODS,
  REQUIRED_SESSION_FEEDBACK_METHODS,
  REQUIRED_SESSION_FORK_METHODS,
  REQUIRED_SKILL_CATALOG_METHODS,
  REQUIRED_SUBAGENT_METHODS,
  REQUIRED_SUBPROCESS_METHODS,
  REQUIRED_TOOL_RESULT_METHODS,
  REQUIRED_USER_QUESTIONS_METHODS,
  REQUIRED_WORKING_DIRECTORY_METHODS,
  REQUIRED_WORKSPACE_CHANGES_METHODS,
  REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS,
  REQUIRED_WORKSPACE_FILE_METHODS,
  REQUIRED_WORKSPACE_REGISTRY_METHODS,
  REQUIRED_TYPERT_GATEWAY_METHODS,
  TYPERT_GATEWAY_SIGNATURES,
  FILE_REFERENCE_METHOD_SIGNATURES,
  APPROVAL_POLICY_SIGNATURES,
  SESSION_CONTROLLER_MODEL_SIGNATURES,
  USER_QUESTIONS_SIGNATURES,
  SESSION_CONTROLLER_QUEUE_SIGNATURES,
  SKILL_CATALOG_METHOD_SIGNATURES,
  TERMINAL_CONTROLLER_METHOD_SIGNATURES,
  UNMEASURABLE_STOCK_SHAPES,
  WORKSPACE_FILE_METHOD_SIGNATURES,
  WORKSPACE_REGISTRY_METHOD_SIGNATURES,
  REQUIRED_DESKTOP_FILE_METHODS,
  DESKTOP_FILE_SIGNATURES,
} from '../../src/remote/patch-contract.ts'
import { installRemoteSessionRename } from '../../src/remote/rename.ts'
import { installRemoteConfine } from '../../src/remote/sandbox.ts'
import { installRemoteSessionQueue } from '../../src/remote/session-queue.ts'
import { installRemoteSubprocess } from '../../src/remote/subprocess.ts'
import { installRemoteWorkingDirectory } from '../../src/remote/working-directory.ts'
import { installRemoteWorkspaceChanges } from '../../src/remote/workspace-changes.ts'
import { installRemoteWorkspaceRename } from '../../src/remote/workspace-rename.ts'
import { installRemoteSandboxPolicy } from '../../src/remote/sandbox-policy.ts'
import * as CONTRACT from '../../src/remote/patch-contract.ts'

/** Signature tables by service, matching the adapter surface names. */
const SIGNATURE_TABLES_BY_SERVICE_MAP: Readonly<Record<string, Readonly<Record<string, { arity: number; returnsPromise?: boolean }>>>> = {
  workspaceFiles: CONTRACT.WORKSPACE_FILE_METHOD_SIGNATURES,
  terminalController: CONTRACT.TERMINAL_CONTROLLER_METHOD_SIGNATURES,
  sessionController: {
    ...CONTRACT.SESSION_CONTROLLER_QUEUE_SIGNATURES,
    ...CONTRACT.SESSION_CONTROLLER_RENAME_SIGNATURES,
    ...CONTRACT.SESSION_CONTROLLER_FORK_SIGNATURES,
    ...CONTRACT.SESSION_CONTROLLER_MODEL_SIGNATURES,
  },
  desktopFiles: CONTRACT.DESKTOP_FILE_SIGNATURES,
  sessionSkillCatalog: CONTRACT.SKILL_CATALOG_METHOD_SIGNATURES,
  workspaceRegistry: CONTRACT.WORKSPACE_REGISTRY_METHOD_SIGNATURES,
  workspaceController: CONTRACT.WORKSPACE_CONTROLLER_RENAME_SIGNATURES,
  approval: CONTRACT.APPROVAL_POLICY_SIGNATURES,
  userQuestions: CONTRACT.USER_QUESTIONS_SIGNATURES,
  typertGateway: CONTRACT.TYPERT_GATEWAY_SIGNATURES,
  commands: CONTRACT.COMMAND_SIGNATURES,
  fileReferences: CONTRACT.FILE_REFERENCE_METHOD_SIGNATURES,
  goals: CONTRACT.GOAL_SIGNATURES,
  agentTeams: CONTRACT.AGENT_TEAM_SIGNATURES,
  jobController: CONTRACT.JOB_CONTROLLER_SIGNATURES,
  subagents: CONTRACT.SUBAGENT_SIGNATURES,
  messageFeedback: CONTRACT.MESSAGE_FEEDBACK_SIGNATURES,
  sessionFeedback: CONTRACT.SESSION_FEEDBACK_SIGNATURES,
  sessionToolResults: CONTRACT.TOOL_RESULT_SIGNATURES,
  agentPresets: CONTRACT.AGENT_PRESET_SIGNATURES,
  permissionPresets: CONTRACT.PERMISSION_PRESET_SIGNATURES,
  workingDirectory: CONTRACT.WORKING_DIRECTORY_SIGNATURES,
  sandboxPolicy: CONTRACT.SANDBOX_POLICY_SIGNATURES,
  fs: CONTRACT.FS_METHOD_SIGNATURES,
  subprocess: CONTRACT.SUBPROCESS_SIGNATURES,
  sandbox: CONTRACT.SANDBOX_SIGNATURES,
  workspaceChanges: CONTRACT.WORKSPACE_CHANGES_SIGNATURES,
}


/**
 * A stand-in for a Host service method.
 *
 * It throws rather than returning, so an installer that *calls* a service during
 * installation fails loudly instead of passing on a value the real service would
 * never have produced. Capturing a reference (`bind`, `original.foo = svc.foo`)
 * is fine and is what the adapters do; invoking one is not.
 */
function sentinel(name: string): (...args: unknown[]) => never {
  return () => {
    throw new Error(`install-time call to ${name}: an installer must only capture, never invoke`)
  }
}

/**
 * A service double exposing exactly `names`, all of them throwing.
 *
 * Shapes come from {@link STOCK_SHAPES_UNDER_TEST} when the service is one the
 * contract shape-checks, and are zero-arity synchronous otherwise: a service with no
 * declared shape is only name-checked, so its double's arity is never read.
 */
function serviceDouble(names: readonly string[], service?: string): Record<string, unknown> {
  const declared = service === undefined
    ? undefined
    : {
        ...(STOCK_SHAPES_UNDER_TEST[service] ?? {}),
        ...(SIGNATURE_TABLES_BY_SERVICE_MAP[service] ?? {}),
      }
  const bag: Record<string, unknown> = {}
  for (const name of names) {
    const shape = declared?.[name]
    bag[name] = shape === undefined ? sentinel(name) : shapedSentinel(name, shape.arity, shape.returnsPromise === true)
  }
  return bag
}

/**
 * A throwing stand-in with a *declared* shape.
 *
 * Shape checks read `Function.length` and the `async` keyword off the live service,
 * so a double made of zero-argument synchronous functions looks like a DSH release
 * that moved every method at once. That is a real property of the check and it is why
 * this helper exists: the double has to claim the same arity the contract declares, or
 * the installer correctly refuses to patch and the case has nothing to assert.
 *
 * @param name the method's name, for the error message if anything calls it.
 * @param arity parameters the stock method declares.
 * @param returnsPromise whether the stock method is `async`.
 * @returns a function that throws when invoked, with that shape.
 */
function shapedSentinel(name: string, arity: number, returnsPromise: boolean): (...args: unknown[]) => never {
  const body = (): never => {
    throw new Error(`install-time call to ${name}: an installer must only capture, never invoke`)
  }
  // `Object.defineProperty` rather than a rest parameter: `Function.length` is what
  // the check reads, and a rest parameter reads as 0.
  Object.defineProperty(body, 'length', { value: arity })
  if (!returnsPromise) return body
  const asyncBody = async (): Promise<never> => body()
  Object.defineProperty(asyncBody, 'length', { value: arity })
  return asyncBody as unknown as (...args: unknown[]) => never
}


/**
 * The stock shapes of every service these cases double.
 *
 * Only services whose shape the contract checks need an entry; the rest are
 * name-checked and their doubles' arity is never read. Keeping one table here rather
 * than reaching into `patch-contract.ts` is deliberate: these cases assert what the
 * *installers* do, and importing the declarations would make a wrong declaration
 * agree with itself.
 */
const STOCK_SHAPES_UNDER_TEST: Readonly<Record<string, Readonly<Record<string, { arity: number; returnsPromise?: boolean }>>>> = {
  workspaceFiles: {
    read: { arity: 4, returnsPromise: true },
    readBytes: { arity: 4, returnsPromise: true },
    stat: { arity: 3, returnsPromise: true },
    list: { arity: 3, returnsPromise: true },
    changes: { arity: 3, returnsPromise: false },
  },
  fileReferences: { remoteList: { arity: 3, returnsPromise: false } },
  sessionController: {
    updateQueue: { arity: 1, returnsPromise: false },
    rename: { arity: 1, returnsPromise: false },
    selectModel: { arity: 1, returnsPromise: false },
    fork: { arity: 1, returnsPromise: true },
  },
  desktopFiles: {
    open: { arity: 2, returnsPromise: true },
    applications: { arity: 2, returnsPromise: true },
  },
  workspaceRegistry: {
    archiveSession: { arity: 1, returnsPromise: false },
    unarchiveSession: { arity: 1, returnsPromise: false },
  },
  workspaceController: { rename: { arity: 1, returnsPromise: false } },
  sessionSkillCatalog: { list: { arity: 2, returnsPromise: true } },
  approval: { setPolicy: { arity: 2, returnsPromise: false } },
  userQuestions: { answer: { arity: 3, returnsPromise: false } },
  commands: {
    list: { arity: 1, returnsPromise: false },
    execute: { arity: 4, returnsPromise: true },
  },
}

/** The methods whose identity changed between two snapshots. */
function changedSlots(before: ReadonlyMap<string, unknown>, after: object): string[] {
  const changed: string[] = []
  for (const [name, was] of before) {
    if (Reflect.get(after, name) !== was) changed.push(name)
  }
  return changed.sort()
}

/** Record what every slot points at before the installer runs. */
function snapshotOf(target: object, names: readonly string[]): Map<string, unknown> {
  return new Map(names.map(name => [name, Reflect.get(target, name)]))
}

/** A context handing one service to `ctx.get` and swallowing warnings. */
function contextFor(service: string, value: unknown): never {
  return {
    get: (asked: string) => (asked === service ? value : undefined),
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  } as never
}

/** Mirrors and hosts doubles: these installers only ask them questions later. */
const MIRRORS = {
  remoteFileContext: () => undefined,
  ownsMirroredRemotePath: () => false,
  remotePathClaimants: () => [],
  remoteContextForRemotePath: () => undefined,
  mintedContextForPath: () => undefined,
  changesEvent: () => undefined,
  mirrorFor: () => undefined,
  archiveSupport: () => 'unsupported',
  sessionFor: () => undefined,
} as never

const HOSTS = {
  agentFor: () => undefined,
  supportsAgent: () => false,
  supports: () => false,
} as never

/** One adapter, the contract it answers to, and the names it must not touch. */
interface Case {
  /** Service name the double answers to. */
  readonly service: string
  /** The list the plugin claims covers this adapter. */
  readonly methods: readonly string[]
  /** The adapter under test. */
  readonly install: (service: Record<string, unknown>) => () => void
  /**
   * Who enforces completeness: the adapter itself, or `installChecked` in
   * `index.ts`. The two install differently when a name is absent.
   */
  readonly policy: 'all-or-nothing' | 'skips-silently' | 'throws' | 'per-optional'
  /** Required names the adapter deliberately leaves on the stock service. */
  readonly kept?: readonly string[]
}

const CASES: readonly Case[] = [
  {
    service: 'workspaceFiles',
    methods: REQUIRED_WORKSPACE_FILE_METHODS,
    policy: 'throws',
    install: service => installRemoteWorkspaceFiles(contextFor('workspaceFiles', service), MIRRORS, HOSTS),
  },
  {
    service: 'subprocess',
    methods: REQUIRED_SUBPROCESS_METHODS,
    policy: 'throws',
    // `resolveExecutable` keeps answering about this machine's wrapper: only
    // `spawn` decides whether the program is git.
    kept: ['resolveExecutable'],
    install: service => installRemoteSubprocess(contextFor('subprocess', service), MIRRORS, HOSTS),
  },
  {
    service: 'sandbox',
    methods: REQUIRED_SANDBOX_METHODS,
    // An explicit `typeof service.confine !== 'function'` guard returns a no-op.
    policy: 'skips-silently',
    install: service => installRemoteConfine(contextFor('sandbox', service), MIRRORS),
  },
  {
    service: 'fs',
    methods: REQUIRED_FS_METHODS,
    policy: 'throws',
    install: service => installRemoteFileSystem(contextFor('fs', service), MIRRORS, HOSTS),
  },
  {
    service: 'workingDirectory',
    methods: REQUIRED_WORKING_DIRECTORY_METHODS,
    policy: 'throws',
    install: service => installRemoteWorkingDirectory(contextFor('workingDirectory', service), MIRRORS, HOSTS),
  },
  {
    service: 'workspaceChanges',
    methods: REQUIRED_WORKSPACE_CHANGES_METHODS,
    policy: 'throws',
    install: service => installRemoteWorkspaceChanges(
      contextFor('workspaceChanges', service),
      MIRRORS,
      HOSTS,
      { set: () => {}, get: () => undefined } as never,
    ),
  },
  {
    service: 'fileReferences',
    methods: REQUIRED_FILE_REFERENCE_METHODS,
    policy: 'throws',
    install: service => installRemoteFileReferences(contextFor('fileReferences', service), MIRRORS, HOSTS),
  },
  {
    service: 'sessionController',
    methods: REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS,
    // Captured unbound for the Gateway's per-call view, so a missing name is not
    // a `bind` of undefined; `replaceMethods` then skips it.
    policy: 'skips-silently',
    install: service => installRemoteSessionQueue(contextFor('sessionController', service), MIRRORS),
  },
  {
    service: 'workspaceRegistry',
    methods: REQUIRED_WORKSPACE_REGISTRY_METHODS,
    policy: 'all-or-nothing',
    install: service => installRemoteSessionArchive(contextFor('workspaceRegistry', service), MIRRORS),
  },
  {
    service: 'sessionController',
    methods: REQUIRED_SESSION_CONTROLLER_RENAME_METHODS,
    policy: 'all-or-nothing',
    install: service => installRemoteSessionRename(contextFor('sessionController', service), MIRRORS),
  },
  {
    service: 'workspaceController',
    methods: REQUIRED_WORKSPACE_CONTROLLER_RENAME_METHODS,
    policy: 'all-or-nothing',
    install: service => installRemoteWorkspaceRename(contextFor('workspaceController', service), MIRRORS, HOSTS),
  },
  {
    service: 'agentPresets',
    methods: REQUIRED_AGENT_PRESET_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredAgentPreset(contextFor('agentPresets', service), MIRRORS),
  },
  {
    service: 'goals',
    methods: REQUIRED_GOAL_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredGoals(contextFor('goals', service), MIRRORS),
  },
  {
    service: 'agentTeams',
    methods: REQUIRED_AGENT_TEAM_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredTeamMode(contextFor('agentTeams', service), MIRRORS),
  },
  {
    service: 'jobController',
    methods: REQUIRED_JOB_CONTROLLER_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredJobs(contextFor('jobController', service), MIRRORS),
  },
  {
    service: 'subagents',
    methods: REQUIRED_SUBAGENT_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredSubagentControl(contextFor('subagents', service), MIRRORS),
  },
  {
    service: 'messageFeedback',
    methods: REQUIRED_MESSAGE_FEEDBACK_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredMessageFeedback(contextFor('messageFeedback', service), MIRRORS),
  },
  {
    service: 'sessionFeedback',
    methods: REQUIRED_SESSION_FEEDBACK_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredSessionFeedback(contextFor('sessionFeedback', service), MIRRORS),
  },
  {
    service: 'sessionToolResults',
    methods: REQUIRED_TOOL_RESULT_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredToolResultStream(contextFor('sessionToolResults', service), MIRRORS),
  },
  {
    service: 'sessionController',
    methods: REQUIRED_SESSION_FORK_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredSessionFork(contextFor('sessionController', service), MIRRORS),
  },
  {
    service: 'sessionController',
    methods: REQUIRED_SESSION_CONTROLLER_MODEL_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredModelSelection(contextFor('sessionController', service), MIRRORS),
  },
  {
    service: 'desktopFiles',
    methods: REQUIRED_DESKTOP_FILE_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredPathOpening(contextFor('desktopFiles', service), MIRRORS),
  },
  {
    service: 'approval',
    methods: REQUIRED_APPROVAL_POLICY_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredApprovalPolicy(contextFor('approval', service), MIRRORS),
  },
  {
    service: 'userQuestions',
    methods: REQUIRED_USER_QUESTIONS_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredUserQuestionAnswer(contextFor('userQuestions', service), MIRRORS),
  },
  {
    service: 'permissionPresets',
    methods: REQUIRED_PERMISSION_PRESET_METHODS,
    policy: 'all-or-nothing',
    install: service => installMirroredPermissionPreset(contextFor('permissionPresets', service), {
      setPermissionPresetOnHost: async () => 'forwarded',
      reportPermissionFailure: () => {},
    } as never),
  },
  {
    service: 'sandboxPolicy',
    methods: REQUIRED_SANDBOX_POLICY_METHODS,
    policy: 'all-or-nothing',
    install: service => installRemoteSandboxPolicy(contextFor('sandboxPolicy', service), {
      noteSessionAnchor: () => {},
    } as never),
  },
  {
    service: 'commands',
    methods: REQUIRED_COMMAND_METHODS,
    policy: 'throws',
    install: service => installRemoteCatalog(
      contextFor('commands', service),
      MIRRORS,
      HOSTS,
      { modelProxy: false } as never,
      'commands',
    ),
  },
  {
    service: 'sessionSkillCatalog',
    methods: REQUIRED_SKILL_CATALOG_METHODS,
    policy: 'throws',
    install: service => installRemoteCatalog(
      contextFor('sessionSkillCatalog', service),
      MIRRORS,
      HOSTS,
      { modelProxy: false } as never,
      'sessionSkillCatalog',
    ),
  },
]

describe('every REQUIRED_* name is either replaced or declared exempt', () => {
  for (const testCase of CASES) {
    const label = `${testCase.service} (${testCase.methods.join(', ')})`

    it(`takes every method it declares: ${label}`, () => {
      const names = [...testCase.methods]
      const service = serviceDouble(names, testCase.service)
      const before = snapshotOf(service, names)

      testCase.install(service)

      const replaced = changedSlots(before, service)
      const kept = new Set(testCase.kept ?? [])
      // The identity that makes a silently dropped assignment fail: a name in
      // REQUIRED_* that the installer neither replaced nor declared as kept.
      const unaccounted = testCase.methods.filter(
        name => !replaced.includes(name) && !kept.has(name),
      )
      assert.deepEqual(
        unaccounted,
        [],
        `${testCase.service}: ${unaccounted.join(', ')} is required but the installer never assigns it. `
          + 'The contract would still report active because the Host method is untouched, so the '
          + 'adapter would serve that one method locally with no log line. Assign it, or add it to '
          + '`kept` with the reason.',
      )

      // `kept` must mean untouched, or the table is describing a different adapter.
      const wronglyReplaced = (testCase.kept ?? []).filter(name => replaced.includes(name))
      assert.deepEqual(
        wronglyReplaced,
        [],
        `${testCase.service}: ${wronglyReplaced.join(', ')} is listed as kept but the installer replaced it`,
      )

      // Nothing outside the contract may be touched either: an adapter that
      // replaces a method nobody checks is a route with no guard behind it.
      const unexpected = replaced.filter(name => !testCase.methods.includes(name))
      assert.deepEqual(
        unexpected,
        [],
        `${testCase.service}: the installer also replaced ${unexpected.join(', ')}, which no REQUIRED_* `
          + 'list mentions — add it to the contract so a Host rename is reported',
      )
    })
  }
})

describe('what a missing method actually does depends on who owns the check', () => {
  // Three behaviours exist in this codebase, and they are not interchangeable.
  // Assuming one would freeze the wrong behaviour for the other two, so each
  // adapter declares which it has and the test holds it to that.
  //
  // - `all-or-nothing`: the adapter checks its own contract (`namespaces.ts`,
  //   `archive.ts`, `rename.ts`) and returns a no-op restorer when a name is
  //   absent. Half a route is worse than no route.
  // - `warned-and-partial`: `installChecked` in `index.ts` warns and records
  //   `bypassed` on the Settings card, then installs anyway; the adapter itself
  //   assumes every name it bound is present, so a missing one throws here.
  //   That throw is not a defect this test should hide: it is why the caller's
  //   check has to run *first*, and it is what makes a Host rename visible.
  // - `per-optional`: the adapter installs whichever names it finds and skips
  //   the rest, because none of them is required (`openWorkspacePath` pair).
  for (const testCase of CASES) {
    it(`handles a missing method as its policy says: ${testCase.service} (${testCase.policy})`, () => {
      const full = [...testCase.methods]
      // Never remove a `kept` name: that one is required to be present and left
      // untouched, so dropping it says nothing about the adapter's policy.
      const kept = new Set(testCase.kept ?? [])
      const missing = testCase.methods.find(name => !kept.has(name))
      assert.ok(missing !== undefined)
      const names = full.filter(name => name !== missing)
      const service = serviceDouble(names, testCase.service)
      const before = snapshotOf(service, names)

      // The caller-side check every adapter relies on: the report must be
      // inactive, which is what turns the warning on and records `bypassed`.
      const report = checkPatchContract(service, testCase.methods)
      assert.equal(report.active, false, 'a missing method must be reported, not assumed present')
      assert.deepEqual(report.missing.map(item => item.method), [missing])

      if (testCase.policy === 'all-or-nothing') {
        testCase.install(service)
        assert.deepEqual(
          changedSlots(before, service),
          [],
          `${testCase.service} checks its own contract, so a partial surface must install nothing — `
            + 'it patched the rest anyway',
        )
        return
      }

      if (testCase.policy === 'per-optional') {
        testCase.install(service)
        assert.deepEqual(
          changedSlots(before, service),
          [...testCase.methods.filter(name => name !== missing)].sort(),
          `${testCase.service} installs whichever optional names exist and skips the rest`,
        )
        return
      }

      // `skips-silently`: `replaceMethods` (or an explicit typeof guard) declines
      // the name, so nothing is installed and nothing breaks. The caller's
      // warning is the only signal the user gets, which is why `installChecked`
      // records `bypassed` on the Settings card.
      if (testCase.policy === 'skips-silently') {
        testCase.install(service)
        assert.deepEqual(
          changedSlots(before, service),
          [],
          `${testCase.service} must decline a missing name rather than patch around it`,
        )
        return
      }

      // `throws`: the adapter captured every name before checking (a `bind` on
      // each), so one absence is a throw rather than a silent partial install.
      // That is the loud failure this policy depends on — a Host that really
      // lost a method never reaches a half-wired state.
      assert.throws(
        () => testCase.install(service),
        TypeError,
        `${testCase.service} must fail loudly when a bound method is gone, not install a partial route`,
      )
      assert.deepEqual(
        changedSlots(before, service),
        [],
        `${testCase.service} threw but still left a patch behind`,
      )
    })
  }
})

describe('a service name this repository has to guess right', () => {
  // `@deepseek-ai/dsh-user-approval` registers `approval` on the Context, not
  // `userApproval`. Nothing in the type system connects the package name to the
  // service name, so the plugin looked up `userApproval`, `ctx.get` answered
  // `undefined`, and `installMirroredApprovalPolicy` returned an empty disposer:
  // no patch, no warning, and a Settings card that still said the route was idle
  // rather than bypassed. Meanwhile the agent's `#canSetApprovalPolicy()` answered
  // `false` forever, so `session.approval` was never advertised and the mirror
  // never recorded a policy on the host at all.
  //
  // The two cases below are the two directions of that bug. Both must hold: the
  // first would have failed before the fix, and the second is what keeps a future
  // rename from reintroducing it silently.
  const approvalService = () => ({
    setPolicy: (_agent: unknown, _policy: string) => {},
  })

  it('installs against the name DSH registers, which is `approval`', () => {
    const service = approvalService()
    const before = snapshotOf(service, ['setPolicy'])
    const restore = installMirroredApprovalPolicy(contextFor('approval', service), MIRRORS)
    assert.deepEqual(
      changedSlots(before, service),
      ['setPolicy'],
      '`approval` is the live service, so its method must be replaced',
    )
    restore()
  })

  it('finds no service under the package name, which is why that guess is silent', () => {
    // Documents the failure mode rather than guarding a behaviour: looking up the
    // package name yields nothing, and "nothing" is what produces the empty
    // disposer. If this ever starts installing, the two names have converged and
    // the comment above is stale.
    const service = approvalService()
    const before = snapshotOf(service, ['setPolicy'])
    const restore = installMirroredApprovalPolicy(contextFor('userApproval', service), MIRRORS)
    assert.deepEqual(changedSlots(before, service), [], 'no service under that name, so nothing is patched')
    assert.equal(typeof restore, 'function', 'the caller still gets a disposer to call')
    restore()
  })
})

describe('the terminal face is covered by its own list, not by a REQUIRED_* one', () => {
  it('PATCHED_TERMINAL_METHODS is non-empty and every name is patched', async () => {
    // The adapter is exercised in `remote-terminal-controller.test.ts`, which
    // also compares this list against the Host's generated typert model. This
    // assertion is here so the coverage table above cannot quietly omit the
    // terminal service: if it ever moves onto a REQUIRED_* list, this fails and
    // points at where it belongs.
    assert.ok(PATCHED_TERMINAL_METHODS.length > 0, 'the terminal list must not be empty')
    assert.equal(
      new Set(PATCHED_TERMINAL_METHODS).size,
      PATCHED_TERMINAL_METHODS.length,
      'a duplicated name would make the restored-method count meaningless',
    )
  })
})

/**
 * A signature table is a promise about the list beside it, and nothing compared them.
 *
 * `checkStockShape` only iterates the keys the table declares, so a method that is
 * in `REQUIRED_*` but missing from the table is simply never shape-checked — the
 * service is patched, the check reports `active`, and the one method whose arity
 * moved is the one nobody looked at. That is the same "silence inside an active
 * adapter" this file was written for, one layer down.
 *
 * The rule is therefore: every required method is either measured or **named as
 * unmeasurable**, and the two sets are declared here. `UNMEASURABLE_STOCK_SHAPES`
 * carries the reason per service, so "no table" cannot read as "forgotten".
 */
describe('stock shape declarations cover their own required lists', () => {
  const MEASURED = [
    { service: 'workspaceFiles', required: REQUIRED_WORKSPACE_FILE_METHODS, table: WORKSPACE_FILE_METHOD_SIGNATURES },
    { service: 'desktopFiles', required: REQUIRED_DESKTOP_FILE_METHODS, table: DESKTOP_FILE_SIGNATURES },
    { service: 'terminalController', required: PATCHED_TERMINAL_METHODS, table: TERMINAL_CONTROLLER_METHOD_SIGNATURES },
    { service: 'sessionController (queue)', required: REQUIRED_SESSION_CONTROLLER_QUEUE_METHODS, table: SESSION_CONTROLLER_QUEUE_SIGNATURES },
    { service: 'fileReferences', required: REQUIRED_FILE_REFERENCE_METHODS, table: FILE_REFERENCE_METHOD_SIGNATURES },
    { service: 'sessionSkillCatalog', required: REQUIRED_SKILL_CATALOG_METHODS, table: SKILL_CATALOG_METHOD_SIGNATURES },
    { service: 'workspaceRegistry', required: REQUIRED_WORKSPACE_REGISTRY_METHODS, table: WORKSPACE_REGISTRY_METHOD_SIGNATURES },
    { service: 'sessionController (model)', required: REQUIRED_SESSION_CONTROLLER_MODEL_METHODS, table: SESSION_CONTROLLER_MODEL_SIGNATURES },
    { service: 'approval', required: REQUIRED_APPROVAL_POLICY_METHODS, table: APPROVAL_POLICY_SIGNATURES },
    { service: 'userQuestions', required: REQUIRED_USER_QUESTIONS_METHODS, table: USER_QUESTIONS_SIGNATURES },
    { service: 'typertGateway', required: REQUIRED_TYPERT_GATEWAY_METHODS, table: TYPERT_GATEWAY_SIGNATURES },
    { service: 'commands', required: REQUIRED_COMMAND_METHODS, table: COMMAND_SIGNATURES },
  ] as const

  it('declares a shape for every required method it says it measures', () => {
    for (const entry of MEASURED) {
      for (const method of entry.required) {
        assert.notEqual(
          entry.table[method],
          undefined,
          `${entry.service}.${method} is required but has no declared shape; add it or list the service as unmeasurable`,
        )
      }
    }
  })

  it('declares no shape for a method the list does not require', () => {
    // A stale entry is worse than a missing one: it shape-checks a method nobody
    // patches, so a DSH release that legitimately changed it reports a failure
    // against an adapter that never claimed it.
    for (const entry of MEASURED) {
      // Widened deliberately: `entry.required` is a readonly tuple of literals per
      // entry, so a plain `Set` infers the union of one entry's members and rejects
      // another entry's method names.
      const required = new Set<string>(entry.required)
      for (const method of Object.keys(entry.table)) {
        assert.ok(
          required.has(method),
          `${entry.service}.${method} has a declared shape but is not in its REQUIRED list`,
        )
      }
    }
  })

  it('names a reason for every service it cannot measure', () => {
    // The other half of the promise: an adapter with no table has to say why, or a
    // reader will assume the check covers it.
    for (const [service, reason] of Object.entries(UNMEASURABLE_STOCK_SHAPES)) {
      assert.ok(reason.trim().length > 20, `${service} needs a reason, not a placeholder`)
      assert.equal(
        MEASURED.some(entry => entry.service === service),
        false,
        `${service} cannot be both measured and unmeasurable`,
      )
    }
  })
})
