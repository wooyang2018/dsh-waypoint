/**
 * Fail when a native Forge method drifts from the waypoint wire allowlist.
 *
 * `packages/protocol/src/forge.ts` owns `FORGE_PANEL_METHODS`: which native
 * `forgePanel` methods a mirrored Session may delegate, whether each is a unary
 * `call` or a `stream`, and which wire fields follow `sessionId`. The installed
 * official Forge package ships the authoritative generated host descriptor in
 * `lib/typert.host.js`. That artifact is parsed as JavaScript syntax by the
 * TypeScript compiler's parser — it is never imported or executed, and neither
 * is the protocol source.
 *
 * The check is deliberately bidirectional. A table entry must name an existing
 * generated method whose mode, direct invocation, first wire field and ordered
 * remaining wire fields agree with the table. Going the other way, every
 * `direct` generated method under `forgePanel` whose first wire field is
 * `sessionId` must be listed, so a newly added Session-scoped native method is
 * a failure instead of silently staying local. Methods without that first wire
 * field and context-scoped invocations stay out of the allowlist by design.
 *
 * The official package is a root devDependency pinned to the tested rc5
 * release. A missing package, manifest or generated artifact is a failure; it
 * is never a skip, because a green run that read no descriptor proves nothing.
 *
 * @module scripts/check/check-forge-surface
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

import { isMain } from '../lib/entry.mjs'
import { repoRoot } from '../lib/paths.mjs'

/** Official package whose generated host descriptor is the native Forge wire face. */
export const FORGE_PACKAGE = '@deepseek-ai/dsh-experimental-client-ui-forge'

/** The release whose generated descriptor the protocol table and this gate pin. */
export const FORGE_VERSION = '0.4.0-rc.1'

/** Relative source of the authority table, in repository spelling. */
export const AUTHORITY_FILE = 'packages/protocol/src/forge.ts'

/** Relative path of the generated host descriptor exported by `./typert`. */
export const DESCRIPTOR_FILE = 'lib/typert.host.js'

/** The generated descriptor, relative to the repository root. */
const DESCRIPTOR_LABEL = `node_modules/${FORGE_PACKAGE}/${DESCRIPTOR_FILE}`

/** Namespace whose Session-scoped direct methods this plugin forwards. */
const NAMESPACE = 'forgePanel'

/** Wire field through which a forwarded method addresses its owning Session. */
const SESSION_WIRE = 'sessionId'

/**
 * @typedef {'call' | 'stream'} ForgeTableMode
 * @typedef {{ readonly name: string, readonly mode: ForgeTableMode, readonly fields: readonly string[] }} ForgeTableEntry
 * @typedef {{ readonly name: string, readonly wire: string }} ForgeWireParameter
 * @typedef {{
 *   readonly endpoint: string,
 *   readonly method: string,
 *   readonly mode: 'unary' | 'stream',
 *   readonly invocationKind: string,
 *   readonly parameters: readonly ForgeWireParameter[],
 * }} ForgeDescriptorMethod
 * @typedef {{ readonly packageName: string, readonly methods: readonly ForgeDescriptorMethod[] }} ForgeDescriptor
 * @typedef {{ readonly problems: readonly string[], readonly tableCount: number, readonly descriptorCount: number }} ForgeSurfaceResult
 */

/**
 * A readable error message without depending on the error's prototype.
 * @param {unknown} error The thrown value.
 * @returns {string} Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Parse errors are recorded by TypeScript but omitted from the public SourceFile type.
 * @param {ts.SourceFile} file Parsed source.
 * @returns {readonly ts.Diagnostic[]} Parser diagnostics.
 */
function parseErrors(file) {
  const internal = /** @type {ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }} */ (file)
  return internal.parseDiagnostics ?? []
}

/**
 * Parse one module as syntax only, rejecting broken or non-JavaScript/TypeScript text.
 * @param {string} source Source text.
 * @param {string} label Relative filename used in messages.
 * @param {ts.ScriptKind} kind Language to parse.
 * @returns {ts.SourceFile} Parsed syntax tree.
 */
function parseSyntax(source, label, kind) {
  const file = ts.createSourceFile(label, source, ts.ScriptTarget.Latest, true, kind)
  const [first] = parseErrors(file)
  if (first !== undefined) {
    throw new Error(`${label}: syntax error: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`)
  }
  return file
}

