/**
 * Read an interface's member names out of `types.ts` through `tsc`.
 *
 * Two suites need the same answer — the guard table must describe every field
 * (schema-fields.test.ts) and a request body must forward every field
 * (protocol.test.ts) — so it lives here rather than being copied. It is not a
 * `.test.ts`: the runner's glob is `test/*.test.ts`, and a file named that way
 * would run these helpers as cases twice over.
 *
 * A real program rather than a regex: `HostInfo` has optional members, comments
 * between members, and a union-typed field, and a text scan gets the first two
 * wrong without failing.
 *
 * @module test/interface-fields
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * Member names of one interface, in declaration order.
 *
 * @param name - interface name in `types.ts`.
 * @returns its property names.
 */
export function interfaceFields(name: string): string[] {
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
