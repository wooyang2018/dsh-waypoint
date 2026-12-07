/**
 * A generated guard is only worth having if the table stays honest.
 *
 * The failure this suite exists for is the one a table cannot prevent by itself: a
 * field added to the `interface` in `types.ts` and not to the table in
 * `schema-fields.ts`. That compiles. The guard keeps accepting payloads without the
 * field. The call site reads it as required, gets `undefined`, and the symptom is a
 * host card missing a column — found by someone comparing two files by eye.
 *
 * So the two are compared mechanically, in both directions:
 *
 * - every key the interface declares is described by the table;
 * - every key the table describes exists on the interface.
 *
 * The interface side is read from the TypeScript compiler rather than by parsing
 * text, because a comment, a nested interface or a re-export must not be mistaken
 * for a field.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import ts from 'typescript'

import { SHAPES, literal, literalTrue, nullableString, optional, string } from '../src/schema-fields.ts'
import { guardFromShape } from '../src/validation.ts'

/**
 * Member names of one interface, read through `tsc`.
 *
 * A real program rather than a regex: `HostInfo` has optional members, comments
 * between members, and a union-typed field, and a text scan gets the first two
 * wrong without failing.
 *
 * @param name - interface name in `types.ts`.
 * @returns its property names in declaration order.
 */
function interfaceFields(name: string): string[] {
  const entry = join(import.meta.dirname, '..', 'src', 'types.ts')
  const program = ts.createProgram([entry], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
  })
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(entry)
  assert.ok(source !== undefined, 'types.ts is part of the program')
  let found: ts.InterfaceDeclaration | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) found = node
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(found !== undefined, `types.ts declares ${name}`)
  const type = checker.getTypeAtLocation(found)
  return checker.getPropertiesOfType(type).map(symbol => symbol.getName())
}

describe('a table-backed guard covers its interface', () => {
  it('describes every field HostInfo declares', () => {
    const declared = interfaceFields('HostInfo')
    const described = Object.keys(SHAPES.HostInfo)
    assert.deepEqual(
      [...declared].sort(),
      [...described].sort(),
      'schema-fields.ts must describe exactly the fields types.ts declares',
    )
  })

  it('describes no field HostInfo does not declare', () => {
    // Stated separately so the failure names which direction broke: a table entry
    // for a removed field means the guard still requires a key the type dropped.
    const declared = new Set(interfaceFields('HostInfo'))
    for (const key of Object.keys(SHAPES.HostInfo)) {
      assert.equal(declared.has(key), true, `${key} is in the table but not on HostInfo`)
    }
  })
})

describe('every table-backed guard covers its interface', () => {
  // Driven by the table rather than a list, so a new entry is covered the moment it
  // is added instead of when someone remembers to add a case.
  for (const name of Object.keys(SHAPES)) {
    it(`describes exactly the fields ${name} declares`, () => {
      const declared = interfaceFields(name).sort()
      const shape = (SHAPES as Readonly<Record<string, Readonly<Record<string, unknown>>>>)[name]
      assert.ok(shape !== undefined)
      const described = Object.keys(shape).sort()
      assert.deepEqual(described, declared, `${name}: table and interface agree`)
    })
  }
})

describe('strict field kinds', () => {
  it('does not accept false where the interface says true', () => {
    // `AcceptedResult.accepted` is the interface's `true`, not "a boolean". A guard
    // that admitted `false` would turn a host's refusal into a success at every call
    // site that reads `accepted`, which is the one looseness this vocabulary must not
    // have — so it is a distinct kind rather than `boolean()`.
    const guard = guardFromShape({ accepted: literalTrue() })
    assert.equal(guard({ accepted: true }), true)
    assert.equal(guard({ accepted: false }), false)
    assert.equal(guard({ accepted: 'true' }), false)
    assert.equal(guard({}), false)
  })

  it('accepts exactly one literal value', () => {
    const guard = guardFromShape({ origin: literal('subagent') })
    assert.equal(guard({ origin: 'subagent' }), true)
    assert.equal(guard({ origin: 'other' }), false)
    assert.equal(guard({ origin: '' }), false)
  })

  it('keeps null distinguishable from a missing value', () => {
    // `workspaceId: null` means ungrouped; an absent key means the host did not
    // report it. Collapsing them is how a Session gets filed under the wrong heading.
    const guard = guardFromShape({ workspaceId: nullableString() })
    assert.equal(guard({ workspaceId: null }), true, 'null is a reported value')
    assert.equal(guard({ workspaceId: '/x' }), true)
    assert.equal(guard({}), false, 'absence is not a value')
  })
})

describe('the generator', () => {
  it('requires a non-optional field to be present', () => {
    const guard = guardFromShape({ name: string() })
    assert.equal(guard({ name: 'x' }), true)
    assert.equal(guard({}), false, 'absence of a required key is a rejection')
  })

  it('accepts an absent optional field but not a wrong-typed one', () => {
    const guard = guardFromShape({ name: optional(string()) })
    assert.equal(guard({}), true)
    assert.equal(guard({ name: 'x' }), true)
    assert.equal(guard({ name: 5 }), false, 'present and wrong is still wrong')
  })

  it('rejects a non-object', () => {
    const guard = guardFromShape({ name: string() })
    for (const value of [null, undefined, 'x', 5, []]) {
      assert.equal(guard(value), false, String(value))
    }
  })

  it('does not treat an inherited property as present', () => {
    // `Object.hasOwn`, not `in`: a prototype chain must not be able to satisfy a
    // required field, which is how a payload can look complete to a naive guard.
    const guard = guardFromShape({ name: string() })
    const inherited = Object.create({ name: 'from-prototype' })
    assert.equal(guard(inherited), false)
  })
})
