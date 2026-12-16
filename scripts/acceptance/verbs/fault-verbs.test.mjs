/**
 * The alarm for the restart script's duplicate-process scan.
 *
 * `core.exclusive` is the assertion that no *other* DSH client started a second
 * `dsh web` on the same `DSH_HOME` while this run was restarting the host. It is
 * the check the acceptance page spends a whole paragraph on — "another client
 * fights this fault" — and it could never fail: the scan compared each process's
 * `DSH_HOME` against `$DSH_HOME`, a name the plugin uses and this `bash -s` never
 * sets, so every process was compared against the empty string.
 *
 * That is not reproducible without a host in the honest sense — it *is* a host
 * fact — but the defect was a name, and a name can be read back from the script
 * this module generates. These cases cost nothing and cannot flake, which is why
 * they exist instead of a scenario that needs two cooperating clients.
 *
 * @module scripts/acceptance/verbs/fault-verbs.test
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { restartRemoteScript } from './fault-verbs.mjs'
import { wedgePluginLockScript } from './fault-verbs.mjs'

test('the duplicate scan compares against the home this script actually sets', () => {
  const script = restartRemoteScript(undefined)
  assert.match(script, /WP_HOME="\$HOME\/\.dsh"/u, 'the default home is exported as WP_HOME')
  // The comparison must name WP_HOME. A `$DSH_HOME` here is the empty string at
  // run time, and the check silently reports "exclusive" for a shared home.
  assert.match(script, /\[ "\$QH" = "\$WP_HOME" \]/u, 'the scan compares against WP_HOME')
  assert.doesNotMatch(script, /\[ "\$QH" = "\$DSH_HOME" \]/u, 'DSH_HOME is not a variable this script defines')
})

test('the scan reads the same home for a run that declared a throwaway one', () => {
  // A scenario with `remoteDshHome` restarts a process under `/tmp`, so a scan
  // pinned to `$HOME/.dsh` would report an exclusive host while a second process
  // shared the throwaway home.
  const script = restartRemoteScript('/tmp/waypoint-acceptance/dsh-home')
  assert.match(script, /WP_HOME="\/tmp\/waypoint-acceptance\/dsh-home"/u)
  assert.match(script, /\[ "\$QH" = "\$WP_HOME" \]/u)
})

test('the scan reports a count rather than a boolean, so the detail can name it', () => {
  // `core.exclusive` puts the number in its `detail`, and "2 extra process(es):
  // another client is managing this host" is the sentence that turns a red run
  // into an instruction. A boolean would have lost it.
  const script = restartRemoteScript(undefined)
  assert.match(script, /DUP=0/u)
  assert.match(script, /DUP=\$\(\(DUP\+1\)\)/u)
  assert.match(script, /echo "duplicates=\$DUP"/u)
})

test('the script it generates is a single shell body with no unresolved template', () => {
  // The script is built by string concatenation and reaches a remote `bash -s`
  // verbatim. A leftover `${...}` from a template literal would be a silent
  // syntax error there, reported as "the restart threw".
  const script = restartRemoteScript(undefined)
  assert.match(script, /^set \+e$/mu)
  assert.doesNotMatch(script, /\$\{[^}]*\}/u, 'no unexpanded template placeholder survives')
})

test('the wedged lock names a package run, because that is what the guard reads', () => {
  // The reclaim decision is made on `comm`. A stand-in named `sh` would be
  // refused by the guard's own vocabulary, and the scenario would go green while
  // never producing the fault it exists to produce.
  const script = wedgePluginLockScript(undefined)
  assert.match(script, /cp "\$HOLDER_BIN" "\$HOLDER_DIR\/pnpm"/u, 'the holder binary is named pnpm')
  assert.doesNotMatch(script, /HOLDER_DIR\/sh/u, 'a stand-in called sh would prove nothing')
  // `comm` is read from the running process, so the name is the whole point.
  assert.match(script, /"\$HOLDER_DIR\/pnpm" 3600/u, 'the holder is started from that name')
})

test('the wedged lock is written to both records, and aged past the threshold', () => {
  // Two records, because they name different processes in the real fault and the
  // guard has to clear both: the lock named `dsh plugin`, the run record named its
  // `pnpm add`. Ageing is the half that keeps a *fresh* lock from being reclaimed.
  const script = wedgePluginLockScript(undefined)
  assert.match(script, /> "\$LOCK"/u)
  assert.match(script, /> "\$RUN"/u)
  assert.match(script, /touch -d "-30 minutes"/u, 'both records are aged, not just the lock')
  assert.match(script, /-mmin \+10/u, 'the script reports the same staleness the guard tests')
})

test('a scenario can ask for a younger lock, so the "leave it alone" side is testable', () => {
  const old = wedgePluginLockScript(undefined, { ageMinutes: 30 })
  const fresh = wedgePluginLockScript(undefined, { ageMinutes: 1 })
  assert.match(old, /-30 minutes/u)
  assert.match(fresh, /-1 minutes/u)
})