/**
 * Strip syntax-only wrappers around a value: parentheses, `as` and `satisfies`.
 * @param {ts.Expression} expression Expression to unwrap.
 * @returns {ts.Expression} The underlying expression.
 */
function unwrapExpression(expression) {
  let current = expression
  while (
    ts.isAsExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

/**
 * The decoded static key of a property name, or `undefined` for computed keys.
 * @param {ts.PropertyName} name Property name node.
 * @returns {string | undefined} Key text when statically named.
 */
function staticKey(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  return undefined
}

/**
 * A string value from a literal or untagged template without substitutions.
 * @param {ts.Expression} expression Value expression.
 * @param {string} where Diagnostic label.
 * @returns {string} Decoded string.
 */
function stringLiteral(expression, where) {
  const value = unwrapExpression(expression)
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text
  throw new Error(`${where}: expected a string literal`)
}

/**
 * Require a plain object literal made only of property assignments, so a spread
 * or getter cannot smuggle in a field this structural reader would miss.
 * @param {ts.Expression} expression Value expression.
 * @param {string} where Diagnostic label.
 * @returns {ts.ObjectLiteralExpression} The object literal.
 */
function objectLiteral(expression, where) {
  const value = unwrapExpression(expression)
  if (!ts.isObjectLiteralExpression(value)) throw new Error(`${where}: expected an object literal`)
  for (const member of value.properties) {
    if (!ts.isPropertyAssignment(member)) throw new Error(`${where}: expected plain property assignments`)
  }
  return value
}

/**
 * One named property of an object literal, rejecting duplicates.
 * @param {ts.ObjectLiteralExpression} object Literal to search.
 * @param {string} name Property name.
 * @param {string} where Diagnostic label.
 * @returns {ts.PropertyAssignment | undefined} The assignment, when present.
 */
function findProperty(object, name, where) {
  /** @type {ts.PropertyAssignment | undefined} */
  let found
  for (const member of object.properties) {
    if (!ts.isPropertyAssignment(member)) throw new Error(`${where}: expected plain property assignments`)
    const key = staticKey(member.name)
    if (key === undefined) throw new Error(`${where}: computed property names are not supported`)
    if (key !== name) continue
    if (found !== undefined) throw new Error(`${where}: property "${name}" is declared twice`)
    found = member
  }
  return found
}

/**
 * One required named property of an object literal.
 * @param {ts.ObjectLiteralExpression} object Literal to search.
 * @param {string} name Property name.
 * @param {string} where Diagnostic label.
 * @returns {ts.PropertyAssignment} The assignment.
 */
function requireProperty(object, name, where) {
  const found = findProperty(object, name, where)
  if (found === undefined) throw new Error(`${where}: missing property "${name}"`)
  return found
}

/**
 * The ordered effective wire fields of a generated method parameter list.
 * Generated parameters omit `wire` when it equals `name`; the Typert runtime
 * resolves the same fallback (`parameter.wire ?? parameter.name`).
 * @param {ts.Expression} expression The `parameters` value.
 * @param {string} where Diagnostic label.
 * @returns {ForgeWireParameter[]} Parameters in declaration order.
 */
function parseParameters(expression, where) {
  const value = unwrapExpression(expression)
  if (!ts.isArrayLiteralExpression(value)) throw new Error(`${where}: expected an array literal`)
  return value.elements.map((element, index) => {
    const at = `${where}[${String(index)}]`
    const parameter = objectLiteral(element, at)
    const name = stringLiteral(requireProperty(parameter, 'name', at).initializer, `${at}.name`)
    const explicitWire = findProperty(parameter, 'wire', at)
    const wire = explicitWire === undefined ? name : stringLiteral(explicitWire.initializer, `${at}.wire`)
    return { name, wire }
  })
}

/**
 * Extract one generated `forgePanel` method declaration's wire-relevant facts.
 * @param {string} endpoint Generated endpoint key, `forgePanel/<method>`.
 * @param {ts.Expression} expression The endpoint's declaration value.
 * @returns {ForgeDescriptorMethod} The declaration's mode, invocation kind, parameters and effective wires.
 */
function parseDescriptorMethod(endpoint, expression) {
  const where = `generated ${endpoint}`
  const declaration = objectLiteral(expression, where)
  const modeProperty = findProperty(declaration, 'mode', where)
  /** @type {'unary' | 'stream'} */
  let mode = 'unary'
  if (modeProperty !== undefined) {
    const rawMode = stringLiteral(modeProperty.initializer, `${where}.mode`)
    if (rawMode !== 'stream') {
      throw new Error(`${where}: generated mode must be omitted for unary or be 'stream'; found '${rawMode}'`)
    }
    mode = 'stream'
  }
  const invocation = objectLiteral(requireProperty(declaration, 'invocation', where).initializer, `${where}.invocation`)
  const invocationKind = stringLiteral(requireProperty(invocation, 'kind', `${where}.invocation`).initializer, `${where}.invocation.kind`)
  const parameters = parseParameters(requireProperty(declaration, 'parameters', where).initializer, `${where}.parameters`)
  return {
    endpoint,
    method: endpoint.slice(NAMESPACE.length + 1),
    mode,
    invocationKind,
    parameters,
  }
}

/**
 * Read the generated Typert host descriptor without executing the module.
 *
 * The pinned rc5 artifact builds its host face as
 * `const $remote = createTypertRemoteInfo({ package, methods }, z)`. Only the
 * static first argument is read. Each `forgePanel/<method>` declaration must
 * be a plain object literal; its `mode` is absent for unary or `'stream'`, its
 * `invocation.kind` is a string literal, and `parameters` is an ordered array
 * of object literals with a string `name` and optional `wire`.
 *
 * @param {string} source Generated module text.
 * @param {string} [label] Relative filename for messages.
 * @returns {ForgeDescriptor} The package name and every Forge namespace declaration.
 */
export function parseGeneratedForgeDescriptor(source, label = DESCRIPTOR_LABEL) {
  const file = parseSyntax(source, label, ts.ScriptKind.JS)
  /** @type {ts.CallExpression[]} */
  const descriptorCalls = []
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== '$remote') continue
      if (declaration.initializer === undefined) throw new Error(`${label}: $remote has no initializer`)
      const initializer = unwrapExpression(declaration.initializer)
      if (!ts.isCallExpression(initializer)) throw new Error(`${label}: $remote is not built by createTypertRemoteInfo(...)`)
      descriptorCalls.push(initializer)
    }
  }
  if (descriptorCalls.length !== 1) {
    throw new Error(`${label}: expected one generated $remote descriptor, found ${String(descriptorCalls.length)}`)
  }
  const [call] = descriptorCalls
  if (call === undefined || call.expression.getText(file) !== 'createTypertRemoteInfo') {
    throw new Error(`${label}: $remote must be built by createTypertRemoteInfo(...)`)
  }
  const [specArgument] = call.arguments
  if (specArgument === undefined) throw new Error(`${label}: createTypertRemoteInfo call has no spec argument`)
  const spec = objectLiteral(specArgument, `${label}: createTypertRemoteInfo spec`)
  const packageName = stringLiteral(requireProperty(spec, 'package', `${label}: spec`).initializer, `${label}: spec.package`)
  if (packageName !== FORGE_PACKAGE) {
    throw new Error(`${label}: descriptor belongs to ${packageName}, expected ${FORGE_PACKAGE}`)
  }
  const methods = objectLiteral(requireProperty(spec, 'methods', `${label}: spec`).initializer, `${label}: spec.methods`)
  /** @type {ForgeDescriptorMethod[]} */
  const declarations = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const member of methods.properties) {
    if (!ts.isPropertyAssignment(member)) throw new Error(`${label}: methods must be plain property assignments`)
    const endpoint = staticKey(member.name)
    if (endpoint === undefined) throw new Error(`${label}: method names must be static string keys`)
    if (!endpoint.startsWith(`${NAMESPACE}/`)) continue
    const methodName = endpoint.slice(NAMESPACE.length + 1)
    if (methodName === '' || methodName.includes('/')) throw new Error(`${label}: malformed Forge endpoint '${endpoint}'`)
    if (seen.has(endpoint)) throw new Error(`${label}: duplicate Forge endpoint '${endpoint}'`)
    seen.add(endpoint)
    declarations.push(parseDescriptorMethod(endpoint, member.initializer))
  }
  return { packageName, methods: declarations }
}

