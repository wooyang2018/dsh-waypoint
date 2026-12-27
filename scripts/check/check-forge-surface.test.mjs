/**
 * The generated Forge descriptor gate has to reject every way the native wire
 * face can drift from `FORGE_PANEL_METHODS`.
 *
 * `check-forge-surface.mjs` runs from `pretypecheck`. A false negative leaves a
 * native Session method silently local, or lets a table entry address the wrong
 * wire fields. The suite therefore drives the pure judgement and the file-shaped
 * gate against a synthetic repository in a temp directory, and separately reads
 * the real installed rc5 artifact so the fixture is not the only shape tested.
 * Nothing from the official generated module is copied into this repository.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { after, describe, it } from 'node:test'
import { dirname, join } from 'node:path'

import { repoRoot } from '../lib/paths.mjs'
import {
  AUTHORITY_FILE,
  DESCRIPTOR_FILE,
  FORGE_PACKAGE,
  FORGE_VERSION,
  checkForgeSurface,
  parseForgePanelMethods,
  parseGeneratedForgeDescriptor,
} from './check-forge-surface.mjs'

/**
 * @typedef {{ name: string, mode: 'call' | 'stream', fields: string[] }} TableEntry
 * @typedef {{ methods?: Record<string, Record<string, any>>, table?: readonly TableEntry[], omit?: readonly string[], files?: Record<string, string | null>, withPackage?: boolean }} FixtureOptions
 */

const PACKAGE_DIR = `node_modules/${FORGE_PACKAGE}`
const PACKAGE_MANIFEST = `${PACKAGE_DIR}/package.json`
const GENERATED_FILE = `${PACKAGE_DIR}/${DESCRIPTOR_FILE}`

/** Temp trees created here, removed after the suite. @type {string[]} */
const created = []

after(() => {
  for (const root of created) rmSync(root, { recursive: true, force: true })
})

/** The fixture's authority table. @type {readonly TableEntry[]} */
const BASE_TABLE = [
  { name: 'follow', mode: 'stream', fields: [] },
  { name: 'refresh', mode: 'call', fields: [] },
  { name: 'changesLens', mode: 'stream', fields: ['request'] },
  { name: 'changeRequestReview', mode: 'call', fields: ['url', 'headSha', 'fresh'] },
  { name: 'worktreeCleanup', mode: 'call', fields: ['revision'] },
]

/**
 * Generated declarations mirroring the real rc5 host artifact's relevant shapes:
 * unary omits `mode`, stream carries `mode: 'stream'`, a lookup parameter has an
 * explicit `wire: 'sessionId'`, an ordinary parameter's wire defaults to its
 * name, and a directly named `sessionId` parameter omits `wire` entirely.
 *
 * It also carries methods that stay native by design: stream methods with no
 * Session first wire, URL/global unary methods, and a context-scoped method.
 *
 * @returns {Record<string, Record<string, any>>} Fresh fixture generated methods.
 */
function baselineDescriptor() {
  return {
    'forgePanel/follow': {
      service: 'forgePanel',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'session', wire: 'sessionId', source: 'lookup' }],
      cancellation: { parameter: 'signal' },
    },
    'forgePanel/refresh': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'sessionId', source: 'json' }],
      cancellation: { parameter: 'signal' },
    },
    'forgePanel/changesLens': {
      service: 'forgePanel',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'session', wire: 'sessionId', source: 'lookup' },
        { name: 'request', source: 'json' },
      ],
    },
    'forgePanel/changeRequestReview': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'session', wire: 'sessionId', source: 'lookup' },
        { name: 'url', source: 'json' },
        { name: 'headSha', source: 'json' },
        { name: 'fresh', source: 'json' },
      ],
    },
    'forgePanel/worktreeCleanup': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'sessionId', source: 'json' },
        { name: 'revision', source: 'json' },
      ],
    },
    // Native methods deliberately absent from FORGE_PANEL_METHODS.
    'forgePanel/changeRequestStates': {
      service: 'forgePanel',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
    },
    'forgePanel/hostReadiness': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'forge', source: 'json' }, { name: 'host', source: 'json' }],
    },
    'forgePanel/reviewActivity': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'url', source: 'json' }],
    },
    'forgePanel/contextReceiver': {
      service: 'forgePanel',
      mode: 'stream',
      invocation: { kind: 'context', context: 'session', wire: 'sessionId', codec: { mode: 'strict' } },
      parameters: [{ name: 'session', wire: 'sessionId', source: 'lookup' }],
    },
    'forgePanel/pluginList': {
      service: 'forgePanel',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'pluginId', source: 'json' }],
    },
  }
}

