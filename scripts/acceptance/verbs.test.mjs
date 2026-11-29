/**
 * Registry invariants for the step vocabulary.
 *
 * The only way a verb can disappear without any other test noticing is a key
 * claimed by two registries: the later spread wins, and a scenario that names the
 * verb still finds *a* verb under that name.
 *
 * @module scripts/acceptance/verbs.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FAULT_VERBS } from './fault-verbs.mjs'
import { FORWARD_VERBS } from './forward-verbs.mjs'
import { UI_VERBS } from './ui-verbs.mjs'
import { assertNoVerbCollisions, CORE_VERBS, VERB_OWNERSHIP, VERBS } from './verbs.mjs'

test('no two registries claim the same verb', () => {
  const parts = [CORE_VERBS, UI_VERBS, FORWARD_VERBS, FAULT_VERBS]
  const contributed = parts.reduce((total, part) => total + Object.keys(part).length, 0)
  assert.equal(Object.keys(VERBS).length, contributed)
})

test('each registry owns only its own prefixes', () => {
  // The three prefix exceptions (`remote.*` in forward and core, `host.wait-connected`
  // in fault) are declared in `VERB_OWNERSHIP`; anything else is a verb filed by
  // accident, and the next reader would look for it in the file its prefix names.
  const registries = { core: CORE_VERBS, ui: UI_VERBS, forward: FORWARD_VERBS, fault: FAULT_VERBS }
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
