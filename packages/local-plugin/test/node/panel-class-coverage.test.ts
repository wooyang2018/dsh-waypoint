/**
 * The status dots are coloured by a class name built at run time.
 *
 * `panel-host-card.tsx` composes `` `dshwp-dot-${host.phase}` `` and
 * `` `dshwp-dot-${forward.phase === 'listening' ? 'connected' : forward.phase}` ``,
 * so a stylesheet text search for `.dshwp-dot-connected` finds the *rule* and
 * nothing that uses it, and nothing anywhere connects the rule to the union it
 * is meant to cover. Before this file existed the two could drift silently: a
 * phase renamed in `HOST_PHASES` kept its old rule, which then styled nothing,
 * and a new phase simply had no colour at all — both render as a page that looks
 * plausible and one dot that is the wrong shade.
 *
 * So the two directions are compared mechanically:
 *
 * - every value of `HOST_PHASES` has a rule, or appears in an explicit
 *   allow-list with the reason it falls through to the base colour;
 * - every `.dshwp-dot-*` rule in `panel.css` names a value some union can
 *   actually produce — a rule nobody can reach is dead CSS that no reference
 *   search can find.
 *
 * The allow-list is the part that keeps this honest rather than brittle. Today
 * `disconnected` has no rule on purpose: the base `.dshwp-dot` colour is already
 * the neutral one, and `panel.css` says so in a comment. Listing it here turns an
 * unstated accident into a decision, and a phase added tomorrow without either a
 * rule or an entry fails this test instead of quietly rendering the base colour.
 *
 * The workspace rows use the same pattern (`` `dshwp-workspace-dot-${mirror}` ``,
 * where `mirror` is `MirrorWorkspaceState`), so they are held to it too.
 *
 * @module test/panel-class-coverage
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { MirrorWorkspaceState } from '../../src/host-api/contract.ts'
import { HOST_PHASES, type PortForwardRuntime } from '../../src/hosts/types.ts'

const CSS = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'client', 'panel.css'), 'utf8')

/**
 * The class names a stylesheet actually *defines*, ignoring prose.
 *
 * A plain `includes('.dshwp-dot-connected')` is the wrong question twice over:
 * the comment above those rules spells out the composed template and mentions
 * the class names, so a rule that was deleted would still "match" its own
 * obituary; and a class named only in a comment styles nothing. This reads the
 * file the way a browser does — comments removed first, then class names taken
 * from the selectors that precede a declaration block.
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

/** A phase that deliberately has no rule of its own, and why. */
interface Fallback {
  readonly phase: string
  readonly why: string
}

/**
 * Phases and forward phases that intentionally fall through to the base colour.
 *
 * Each entry is a claim about the stylesheet, so it is asserted rather than
 * assumed: `disconnected` must have no rule (otherwise the entry is stale and the
 * comment in `panel.css` is lying), and the rest exist to document the fall-through.
 */
const HOST_FALLBACKS: readonly Fallback[] = [
  {
    phase: 'disconnected',
    why: 'the base `.dshwp-dot` colour is already the neutral one, so it needs no rule',
  },
]

/** The forward phases, which are rewritten before the class name is built. */
const FORWARD_PHASES: readonly PortForwardRuntime['phase'][] = ['idle', 'listening', 'error']

/**
 * The class a forward phase produces.
 *
 * `listening` borrows the connected colour rather than owning a rule, which is
 * why the mapping lives here instead of being implied by the union.
 */
function forwardClass(phase: PortForwardRuntime['phase']): string {
  return `dshwp-dot-${phase === 'listening' ? 'connected' : phase}`
}

describe('panel status classes cover the unions that build them', () => {
  it('colours every host phase, or records why it falls through', () => {
    const defined = definedClasses(CSS)
    const missing = HOST_PHASES.filter(phase => !defined.has(`dshwp-dot-${phase}`))
    const allowed = new Set(HOST_FALLBACKS.map(fallback => fallback.phase))
    const unexplained = missing.filter(phase => !allowed.has(phase))

    assert.deepEqual(
      unexplained,
      [],
      `these phases build a class nothing defines: ${unexplained.join(', ')}. `
        + 'Give each a rule in panel.css, or add it to HOST_FALLBACKS with the reason it '
        + 'keeps the base colour.',
    )
  })

  it('keeps the fall-through list true, so it documents rather than hides', () => {
    const defined = definedClasses(CSS)
    for (const { phase, why } of HOST_FALLBACKS) {
      assert.equal(
        defined.has(`dshwp-dot-${phase}`),
        false,
        `HOST_FALLBACKS says ${phase} has no rule (${why}), but panel.css defines one. `
          + 'Either delete the rule or drop the entry — a stale entry silently allows the gap '
          + 'this test exists to catch.',
      )
    }
  })

  it('colours every forward phase, including the one that borrows a name', () => {
    const defined = definedClasses(CSS)
    for (const phase of FORWARD_PHASES) {
      const name = forwardClass(phase)
      assert.ok(
        defined.has(name),
        `a forward in phase ${phase} renders .${name}, which panel.css does not define`,
      )
    }
  })

  it('defines no dot rule that no union can produce', () => {
    const reachable = new Set<string>([
      ...HOST_PHASES.map(phase => `dshwp-dot-${phase}`),
      ...FORWARD_PHASES.map(forwardClass),
    ])
    const orphans = [...definedClasses(CSS)]
      .filter(name => name.startsWith('dshwp-dot-'))
      .filter(name => !reachable.has(name))

    assert.deepEqual(
      orphans,
      [],
      `these rules style a class no code path builds: ${orphans.join(', ')}. `
        + 'A phase rename leaves its old rule behind, and nothing else notices.',
    )
  })

  it('colours every workspace mirror state', () => {
    // The union lives on the wire contract, which is the side that decides the
    // value; the row composes `dshwp-workspace-dot-${mirror}` from it.
    const states: readonly MirrorWorkspaceState[] = ['active', 'removed', 'unmirrored']
    const defined = definedClasses(CSS)
    for (const state of states) {
      assert.ok(
        defined.has(`dshwp-workspace-dot-${state}`),
        `a ${state} workspace renders .dshwp-workspace-dot-${state}, which panel.css does not define`,
      )
    }
  })

  it('defines no workspace dot rule outside the mirror states', () => {
    const defined = definedClasses(CSS)
    const reachable = new Set(['active', 'removed', 'unmirrored'].map(state => `dshwp-workspace-dot-${state}`))
    const orphans = [...defined]
      .filter(name => name.startsWith('dshwp-workspace-dot-'))
      .filter(name => !reachable.has(name))

    assert.deepEqual(orphans, [], `these rules style no reachable mirror state: ${orphans.join(', ')}`)
  })
})

describe('the class extractor reads selectors, not prose', () => {
  it('ignores a class named only in a comment', () => {
    // The stylesheet's own comment names `dshwp-dot-${phase}` and several class
    // names; counting those would make a deleted rule look present.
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