/**
 * Protocol source text for the fixture table.
 * @param {readonly TableEntry[]} entries Fixture authority entries.
 * @returns {string} TypeScript source with the exported table declaration.
 */
function authoritySource(entries) {
  const rows = entries.map(
    entry => `  { name: ${JSON.stringify(entry.name)}, mode: ${JSON.stringify(entry.mode)}, fields: [${entry.fields.map(field => JSON.stringify(field)).join(', ')}] },`,
  )
  return [
    '// Synthetic authority for a Forge surface gate fixture.',
    'export interface ForgePanelMethodSpec { readonly name: string; readonly mode: "call" | "stream"; readonly fields: readonly string[] }',
    'export const FORGE_PANEL_METHODS = [',
    ...rows,
    '] as const satisfies readonly ForgePanelMethodSpec[]',
    '',
  ].join('\n')
}

/**
 * Generated-module text around a fixture method map. The top-level throw is
 * intentional: the checker parses syntax and must never execute this module.
 * @param {Record<string, Record<string, any>>} methods Fixture generated declarations.
 * @returns {string} Generated-module-shaped JavaScript.
 */
function generatedSource(methods) {
  return [
    '// Generated fixture shaped like lib/typert.host.js; it must only be parsed.',
    "import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'",
    "throw new Error('generated Forge fixture must never execute')",
    `const $remote = createTypertRemoteInfo({ package: ${JSON.stringify(FORGE_PACKAGE)}, methods: ${JSON.stringify(methods)} }, z)`,
    'export const TYPERT = { invocations: $remote.descriptors }',
    '',
  ].join('\n')
}

/**
 * Root manifest fixture pinning the official artifact exactly.
 * @returns {string} JSON text.
 */
function rootManifest() {
  return `${JSON.stringify({
    name: 'forge-surface-fixture',
    private: true,
    devDependencies: { [FORGE_PACKAGE]: FORGE_VERSION },
  }, null, 2)}\n`
}

/**
 * Installed package manifest fixture declaring the generated Typert export.
 * @param {Record<string, any>} [overrides] Values to replace or add.
 * @returns {string} JSON text.
 */
function installedManifest(overrides = {}) {
  return `${JSON.stringify({
    name: FORGE_PACKAGE,
    version: FORGE_VERSION,
    exports: { './typert': { types: './lib/typert.host.d.ts', default: `./${DESCRIPTOR_FILE}` } },
    ...overrides,
  }, null, 2)}\n`
}

/**
 * Write one file below a fixture root, creating parent directories.
 * @param {string} root Temp repository root.
 * @param {string} relative POSIX-separated path.
 * @param {string} text File text.
 */
function write(root, relative, text) {
  const full = join(root, ...relative.split('/'))
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
}

/**
 * Build a temp repository-shaped fixture. Only the files the gate reads exist;
 * omitting the package directory, manifest or generated artifact is deliberate.
 * @param {FixtureOptions} [options] Fixture variations.
 * @returns {string} Temp root.
 */
function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-waypoint-forge-surface-'))
  created.push(root)
  /** @type {Record<string, string | null>} */
  const files = {
    [AUTHORITY_FILE]: authoritySource(options.table ?? BASE_TABLE),
    'package.json': rootManifest(),
    [PACKAGE_MANIFEST]: installedManifest(),
    [GENERATED_FILE]: generatedSource(options.methods ?? baselineDescriptor()),
  }
  if (options.withPackage === false) {
    files[PACKAGE_MANIFEST] = null
    files[GENERATED_FILE] = null
  }
  for (const [relative, text] of Object.entries(options.files ?? {})) files[relative] = text
  for (const relative of options.omit ?? []) files[relative] = null
  for (const [relative, text] of Object.entries(files)) {
    if (text !== null) write(root, relative, text)
  }
  return root
}