/**
 * Read `FORGE_PANEL_METHODS` from the protocol source without importing it.
 *
 * The declaration is `export const FORGE_PANEL_METHODS = [...] as const satisfies
 * readonly ForgePanelMethodSpec[]`. Each entry is an object literal with string
 * `name`, mode `'call'` or `'stream'`, and an ordered string list `fields`.
 *
 * @param {string} source Protocol source text.
 * @param {string} [label] Relative filename for messages.
 * @returns {ForgeTableEntry[]} The table, in source order.
 */
export function parseForgePanelMethods(source, label = AUTHORITY_FILE) {
  const file = parseSyntax(source, label, ts.ScriptKind.TS)
  /** @type {ts.VariableDeclaration | undefined} */
  let found
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== 'FORGE_PANEL_METHODS') continue
      if (found !== undefined) throw new Error(`${label}: FORGE_PANEL_METHODS is declared twice`)
      if ((ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) === 0) {
        throw new Error(`${label}: FORGE_PANEL_METHODS must be exported`)
      }
      found = declaration
    }
  }
  if (found === undefined || found.initializer === undefined) {
    throw new Error(`${label}: exported FORGE_PANEL_METHODS = [...] declaration is missing`)
  }
  const array = unwrapExpression(found.initializer)
  if (!ts.isArrayLiteralExpression(array)) throw new Error(`${label}: FORGE_PANEL_METHODS must be an array literal`)
  /** @type {ForgeTableEntry[]} */
  const table = []
  /** @type {Set<string>} */
  const names = new Set()
  for (const [index, element] of array.elements.entries()) {
    const where = `${label}: FORGE_PANEL_METHODS[${String(index)}]`
    const entry = objectLiteral(element, where)
    const name = stringLiteral(requireProperty(entry, 'name', where).initializer, `${where}.name`)
    if (name === '' || name.includes('/')) throw new Error(`${where}: name must be one bare Forge method name`)
    if (names.has(name)) throw new Error(`${where}: duplicate method '${name}'`)
    names.add(name)
    const rawMode = stringLiteral(requireProperty(entry, 'mode', where).initializer, `${where}.mode`)
    if (rawMode !== 'call' && rawMode !== 'stream') {
      throw new Error(`${where}.mode: expected 'call' or 'stream', found '${rawMode}'`)
    }
    const fieldsValue = unwrapExpression(requireProperty(entry, 'fields', where).initializer)
    if (!ts.isArrayLiteralExpression(fieldsValue)) throw new Error(`${where}.fields: expected an array literal`)
    /** @type {string[]} */
    const fields = []
    for (const [fieldIndex, fieldNode] of fieldsValue.elements.entries()) {
      const field = stringLiteral(fieldNode, `${where}.fields[${String(fieldIndex)}]`)
      if (field === '') throw new Error(`${where}.fields[${String(fieldIndex)}]: wire field name is empty`)
      if (field === SESSION_WIRE) throw new Error(`${where}.fields: sessionId is the leading wire, not a remaining field`)
      if (fields.includes(field)) throw new Error(`${where}.fields: duplicate wire field '${field}'`)
      fields.push(field)
    }
    table.push({ name, mode: rawMode, fields })
  }
  return table
}

