/**
 * The half of the dot problem that a compiler cannot answer: orphan rules.
 *
 * These classes used to be built by interpolation, and the file that used to
 * live here compared `HOST_PHASES` against `panel.css` in both directions. That
 * was two checks wearing one name:
 *
 * - "every union value has a class" is now `DOT_CLASS`, `FORWARD_DOT_CLASS`,
 *   `WORKSPACE_DOT_CLASS` and `WORKSPACE_STATE_CLASS` in `panel-classes.ts`. A
 *   value with no entry is a type error at the call site, which is earlier and
 *   more precise than a test, and it survives the rename that a test would have
 *   to be hand-edited for.
 * - "no rule styles a class nothing produces" is *not* expressible in the type
 *   system: the stylesheet is text. A phase renamed in `HOST_PHASES` leaves its
 *   old rule behind, styling nothing, and every reference search still finds
 *   both ends. That is what this file still does.
 *
 * The workspace state class is worth a sentence because it looks like the same
 * thing and is not. `dshwp-workspace-state-*` carries no styling at all on
 * purpose — `settings-workspaces.scenario.json` selects it to observe which side
 * of a mirror a row is on. It is an acceptance hook, not dead CSS, so it is
 * listed in `panel-classes.ts` and must never be deleted for looking unused.
 *
 * @module test/panel-class-coverage
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  DOT_CLASS,
  FORWARD_DOT_CLASS,
  WORKSPACE_DOT_CLASS,
  WORKSPACE_ROW_CLASS,
  WORKSPACE_STATE_CLASS,
} from '../../src/client/panel-classes.ts'

const CSS = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'panel.css'), 'utf8')

/**
 * The class names a stylesheet actually *defines*, ignoring prose.
 *
 * A plain `includes('.dshwp-dot-connected')` is the wrong question twice over:
 * the comment above those rules mentions the class names, so a rule that was
 * deleted would still "match" its own obituary; and a class named only in a
 * comment styles nothing. This reads the file the way a browser does — comments
 * removed first, then class names taken from the selectors that precede a
 * declaration block.
 *
 * @param css - the stylesheet source.
 * @returns every `.name` defined by a rule, without the leading dot.
 */
export function definedClasses(css: string): Set<string> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, '')
  const found = new Set<string>()
  // Selector text runs from the previous `}` (or the start) to the `{`.
  for (const block of withoutComments.split('}')) {
    const brace = block.indexOf('{')
    if (brace === -1) continue
    const selector = block.slice(0, brace)
    for (const [, name] of selector.matchAll(/\.([A-Za-z0-9_-]+)/gu)) {
      if (name !== undefined) found.add(name)
    }
  }
  return found
}

/**
 * Every non-null class the panel can build, derived from the tables themselves.
 *
 * Reading `panel-classes.ts` rather than restating the union is what keeps this
 * file from becoming the second place a phase has to be added. `null` is the
 * declared fall-through: that value builds no class, so it can reach no rule.
 *
 * @returns the reachable `.name` values, without the leading dot.
 */
function reachableClasses(): Set<string> {
  const tables: Array<Record<string, string | null>> = [
    DOT_CLASS,
    FORWARD_DOT_CLASS,
    WORKSPACE_DOT_CLASS,
    WORKSPACE_STATE_CLASS,
    WORKSPACE_ROW_CLASS,
  ]
  const names = new Set<string>()
  for (const table of tables) {
    for (const value of Object.values(table)) {
      if (value !== null) names.add(value)
    }
  }
  return names
}

describe('panel.css defines no rule for a class nothing produces', () => {
  it('has no dot rule outside the reachable values', () => {
    const reachable = reachableClasses()
    const orphans = [...definedClasses(CSS)]
      .filter(name => name.startsWith('dshwp-dot-') || name.startsWith('dshwp-workspace-dot-'))
      .filter(name => !reachable.has(name))

    assert.deepEqual(
      orphans,
      [],
      `these rules style a class no code path builds: ${orphans.join(', ')}. `
        + 'A phase rename leaves its old rule behind, and nothing else notices.',
    )
  })

  it('states no class in a comment that a rule would then appear to define', () => {
    // The comment above `.dshwp-dot-connected` names the class it colours, so an
    // extractor that read prose would report a deleted rule as present.
    const css = '/* .dshwp-dot-ghost { background: red } */\n.dshwp-dot-real { background: blue }'
    const defined = definedClasses(css)
    assert.equal(defined.has('dshwp-dot-ghost'), false, 'a commented-out rule defines nothing')
    assert.ok(defined.has('dshwp-dot-real'))
  })

  it('reads every member of a grouped selector', () => {
    // `-connecting`, `-installing` and `-discovering` share one block, so an
    // extractor that took only the first would report two false gaps.
    const css = '.a,\n.b,\n.c { color: red }'
    const defined = definedClasses(css)
    for (const name of ['a', 'b', 'c']) assert.ok(defined.has(name), `${name} is part of the group`)
  })
})

describe('the acceptance hooks are not mistaken for dead classes', () => {
  it('still names a workspace state class for every mirror state', () => {
    // These two are selected by `settings-workspaces.scenario.json`; having no
    // CSS rule is correct and is exactly why a reference search finds nothing.
    for (const state of ['active', 'unmirrored', 'removed'] as const) {
      assert.equal(
        WORKSPACE_STATE_CLASS[state],
        `dshwp-workspace-state-${state}`,
        `${state} must keep the name the acceptance scenario waits on`,
      )
    }
  })
})