/**
 * Run the file-shaped check over a fixture, with the generated methods mutated.
 * @param {(methods: Record<string, Record<string, any>>) => void} mutate Changes applied to a fresh baseline descriptor.
 * @returns {string[]} Problems found.
 */
function problemsAfterMutation(mutate) {
  const methods = baselineDescriptor()
  mutate(methods)
  return [...checkForgeSurface({ root: fixture({ methods }) }).problems]
}

/**
 * Look up one fixture method, asserting it exists so test mutations type-check
 * under `noUncheckedIndexedAccess` without non-null assertion syntax.
 * @param {Record<string, Record<string, any>>} methods Fixture generated methods.
 * @param {string} endpoint Generated endpoint key.
 * @returns {Record<string, any>} The mutable fixture declaration.
 */
function methodOf(methods, endpoint) {
  const found = methods[endpoint]
  assert.ok(found, `fixture must declare ${endpoint}`)
  return found
}

describe('the installed official rc5 Forge descriptor', () => {
  it('passes the repository gate and captures the real rc5 inventory', () => {
    // The devDependency is exact, so this always reads an installed artifact.
    // There is no condition here that could turn its absence into a skip.
    const result = checkForgeSurface()
    assert.deepEqual(result.problems, [])
    assert.equal(result.tableCount, 36)
    assert.equal(result.descriptorCount, 65)
  })

  it('reads the actual generated calling conventions without importing the module', () => {
    const source = readFileSync(join(repoRoot, ...GENERATED_FILE.split('/')), 'utf8')
    const descriptor = parseGeneratedForgeDescriptor(source, DESCRIPTOR_FILE)
    assert.equal(descriptor.packageName, FORGE_PACKAGE)
    assert.equal(descriptor.methods.length, 65)

    /** @param {string} name Native method name without its namespace. */
    const actual = name => {
      const found = descriptor.methods.find(method => method.method === name)
      assert.ok(found, `the installed rc5 descriptor must declare forgePanel/${name}`)
      return found
    }
    // Explicit lookup wire, stream mode.
    assert.deepEqual(
      { mode: actual('follow').mode, kind: actual('follow').invocationKind, wires: actual('follow').parameters.map(p => p.wire) },
      { mode: 'stream', kind: 'direct', wires: ['sessionId'] },
    )
    // Unary omits mode; its directly named sessionId parameter omits wire too.
    assert.deepEqual(
      { mode: actual('refresh').mode, kind: actual('refresh').invocationKind, wires: actual('refresh').parameters.map(p => p.wire) },
      { mode: 'unary', kind: 'direct', wires: ['sessionId'] },
    )
    // SessionId is itself a business parameter here (no lookup alias).
    assert.deepEqual(actual('worktreeCleanup').parameters.map(p => p.wire), ['sessionId', 'revision'])
    assert.equal(actual('worktreeCleanup').mode, 'unary')
    // A global read and a stream with no Session first wire stay outside the table.
    assert.deepEqual(actual('hostReadiness').parameters.map(p => p.wire), ['forge', 'host'])
    assert.deepEqual(actual('changeRequestStates').parameters, [])
    assert.equal(actual('changeRequestStates').mode, 'stream')
  })

  it('parses the real protocol authority with all entries in order', () => {
    const table = parseForgePanelMethods(readFileSync(join(repoRoot, ...AUTHORITY_FILE.split('/')), 'utf8'))
    assert.equal(table.length, 36)
    assert.deepEqual(table.filter(entry => entry.mode === 'stream').map(entry => entry.name), ['changesLens', 'follow'])
    assert.ok(table.every(entry => !entry.fields.includes('sessionId')))
  })
})

