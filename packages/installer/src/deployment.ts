/**
 * Decide how this host supervises `dsh web`, once, and remember it.
 *
 * Both scripts resolve the deployment before they start anything and record the
 * requested and actual modes in `$DSH_HOME/waypoint-agent/deployment`. A failed
 * systemd start fails the run; it never falls through to nohup and creates a
 * second host. A restart keeps the recorded deployment unless the operator's
 * requested mode changed; switching modes first stops the previously supervised
 * path and refuses to continue when it does not stop.
 *
 * @module @dsh-waypoint/installer/deployment
 */

import type { StartMode } from './environment.ts'
import { EXIT } from './errors.ts'
import { shellLiteral } from './shell.ts'

/** Which script is asking: a fresh install resolves the requested mode; a restart follows the record. */
export type DeploymentPhase = 'install' | 'restart'

/** Shared record reader and stopper helpers. */
function stopHelpers(): string {
  return `DEPLOY_FILE="$DSH_HOME/waypoint-agent/deployment"
read_deployment_record() {
  DEPLOY_RECORD=""
  if [ -f "$DEPLOY_FILE" ]; then
    DEPLOY_RECORD="$(sed -n 's/^actual=//p' "$DEPLOY_FILE" 2>/dev/null | head -n 1 || true)"
  fi
}

write_deployment_record() {
  DEPLOY_TMP="$DEPLOY_FILE.tmp.$$"
  printf 'requested=%s\\nactual=%s\\n' "$DEPLOY_REQUESTED" "$DEPLOY" > "$DEPLOY_TMP"
  chmod 600 "$DEPLOY_TMP"
  mv -f "$DEPLOY_TMP" "$DEPLOY_FILE"
}

stop_owned_pid() {
  OWNED_PID="$(cat "$1" 2>/dev/null || true)"
  if [ -z "$OWNED_PID" ] || ! kill -0 "$OWNED_PID" 2>/dev/null; then return 0; fi
  if command -v ps >/dev/null 2>&1; then
    OWNED_CMD="$(ps -p "$OWNED_PID" -o comm= 2>/dev/null || true)"
    case "$OWNED_CMD" in
      *node*|*dsh*|'') : ;;
      *)
        echo "dsh-waypoint: pid $OWNED_PID in $1 is now $OWNED_CMD, not dsh; leaving it alone" >&2
        return 0
        ;;
    esac
  fi
  echo "dsh-waypoint: stopping the previous dsh web (pid $OWNED_PID)"
  kill "$OWNED_PID" 2>/dev/null || true
  OWNED_WAIT=0
  while [ "$OWNED_WAIT" -lt 10 ]; do
    if ! kill -0 "$OWNED_PID" 2>/dev/null; then return 0; fi
    sleep 1
    OWNED_WAIT=$((OWNED_WAIT + 1))
  done
  echo "dsh-waypoint: pid $OWNED_PID in $1 did not stop; refusing to start another dsh web" >&2
  return 1
}

stop_systemd_unit() {
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "dsh-waypoint: the recorded systemd deployment cannot be stopped without systemctl" >&2
    return 1
  fi
  systemctl --user disable --now dsh-waypoint-agent.service >/dev/null 2>&1 || true
  STOP_WAIT=0
  while [ "$STOP_WAIT" -lt 10 ]; do
    if ! systemctl --user is-active --quiet dsh-waypoint-agent.service >/dev/null 2>&1; then return 0; fi
    sleep 1
    STOP_WAIT=$((STOP_WAIT + 1))
  done
  echo "dsh-waypoint: dsh-waypoint-agent.service is still running; refusing to start another dsh web" >&2
  return 1
}

stop_deployment() {
  case "$1" in
    systemd) stop_systemd_unit || return 1 ;;
    nohup) stop_owned_pid "$DSH_HOME/waypoint-agent/web.pid" || return 1 ;;
    none|'') : ;;
    *)
      echo "dsh-waypoint: unknown recorded deployment '$1'; refusing to guess how to stop it" >&2
      return 1
      ;;
  esac
  return 0
}

resolve_systemd_or_nohup() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1; then
    DEPLOY="systemd"
  else
    echo "dsh-waypoint: systemd user manager unavailable; using nohup for this host" >&2
    DEPLOY="nohup"
  fi
}`
}