/**
 * Spell ordered wire fields in a diagnostic, including an empty list.
 * @param {readonly string[]} fields Field names.
 * @returns {string} Bracketed list.
 */
function formatFields(fields) {
  return `[${fields.join(', ')}]`
}

/**
 * Check two ordered field lists for exact equality, including order and length.
 * @param {readonly string[]} actual Generated wire fields.
 * @param {readonly string[]} expected Table fields.
 * @returns {boolean} Whether both match position by position.
 */
function sameFields(actual, expected) {
  return actual.length === expected.length && actual.every((field, index) => field === expected[index])
}

/**
 * Compare the authority table with parsed generated Forge declarations.
 *
 * This is the pure judgement; it touches no files and returns one sentence per
 * problem so tests can drive every shape of drift directly.
 *
 * @param {readonly ForgeTableEntry[]} table Authority entries.
 * @param {readonly ForgeDescriptorMethod[]} declarations Generated `forgePanel` declarations.
 * @returns {string[]} Every disagreement, forward entries first, then unlisted Session-scoped methods.
 */
export function compareForgeSurface(table, declarations) {
  /** @type {string[]} */
  const problems = []
  /** @type {Map<string, ForgeDescriptorMethod>} */
  const byEndpoint = new Map(declarations.map(declaration => [declaration.endpoint, declaration]))
  /** @type {Set<string>} */
  const listed = new Set(table.map(entry => entry.name))

  for (const entry of table) {
    const endpoint = `${NAMESPACE}/${entry.name}`
    const declaration = byEndpoint.get(endpoint)
    if (declaration === undefined) {
      problems.push(`${endpoint}: listed in FORGE_PANEL_METHODS but missing from the installed generated host descriptor`)
      continue
    }
    const expectedMode = entry.mode === 'stream' ? 'stream' : 'unary'
    if (declaration.mode !== expectedMode) {
      problems.push(
        `${endpoint}: mode mismatch: FORGE_PANEL_METHODS says ${entry.mode} (${expectedMode}) but generated descriptor is ${declaration.mode}`,
      )
    }
    if (declaration.invocationKind !== 'direct') {
      problems.push(
        `${endpoint}: invocation.kind is '${declaration.invocationKind}' but FORGE_PANEL_METHODS requires 'direct'`,
      )
    }
    const first = declaration.parameters[0]
    if (first === undefined) {
      problems.push(`${endpoint}: generated descriptor declares no first parameter; expected first wire '${SESSION_WIRE}'`)
    } else if (first.wire !== SESSION_WIRE) {
      problems.push(`${endpoint}: first parameter wire is '${first.wire}' but FORGE_PANEL_METHODS requires '${SESSION_WIRE}'`)
    }
    const fields = declaration.parameters.slice(1).map(parameter => parameter.wire)
    if (!sameFields(fields, entry.fields)) {
      problems.push(
        `${endpoint}: remaining wire fields are ${formatFields(fields)} but FORGE_PANEL_METHODS expects ${formatFields(entry.fields)}`,
      )
    }
  }

  for (const declaration of declarations) {
    if (declaration.invocationKind !== 'direct') continue
    const first = declaration.parameters[0]
    if (first === undefined || first.wire !== SESSION_WIRE) continue
    if (listed.has(declaration.method)) continue
    problems.push(
      `${declaration.endpoint}: Session-scoped direct method (first wire '${SESSION_WIRE}') is missing from FORGE_PANEL_METHODS`,
    )
  }
  return problems
}