describe('a synthetic repository that agrees with its generated descriptor', () => {
  it('reports no problems and counts both sides', () => {
    const root = fixture()
    const result = checkForgeSurface({ root })
    assert.deepEqual(result.problems, [])
    assert.equal(result.tableCount, BASE_TABLE.length)
    assert.equal(result.descriptorCount, Object.keys(baselineDescriptor()).length)
  })

  it('parses generated syntax instead of executing it', () => {
    const source = generatedSource(baselineDescriptor())
    assert.match(source, /throw new Error\('generated Forge fixture must never execute'\)/u)
    // If checkForgeSurface evaluated the fixture's top-level throw, this would throw.
    assert.deepEqual(checkForgeSurface({ root: fixture() }).problems, [])
  })

  it('keeps global, URL-scoped and context-scoped native methods out of the reverse rule', () => {
    // baselineDescriptor carries hostReadiness (first wire forge), reviewActivity
    // (first wire url), pluginList (first wire pluginId), changeRequestStates
    // (no parameters) and contextReceiver (context invocation even though its
    // first parameter carries sessionId). None requires a FORGE_PANEL_METHODS entry.
    const table = [...BASE_TABLE]
    const result = checkForgeSurface({ root: fixture({ table }) })
    assert.deepEqual(result.problems, [])
    assert.ok(table.every(entry => !['hostReadiness', 'reviewActivity', 'pluginList', 'contextReceiver', 'changeRequestStates'].includes(entry.name)))
  })
})

describe('an unreadable or incomplete Forge input fails closed', () => {
  it('fails when the installed official package directory is missing', () => {
    const root = fixture({ withPackage: false })
    const { problems } = checkForgeSurface({ root })
    assert.ok(problems.length > 0, 'a missing package is never skipped')
    assert.ok(problems.some(problem => problem.includes(`installed ${FORGE_PACKAGE}@${FORGE_VERSION} is missing`)))
  })

  it('fails when the installed package manifest is missing', () => {
    const root = fixture({ omit: [PACKAGE_MANIFEST] })
    const { problems } = checkForgeSurface({ root })
    assert.deepEqual(problems, [`${PACKAGE_MANIFEST}: installed package manifest is missing`])
  })

  it('fails when the generated descriptor artifact is missing', () => {
    const root = fixture({ omit: [GENERATED_FILE] })
    const { problems } = checkForgeSurface({ root })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /generated Forge host descriptor is missing/u)
    assert.match(problems[0] ?? '', /never skips/u)
  })

  it('fails when the generated artifact cannot be parsed or has no generated descriptor', () => {
    const truncated = fixture({ files: { [GENERATED_FILE]: 'export const TYPERT = {' } })
    assert.ok(checkForgeSurface({ root: truncated }).problems.some(problem => problem.includes('syntax error')))

    const noFactory = fixture({ files: { [GENERATED_FILE]: 'export const TYPERT = { invocations: [] }\n' } })
    const { problems } = checkForgeSurface({ root: noFactory })
    assert.ok(problems.some(problem => problem.includes('expected one generated $remote descriptor, found 0')))
  })

  it('fails when the protocol authority table is missing', () => {
    const root = fixture({ omit: [AUTHORITY_FILE] })
    const { problems } = checkForgeSurface({ root })
    assert.deepEqual(problems, [`${AUTHORITY_FILE}: cannot read the Forge protocol table`])
  })
})

