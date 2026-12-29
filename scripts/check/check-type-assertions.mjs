/**
 * Fail when a new `as never` or `as unknown as` appears in the protocol surface.
 *
 * `as never` is the widest escape hatch TypeScript has: it satisfies *every*
 * parameter type at once, so `registry.execute(agent as never, line)` stops
 * checking the object it is handed, and the mismatch surfaces as a crash on the
 * host rather than as a compile error. `as unknown as T` is the same permission
 * spelled one hop longer, used here to cross `ctx.get`'s declaration check.
 *
 * This repository has no lint tooling — no eslint, oxlint, biome or prettier —
 * so nothing else notices the next one. The two lookalikes (`as const`, `as
 * Readonly<…>`) are ordinary narrowing and are not matched.
 *
 * The permission is a file, not a count. A count is a number someone raises in
 * the same commit as the assertion it admits, and nobody reading the diff can
 * tell which of the 42 numbers is new. A file entry carries a sentence saying
 * why *that* module cannot avoid the cast, and the entry is removed when the
 * module is fixed. For the same reason an entry that no longer contains a match
 * is reported: a permission that outlived its reason is the failure this check
 * is meant to make impossible.
 *
 * The watched tree is the protocol surface this check was written for —
 * `packages/protocol` and `packages/remote-agent` — because an allowlist entry
 * can only be retired by whoever owns the file. Widening `WATCHED` to every
 * package without first retiring those entries would turn a teammate's cleanup
 * into a red build in a file outside their write scope. Add a package here when
 * its own allowlist entries are reviewed.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isMain } from '../lib/entry.mjs'
import { repoRoot } from '../lib/paths.mjs'
import { sourceFiles } from '../lib/source-files.mjs'

/** Directories whose files carry the protocol surface, relative to the repository. */
const WATCHED = [
  join('packages', 'protocol', 'src'),
  join('packages', 'remote-agent', 'src'),
]

/**
 * The files allowed to widen a type, and why.
 *
 * Each entry is a sentence a reviewer can check against the file in one read.
 * "Legacy" and "existing code" are not reasons; the point of the entry is to
 * name what the cast crosses and what would have to change to remove it.
 */
const ALLOWED = new Map([
  [
    'packages/protocol/src/client.ts',
    'casts a request interface to the wire record it is already spread from; PROTO-1 removed the '
      + 'three hand-copied bodies, so only the two remaining direct forwards are left',
  ],
  [
    'packages/protocol/src/errors.ts',
    'strips a `Record<string, unknown>` down to the JSON-safe `RemoteFailure` view on the way out; '
      + 'the details are already JSON-safe by construction and the interface cannot say so',
  ],
  [
    'packages/protocol/src/validation.ts',
    'reads a page guard\'s extra fields through a record view after the stat guard proved the base; '
      + 'a guard cannot widen an interface it does not name',
  ],
  [
    'packages/remote-agent/src/catalog.ts',
    'reaches DSH registries (`commands`, `skills`, `agentPresets`, `sessionQuery`, '
      + '`workingDirectory`) that `ctx.get` types as unknown; replacing the service means calling the '
      + 'same methods through a local interface',
  ],
  [
    'packages/remote-agent/src/catalog-events.ts',
    'subscribes to two Host event names through `ctx.on`; the event map is declared by packages this agent does not depend on, so the listener crossing is narrowed here',
  ],
  [
    'packages/remote-agent/src/goal-activation-events.ts',
    'subscribes to the Host goal/activation-changed event through ctx.on; the event map is declared by the optional goal package this agent does not depend on, so the listener crossing is narrowed here the same way catalog-events.ts narrows its two Host events',
  ],
  [
    'packages/remote-agent/src/search.ts',
    'crosses `ctx.get(\'workspaceFiles\')` to call the Host\'s rc5 search service through the same structural interface the other agent bridges use',
  ],
  [
    'packages/remote-agent/src/file-references.ts',
    'same `ctx.get` crossing as catalog.ts, for `fileReferences` and `agents`',
  ],
  [
    'packages/remote-agent/src/projection.ts',
    'narrows a Session event to the fields the projection reads before the event vocabulary '
      + '`types.ts` declares can express them',
  ],
  [
    'packages/remote-agent/src/questions.ts',
    'forwards a question item\'s `intent` tag unchanged; the tag is open by design (a newer DSH may '
      + 'send one this release does not list), so the value is checked by the frame guard, not the type',
  ],
  [
    'packages/remote-agent/src/service.ts',
    'the host adapter: branded ids (`SessionId`, workspace ids) and DSH event names cross the plugin '
      + 'boundary here, and the service is the one place they are re-branded',
  ],
  [
    'packages/remote-agent/src/terminal.ts',
    'reaches DSH\'s optional `connection`, `typertGateway` and `terminalController` services through '
      + '`ctx.get`, which Cordis types as unknown; the local interfaces name only the carrier-independent '
      + 'gateway, peer and controller members this bridge calls',
  ],
  [
    'packages/remote-agent/src/forge.ts',
    'the Forge bridge reads the optional native `typertGateway`, `forgePanel`, `connection` '
      + 'and `pluginManager` services through Cordis `ctx.get`, which returns an untyped value; '
      + 'each cast is confined to looking up the live service, whose methods are then checked before use '
      + 'and invoked without a local reconstruction or compatibility fallback',
  ],
  [
    'packages/remote-agent/src/worktree.ts',
    'the worktree UI bridge reads the optional native `typertGateway`, `worktreeUi` and '
      + '`connection` services through Cordis `ctx.get`, which returns an untyped value; each cast is '
      + 'confined to looking up the live service, whose methods are then checked before use and invoked '
      + 'without a local reconstruction or compatibility fallback',
  ],
  [
    'packages/remote-agent/src/reference-agent.ts',
    'resolves optional native `sessionController` and `agents` services through Cordis `ctx.get`, which returns an untyped value; the casts are confined to looking up those live services before checking the method called',
  ],
  [
    'packages/remote-agent/src/bundles.ts',
    'the managed-bundle ensurer reads the optional native `pluginManager`, `forgePanel`, `connection`, '
      + '`worktrees` and `timeline` services through Cordis `ctx.get` and subscribes to the native '
      + '`plugin-manager/changed` event; the casts are confined to those live lookups and the event name, '
      + 'whose shapes are checked before use',
  ],
  [
    'packages/remote-agent/src/workspace-changes.ts',
    'same `ctx.get` crossing as catalog.ts, for `workspaceChanges` and `sessions`',
  ],
])