/**
 * Read an optional text file, mapping absence or unreadable permissions to `undefined`.
 * @param {string} file Absolute path.
 * @returns {string | undefined} UTF-8 text, when readable.
 */
function readIfPresent(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Parse an object-shaped JSON manifest, recording a problem if it cannot be read.
 * @param {string} text Manifest text.
 * @param {string} label Relative label for diagnostics.
 * @param {string[]} problems Accumulator for errors.
 * @returns {Record<string, unknown> | undefined} Parsed manifest.
 */
function parseManifest(text, label, problems) {
  try {
    const value = /** @type {unknown} */ (JSON.parse(text))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      problems.push(`${label}: manifest is not a JSON object`)
      return undefined
    }
    return /** @type {Record<string, unknown>} */ (value)
  } catch (error) {
    problems.push(`${label}: invalid JSON (${messageOf(error)})`)
    return undefined
  }
}

/**
 * Check the installed pinned rc5 generated Forge host descriptor against the
 * protocol table. Reads only files below `root`; never imports either module.
 *
 * @param {{ root?: string }} [options] Repository root to inspect; defaults to this checkout.
 * @returns {ForgeSurfaceResult} Problems plus how many table entries and generated methods were read.
 */
export function checkForgeSurface(options = {}) {
  const root = options.root ?? repoRoot
  /** @type {string[]} */
  const problems = []
  /** @type {ForgeTableEntry[]} */
  let table = []
  const result = () => ({ problems, tableCount: table.length, descriptorCount: 0 })

  const authorityText = readIfPresent(join(root, AUTHORITY_FILE))
  if (authorityText === undefined) {
    problems.push(`${AUTHORITY_FILE}: cannot read the Forge protocol table`)
    return result()
  }
  try {
    table = parseForgePanelMethods(authorityText, AUTHORITY_FILE)
  } catch (error) {
    problems.push(messageOf(error))
    return result()
  }

  const rootManifestText = readIfPresent(join(root, 'package.json'))
  if (rootManifestText === undefined) {
    problems.push('package.json: cannot read the workspace manifest to verify the Forge gate pin')
  } else {
    const manifest = parseManifest(rootManifestText, 'package.json', problems)
    const rawDev = manifest?.devDependencies
    const dev = typeof rawDev === 'object' && rawDev !== null && !Array.isArray(rawDev)
      ? /** @type {Record<string, unknown>} */ (rawDev)
      : undefined
    const pin = dev?.[FORGE_PACKAGE]
    if (pin !== FORGE_VERSION) {
      problems.push(
        pin === undefined
          ? `package.json: devDependencies must pin ${FORGE_PACKAGE} at exact ${FORGE_VERSION}`
          : `package.json: ${FORGE_PACKAGE} is pinned to ${JSON.stringify(pin)}, expected exact ${FORGE_VERSION}`,
      )
    }
  }

  const packageDirectory = join(root, 'node_modules', ...FORGE_PACKAGE.split('/'))
  if (!existsSync(packageDirectory)) {
    problems.push(
      `installed ${FORGE_PACKAGE}@${FORGE_VERSION} is missing at node_modules/${FORGE_PACKAGE}; run pnpm install`,
    )
    return result()
  }
  const manifestLabel = `node_modules/${FORGE_PACKAGE}/package.json`
  const packageManifestText = readIfPresent(join(packageDirectory, 'package.json'))
  if (packageManifestText === undefined) {
    problems.push(`${manifestLabel}: installed package manifest is missing`)
    return result()
  }
  const installed = parseManifest(packageManifestText, manifestLabel, problems)
  if (installed !== undefined) {
    if (installed.name !== FORGE_PACKAGE) {
      problems.push(`${manifestLabel}: package name is ${JSON.stringify(installed.name)}, expected ${FORGE_PACKAGE}`)
    }
    if (installed.version !== FORGE_VERSION) {
      problems.push(
        `${manifestLabel}: installed version is ${JSON.stringify(installed.version)}, expected exact ${FORGE_VERSION}`,
      )
    }
    const rawExports = installed.exports
    const exportMap = typeof rawExports === 'object' && rawExports !== null && !Array.isArray(rawExports)
      ? /** @type {Record<string, unknown>} */ (rawExports)
      : undefined
    const rawTypert = exportMap?.['./typert']
    const typertExport = typeof rawTypert === 'object' && rawTypert !== null && !Array.isArray(rawTypert)
      ? /** @type {Record<string, unknown>} */ (rawTypert)
      : undefined
    const target = typertExport?.default
    if (target !== `./${DESCRIPTOR_FILE}`) {
      problems.push(
        `${manifestLabel}: exports["./typert"].default must be "./${DESCRIPTOR_FILE}", found ${JSON.stringify(target)}`,
      )
    }
  }

  const descriptorText = readIfPresent(join(packageDirectory, ...DESCRIPTOR_FILE.split('/')))
  if (descriptorText === undefined) {
    problems.push(
      `${DESCRIPTOR_LABEL}: generated Forge host descriptor is missing from installed ${FORGE_PACKAGE}@${FORGE_VERSION}; the gate never skips it`,
    )
    return result()
  }
  /** @type {readonly ForgeDescriptorMethod[]} */
  let declarations = []
  try {
    declarations = parseGeneratedForgeDescriptor(descriptorText, DESCRIPTOR_LABEL).methods
  } catch (error) {
    problems.push(messageOf(error))
    return result()
  }
  problems.push(...compareForgeSurface(table, declarations))
  return { problems, tableCount: table.length, descriptorCount: declarations.length }
}

if (isMain(import.meta.url)) {
  const { problems, tableCount, descriptorCount } = checkForgeSurface()
  if (problems.length > 0) {
    console.error(`Forge host surface disagrees with FORGE_PANEL_METHODS (${String(problems.length)} problem(s)):`)
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  } else {
    process.stdout.write(
      `forge host surface: FORGE_PANEL_METHODS (${String(tableCount)} entries) matches ${FORGE_PACKAGE}@${FORGE_VERSION} (${String(descriptorCount)} generated forgePanel methods)\n`,
    )
  }
}
