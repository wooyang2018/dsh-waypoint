/**
 * The systemd user unit the remote agent runs under.
 *
 * Written into `~/.config/systemd/user` by the install path and rewritten whole by
 * the restart path, so it is rendered once here rather than assembled twice.
 *
 * @module @dsh-waypoint/installer/unit
 */

import type { BootstrapOptions } from './bootstrap.ts'

/** Options the start block reads; the install options are a superset. */
export type StartBlockOptions = Pick<BootstrapOptions, 'start' | 'modelBaseUrl' | 'modelApiKey' | 'modelRoutes'>

/** Render the private systemd user unit. */
export function renderSystemdUnit(options: StartBlockOptions): string {
  return [
    '[Unit]',
    'Description=DSH remote agent (DeepSeek Harness Web)',
    'After=network.target',
    // A configuration error must stop the unit, not spin it. `Restart=always`
    // with no ceiling retried a startup that failed on every attempt (a
    // `--patch` file that went missing) once every 3 seconds for the better part
    // of an hour, hiding the one error line in hundreds of restarts. Five tries
    // in a minute is enough to ride out a transient failure and few enough that
    // a real misconfiguration leaves the service failed and readable.
    'StartLimitIntervalSec=60',
    'StartLimitBurst=5',
    '',
    '[Service]',
    'Type=simple',
    'Environment="DSH_HOME=$DSH_HOME"',
    // $PATH is expanded by the bootstrap shell after nodePathPrelude() and
    // globalPrefixPrelude(), so the unit sees the discovered nvm/Volta/fnm Node
    // bin directory and the npm global prefix that owns `dsh`.
    'Environment="PATH=$DSH_PREFIX/bin:$DSH_NODE_BIN_DIR:/usr/local/bin:/usr/bin:/bin:$PATH"',
    '${PROXY_ENV_LINES}',
    'Environment="DSH_WAYPOINT_DSH_VERSION=$DSH_VERSION"',
    ...options.modelBaseUrl === undefined ? [] : ['Environment="DEEPSEEK_BASE_URL=$MODEL_BASE_URL"'],
    ...options.modelApiKey === undefined ? [] : ['Environment="DEEPSEEK_API_KEY=$MODEL_API_KEY"'],
    // `--patch` must follow the `web` subcommand directly, before the app's own
    // flags. It is a launcher option parsed by the `web` command, so placing it
    // after `--host`/`--port` fails with "unknown option '--patch'" — the app
    // never starts. Verified against a real host, not inferred from help text.
    `ExecStart="$DSH_BIN" web${options.modelRoutes === undefined ? '' : ' --patch "$DSH_HOME/waypoint-agent/model-routes.json"'} --host 127.0.0.1 --port $PORT --no-open`,
    'Restart=always',
    'RestartSec=3',
    'WorkingDirectory=$DSH_HOME',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}