/**
 * Hold the event loop open for the length of a test process.
 *
 * A test process is otherwise idle. Nothing runs in it but the tests, so a timer
 * the product deliberately `unref`s — the deployment bounds on the question and
 * approval bridges, the terminal backstop — has nowhere to fire. In the agent that
 * ships those timers the same code fires, because the HTTP server keeps the process
 * alive; a test that awaits such a timer is therefore measuring the product, not a
 * harness artifact.
 *
 * Without this, that test drains the loop and `node --test` answers "Promise
 * resolution is still pending but the event loop has already resolved", cancelling
 * every case in the file. It cost a release: the same file passed on a machine
 * running Node 24, whose `--import tsx` loader happened to hold a handle open, and
 * failed in CI on the pinned 22.19, which does not.
 *
 * The interval is cleared on exit, and the runner is started with
 * `--test-force-exit`, so holding the loop open here cannot keep the child alive
 * after its tests finish. `--test-timeout` is what still catches the other half: a
 * promise that *never* settles fails by test name instead of being mistaken for one
 * that only needed a live loop.
 *
 * @module scripts/test/keep-alive
 */

const keep = setInterval(() => {}, 60_000)

process.on('exit', () => { clearInterval(keep) })