describe('the installed package identity and exact rc5 pin', () => {
  it('rejects a root devDependency that is not the exact pinned version', () => {
    const root = fixture({
      files: {
        'package.json': `${JSON.stringify({ devDependencies: { [FORGE_PACKAGE]: `^${FORGE_VERSION}` } })}\n`,
      },
    })
    const { problems } = checkForgeSurface({ root })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /expected exact 0\.3\.0-rc\.5/u)
  })

  it('rejects another installed release and a different package name', () => {
    const wrongVersion = fixture({
      files: { [PACKAGE_MANIFEST]: installedManifest({ version: '0.3.0-rc.4' }) },
    })
    assert.deepEqual(checkForgeSurface({ root: wrongVersion }).problems, [
      `${PACKAGE_MANIFEST}: installed version is "0.3.0-rc.4", expected exact ${FORGE_VERSION}`,
    ])

    const wrongName = fixture({
      files: { [PACKAGE_MANIFEST]: installedManifest({ name: '@deepseek-ai/another-forge-package' }) },
    })
    const { problems } = checkForgeSurface({ root: wrongName })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /package name is "@deepseek-ai\/another-forge-package"/u)
  })

  it('rejects a package that does not export ./typert as the generated host file', () => {
    const root = fixture({
      files: {
        [PACKAGE_MANIFEST]: `${JSON.stringify({
          name: FORGE_PACKAGE,
          version: FORGE_VERSION,
          exports: { './typert': { default: './lib/another-host.js' } },
        })}\n`,
      },
    })
    const { problems } = checkForgeSurface({ root })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /exports\["\.\/typert"\]\.default must be "\.\/lib\/typert\.host\.js"/u)
  })
})

describe('forward direction: every table entry must match its generated declaration', () => {
  it('fails when a listed method is missing from the generated descriptor', () => {
    const problems = problemsAfterMutation(methods => { delete methods['forgePanel/follow'] })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/follow: listed in FORGE_PANEL_METHODS but missing/u)
  })

  it('fails when a listed method is renamed in the generated descriptor', () => {
    const problems = problemsAfterMutation(methods => {
      methods['forgePanel/followRenamed'] = methodOf(methods, 'forgePanel/follow')
      delete methods['forgePanel/follow']
    })
    // The rename fails both directions: the listed name vanished, and the
    // replacement is a Session-scoped direct method not present in the table.
    assert.deepEqual(problems, [
      'forgePanel/follow: listed in FORGE_PANEL_METHODS but missing from the installed generated host descriptor',
      "forgePanel/followRenamed: Session-scoped direct method (first wire 'sessionId') is missing from FORGE_PANEL_METHODS",
    ])
  })

  it('fails when a call entry is generated as a stream', () => {
    const problems = problemsAfterMutation(methods => { methodOf(methods, 'forgePanel/refresh').mode = 'stream' })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/refresh: mode mismatch: FORGE_PANEL_METHODS says call \(unary\).*generated descriptor is stream/u)
  })

  it('fails when a stream entry is generated without stream mode (unary)', () => {
    const problems = problemsAfterMutation(methods => { delete methodOf(methods, 'forgePanel/follow').mode })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/follow: mode mismatch: FORGE_PANEL_METHODS says stream \(stream\).*generated descriptor is unary/u)
  })

  it('fails when a generated mode is neither omitted for unary nor stream', () => {
    const methods = baselineDescriptor()
    methodOf(methods, 'forgePanel/follow').mode = 'call'
    const { problems } = checkForgeSurface({ root: fixture({ methods }) })
    assert.ok(problems.some(problem => problem.includes("generated mode must be omitted for unary or be 'stream'; found 'call'")))
  })

  it('fails when a listed direct method is generated as context-invoked', () => {
    const problems = problemsAfterMutation(methods => {
      methodOf(methods, 'forgePanel/refresh').invocation = { kind: 'context', context: 'session', wire: 'sessionId', codec: { mode: 'strict' } }
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/refresh: invocation\.kind is 'context' but FORGE_PANEL_METHODS requires 'direct'/u)
  })

  it('fails when the first generated parameter is missing', () => {
    const problems = problemsAfterMutation(methods => { methodOf(methods, 'forgePanel/refresh').parameters = [] })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/refresh: generated descriptor declares no first parameter; expected first wire 'sessionId'/u)
  })

  it('fails when the first wire alias is not sessionId', () => {
    const wrongSessionAlias = problemsAfterMutation(methods => {
      methodOf(methods, 'forgePanel/refresh').parameters[0].wire = 'session'
    })
    assert.equal(wrongSessionAlias.length, 1)
    assert.match(wrongSessionAlias[0] ?? '', /forgePanel\/refresh: first parameter wire is 'session' but FORGE_PANEL_METHODS requires 'sessionId'/u)

    // Omitting `wire` defaults it to `name`; that fallback must not hide a
    // lookup parameter still named `session` without the generated alias.
    const implicitNonWire = problemsAfterMutation(methods => {
      methodOf(methods, 'forgePanel/follow').parameters[0] = { name: 'session', source: 'lookup' }
    })
    assert.equal(implicitNonWire.length, 1)
    assert.match(implicitNonWire[0] ?? '', /forgePanel\/follow: first parameter wire is 'session' but FORGE_PANEL_METHODS requires 'sessionId'/u)
  })

  it('fails when remaining wire fields are in the wrong order', () => {
    const problems = problemsAfterMutation(methods => {
      const review = methodOf(methods, 'forgePanel/changeRequestReview')
      const parameters = review.parameters
      review.parameters = [parameters[0], parameters[2], parameters[1], parameters[3]]
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/changeRequestReview: remaining wire fields are \[headSha, url, fresh\] but FORGE_PANEL_METHODS expects \[url, headSha, fresh\]/u)
  })

  it('fails when a remaining wire field is renamed', () => {
    const problems = problemsAfterMutation(methods => {
      methodOf(methods, 'forgePanel/changeRequestReview').parameters[2].name = 'sha'
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/changeRequestReview: remaining wire fields are \[url, sha, fresh\] but FORGE_PANEL_METHODS expects \[url, headSha, fresh\]/u)
  })

  it('fails when a remaining wire field is missing or extra', () => {
    const missing = problemsAfterMutation(methods => {
      const review = methodOf(methods, 'forgePanel/changeRequestReview')
      review.parameters = review.parameters.slice(0, 3)
    })
    assert.equal(missing.length, 1)
    assert.match(missing[0] ?? '', /remaining wire fields are \[url, headSha\] but FORGE_PANEL_METHODS expects \[url, headSha, fresh\]/u)

    const extra = problemsAfterMutation(methods => {
      methodOf(methods, 'forgePanel/worktreeCleanup').parameters.push({ name: 'signal', source: 'json' })
    })
    assert.equal(extra.length, 1)
    assert.match(extra[0] ?? '', /forgePanel\/worktreeCleanup: remaining wire fields are \[revision, signal\] but FORGE_PANEL_METHODS expects \[revision\]/u)
  })
})