/** A widened cast, in the two spellings this repository uses. */
const WIDENING = /\bas never\b|\bas unknown as\b/gu

/** Prefixes that make a line prose rather than code. */
const COMMENT_PREFIXES = ['*', '//', '/*']

/**
 * The lines of one source file that widen a type.
 *
 * Comment-only lines are skipped: several modules explain the cast above them,
 * and a scan that read that prose as a cast would fail on its own documentation.
 *
 * @param {string} source File contents.
 * @returns {number[]} 1-based line numbers.
 */
export function assertionLines(source) {
  /** @type {number[]} */
  const found = []
  const lines = source.split('\n')
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (COMMENT_PREFIXES.some(prefix => trimmed.startsWith(prefix))) continue
    WIDENING.lastIndex = 0
    if (WIDENING.test(line)) found.push(index + 1)
  }
  return found
}

/**
 * The problems this check reports, as sentences.
 *
 * One problem per file, not per occurrence: a file that acquires a second cast
 * is already covered by its first entry, and a per-occurrence report would read
 * as a count to raise.
 *
 * @param {string} [root] Repository root; defaults to this checkout.
 * @param {Map<string, string>} [allowed] Override for the tests.
 * @returns {string[]} One sentence per problem; empty when the tree is clean.
 */
export function assertionProblems(root = repoRoot, allowed = ALLOWED) {
  /** @type {string[]} */
  const problems = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const directory of WATCHED) {
    for (const file of sourceFiles(join(root, directory), root)) {
      seen.add(file)
      const lines = assertionLines(readFileSync(join(root, file), 'utf8'))
      if (lines.length === 0 || allowed.has(file)) continue
      problems.push(
        `${file}:${lines.join(',')}: ${lines.length} widening cast${lines.length === 1 ? '' : 's'} `
          + '(`as never` / `as unknown as`), so the type checker is not checking these calls; '
          + 'add an ALLOWED entry naming what the cast crosses, or narrow the type',
      )
    }
  }
  for (const [file, reason] of allowed) {
    if (!seen.has(file)) {
      problems.push(`${file} is allowlisted (${reason}) but does not sit in the watched tree`)
      continue
    }
    if (assertionLines(readFileSync(join(root, file), 'utf8')).length === 0) {
      problems.push(`${file} is allowlisted (${reason}) but no longer widens a type; remove the entry`)
    }
  }
  return problems
}

if (isMain(import.meta.url)) {
  const problems = assertionProblems()
  if (problems.length > 0) {
    console.error('A widened type assertion is a permission, one file at a time:')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
  }
}
