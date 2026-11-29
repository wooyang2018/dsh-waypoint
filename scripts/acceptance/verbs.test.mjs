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
import { assertNoVerbCollisions, CORE_VERBS, VERBS } from './verbs.mjs'

test('no two registries claim the same verb', () => {
  const parts = [CORE_VERBS, UI_VERBS, FORWARD_VERBS, FAULT_VERBS]
  const contributed = parts.reduce((total, part) => total + Object.keys(part).length, 0)
  assert.equal(Object.keys(VERBS).length, contributed)
})

test('the collision check names the key it would lose', () => {
  /** @type {import('./verbs.mjs').Verb} */
  const verb = async () => ({})
  assert.throws(
    () => assertNoVerbCollisions([{ 'x.y': verb }, { 'x.y': verb }], { 'x.y': verb }),
    /x\.y claimed by more than one registry/u,
  )
})
