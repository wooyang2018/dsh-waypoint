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

import { remoteHealthScript, restartRemoteScript } from './fault-verbs.mjs'

test('the live health probe negotiates the protocol this client and agent speak', () => {
  const script = remoteHealthScript('/tmp/waypoint-health-home')
  assert.match(script, /request\.add_header\("x-dsh-waypoint-protocol", "2"\)/u)
  assert.doesNotMatch(script, /request\.add_header\("x-dsh-waypoint-protocol", "1"\)/u)
  assert.match(script, /body\.get\("ok"\) is True and body\.get\("protocolVersion"\) == 2/u)
  assert.match(script, /AJ="\/tmp\/waypoint-health-home\/waypoint-agent\/agent\.json"/u)
})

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

test('the restart script reads the environment through /proc on Linux and ps eww on Darwin', () => {
  // macOS has no /proc: the old unconditional `/proc/$pid/environ` reads both
  // produced an empty environment for the replacement and made the duplicate scan
  // compare an empty DSH_HOME against every candidate, so `core.exclusive` passed
  // on macOS without ever seeing a second process. Both the replay of the dead
  // process's environment and the duplicate scan now branch on `uname -s`.
  const script = restartRemoteScript(undefined)
  assert.match(script, /tr "\\0" "\\n" < "\/proc\/\$OLDPID\/environ"[^\n]*> "\$ENVF"/u, 'Linux replay still reads /proc')
  assert.match(script, /if \[ "\$\(uname -s\)" = "Darwin" \]; then\n  ps eww -p "\$OLDPID"[^\n]*> "\$ENVF"\nfi/u,
    'Darwin replay reads ps eww into the same ENVF file')
  assert.match(script, /PSENV=\$\(ps eww -p "\$q" 2>\/dev\/null\)/u, 'Darwin scan asks ps eww per candidate pid')
  assert.match(script, /printf '%s\\n' "\$PSENV" \| tr " " "\\n" \| grep "\^DSH_HOME="/u, 'the scan extracts DSH_HOME from that environment')
  assert.match(script, /QH=\$\(tr "\\0" "\\n" < "\/proc\/\$q\/environ"[^\n]*\| grep "\^DSH_HOME="/u, 'the Linux arm keeps the /proc read')
  // The guard that makes the scan meaningful is unchanged on both platforms.
  assert.match(script, /\[ "\$q" = "\$NEWPID" \] && continue/u, 'the replacement itself is never counted')
  assert.match(script, /\[ "\$QH" = "\$WP_HOME" \] && DUP=\$\(\(DUP\+1\)\)/u, 'the comparison is still against the run home')
  assert.match(script, /pgrep -f "dsh web"/u, 'candidate discovery still uses pgrep on both platforms')
})

test('a throwaway home is carried into both the replay and the scan on either platform', () => {
  // Static syntax check only. The Darwin arm cannot be executed on Linux/Windows;
  // a real macOS host must be used to prove the verbs end-to-end.
  const script = restartRemoteScript('/tmp/waypoint-macos-home')
  assert.match(script, /WP_HOME="\/tmp\/waypoint-macos-home"/u, 'declared home survives unchanged')
  assert.match(script, /print\('finalpid=%s'/u, 'state readback is still emitted')
  assert.doesNotMatch(script, /\$\{[^}]*\}/u, 'no template placeholder leaks into the Darwin branch either')
})