/** Render the deployment selection and record for one script phase. */
export function renderDeploymentSelect(options: { readonly start: StartMode; readonly phase: DeploymentPhase }): string {
  const requested = shellLiteral(options.start)
  if (options.phase === 'install') {
    return `${stopHelpers()}
read_deployment_record
DEPLOY_PREVIOUS="$DEPLOY_RECORD"
DEPLOY_REQUESTED=${requested}
DEPLOY=""
case "$DEPLOY_REQUESTED" in
  none) DEPLOY="none" ;;
  nohup) DEPLOY="nohup" ;;
  systemd) resolve_systemd_or_nohup ;;
  *)
    echo "dsh-waypoint: unknown start mode $DEPLOY_REQUESTED" >&2
    exit ${EXIT.installFailed}
    ;;
esac
if [ -n "$DEPLOY_PREVIOUS" ] && [ "$DEPLOY_PREVIOUS" != "$DEPLOY" ]; then
  echo "dsh-waypoint: switching deployment from $DEPLOY_PREVIOUS to $DEPLOY"
  if ! stop_deployment "$DEPLOY_PREVIOUS"; then
    echo "dsh-waypoint: the previous deployment did not stop; refusing to start $DEPLOY" >&2
    exit ${EXIT.installFailed}
  fi
fi
write_deployment_record`
  }

  return `${stopHelpers()}
read_deployment_record
DEPLOY_REQUESTED_RECORD=""
if [ -f "$DEPLOY_FILE" ]; then
  DEPLOY_REQUESTED_RECORD="$(sed -n 's/^requested=//p' "$DEPLOY_FILE" 2>/dev/null | head -n 1 || true)"
fi
DEPLOY_PREVIOUS="$DEPLOY_RECORD"
DEPLOY_REQUESTED=${requested}
DEPLOY=""
if [ -n "$DEPLOY_RECORD" ]; then
  DEPLOY="$DEPLOY_RECORD"
  if [ -n "$DEPLOY_REQUESTED_RECORD" ] && [ "$DEPLOY_REQUESTED_RECORD" != "$DEPLOY_REQUESTED" ]; then
    echo "dsh-waypoint: deployment request changed from $DEPLOY_REQUESTED_RECORD to $DEPLOY_REQUESTED"
    case "$DEPLOY_REQUESTED" in
      none) DEPLOY="none" ;;
      nohup) DEPLOY="nohup" ;;
      systemd)
        if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user daemon-reload >/dev/null 2>&1; then
          echo "dsh-waypoint: systemd user manager unavailable; cannot switch this host to systemd" >&2
          exit ${EXIT.installFailed}
        fi
        DEPLOY="systemd"
        ;;
      *)
        echo "dsh-waypoint: unknown start mode $DEPLOY_REQUESTED" >&2
        exit ${EXIT.installFailed}
        ;;
    esac
  fi
else
  # Older installs have no record: recognise the active unit or the nohup pid
  # file, and only when neither exists apply the same selection an install makes.
  if [ -f "$HOME/.config/systemd/user/dsh-waypoint-agent.service" ] \\
    && command -v systemctl >/dev/null 2>&1 \\
    && systemctl --user is-active --quiet dsh-waypoint-agent.service 2>/dev/null; then
    DEPLOY="systemd"
  elif [ -f "$DSH_HOME/waypoint-agent/web.pid" ]; then
    DEPLOY="nohup"
  else
    case "$DEPLOY_REQUESTED" in
      none) DEPLOY="none" ;;
      nohup) DEPLOY="nohup" ;;
      systemd) resolve_systemd_or_nohup ;;
      *)
        echo "dsh-waypoint: unknown start mode $DEPLOY_REQUESTED" >&2
        exit ${EXIT.installFailed}
        ;;
    esac
  fi
fi
if [ "$DEPLOY_REQUESTED" = "none" ] && [ "$DEPLOY" != "none" ]; then
  echo "dsh-waypoint: start mode none; stopping the recorded $DEPLOY deployment"
  DEPLOY="none"
fi
if [ -n "$DEPLOY_PREVIOUS" ] && [ "$DEPLOY_PREVIOUS" != "$DEPLOY" ]; then
  echo "dsh-waypoint: switching deployment from $DEPLOY_PREVIOUS to $DEPLOY"
  if ! stop_deployment "$DEPLOY_PREVIOUS"; then
    echo "dsh-waypoint: the previous deployment did not stop; refusing to start $DEPLOY" >&2
    exit ${EXIT.installFailed}
  fi
fi
write_deployment_record`
}
