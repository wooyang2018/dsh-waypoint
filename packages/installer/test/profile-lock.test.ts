import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { renderBootstrapScript } from '../src/bootstrap.ts'

/**
 * Render the script both start modes produce, since the lock guard sits in the
 * install section both share.
 *
 * @param start - start mode under test.
 * @returns the rendered bootstrap script.
 */
function render(start: 'systemd' | 'nohup'): string {
  return renderBootstrapScript({
    profile: 'web',
    port: 0,
    dshHome: '$HOME/.dsh',
    dshVersion: '0.2.2-rc.5',
    pnpmVersion: '11.21.0',
    start,
    agentTarball: '/tmp/a.tgz',
  })
}

describe('profile lock guard', () => {
  it('asks the profile lock before `dsh plugin add` starts waiting on it', () => {
    for (const start of ['systemd', 'nohup'] as const) {
      const script = render(start)
      const guard = script.indexOf('package.json.lock')
      const add = script.indexOf('"$DSH_BIN" plugin --profile "$PROFILE" add')
      assert.ok(guard >= 0, `${start}: the script never looks at the profile lock`)
      assert.ok(add > guard, `${start}: the lock must be asked before the add that waits on it`)
    }
  })

  it('fails with the holding pid instead of waiting out the bootstrap timeout', () => {
    const script = render('systemd')
    assert.match(script, /lock(ed)? by pid/u)
    assert.match(script, /exit 29/u)
    // The wait is bounded: an unbounded `while` here would reproduce the hang
    // the guard exists to cut short.
    assert.match(script, /LOCK_WAIT" -lt 60/u)
  })

  it('clears a lock whose owner is no longer running', () => {
    const script = render('systemd')
    // A SIGKILL leaves the file behind with a dead pid; nothing protects it.
    assert.match(script, /kill -0 "\$LOCK_PID"/u)
    assert.match(script, /rm -f "\$PROFILE_LOCK"/u)
  })

  it('clears a stale run record before `dsh plugin add` judges it by pid alone', () => {
    for (const start of ['systemd', 'nohup'] as const) {
      const script = render(start)
      const guard = script.indexOf('RUN_RECORD=')
      const add = script.indexOf('"$DSH_BIN" plugin --profile "$PROFILE" add')
      assert.ok(guard >= 0, `${start}: the script never looks at .plugin-manager/run.json`)
      assert.ok(add > guard, `${start}: the stale run record must be cleared before the add that reads it`)
      // `dsh` decides "alive" with `kill -0` alone, which a recycled pid defeats;
      // the guard has to also refuse a pid whose command is not a package run.
      assert.match(script, /ps -p "\$RUN_PID" -o comm=/u)
      assert.match(script, /\*node\*\|,?\*pnpm\*\)/u)
      assert.match(script, /rm -f "\$RUN_RECORD"/u)
    }
  })
})