describe('reverse direction: a new Session-scoped direct method cannot stay unlisted', () => {
  it('fails when the generated descriptor adds an explicit-session Session direct method', () => {
    const problems = problemsAfterMutation(methods => {
      methods['forgePanel/newSessionMethod'] = {
        service: 'forgePanel',
        invocation: { kind: 'direct' },
        parameters: [{ name: 'session', wire: 'sessionId', source: 'lookup' }, { name: 'extra', source: 'json' }],
      }
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/newSessionMethod: Session-scoped direct method \(first wire 'sessionId'\) is missing from FORGE_PANEL_METHODS/u)
  })

  it('fails when the first wire is sessionId only through the omitted-wire name fallback', () => {
    const problems = problemsAfterMutation(methods => {
      methods['forgePanel/newSessionIdMethod'] = {
        service: 'forgePanel',
        mode: 'stream',
        invocation: { kind: 'direct' },
        parameters: [{ name: 'sessionId', source: 'json' }],
      }
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /forgePanel\/newSessionIdMethod: Session-scoped direct method/u)
  })

  it('does not call a later session wire Session-scoped when the first wire is not sessionId', () => {
    // The reverse rule is about the first wire. A URL-addressed native method
    // that also accepts a session later must remain local, not enter the table.
    const problems = problemsAfterMutation(methods => {
      methods['forgePanel/urlWithSessionLater'] = {
        service: 'forgePanel',
        invocation: { kind: 'direct' },
        parameters: [{ name: 'url', source: 'json' }, { name: 'session', wire: 'sessionId', source: 'lookup' }],
      }
    })
    assert.deepEqual(problems, [])
  })
})
