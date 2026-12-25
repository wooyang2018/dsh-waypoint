/**
 * The profile lock: bound our own `dsh plugin add`, report a live holder, clear a dead one.
 *
 * `dsh plugin add` takes `<profile>/package.json.lock` and waits on a holder
 * with no bound of its own. The installer bounds its own add through `timeout`
 * (so a pnpm that outlives the add is stopped with it), clears a lock whose pid
 * is gone, and otherwise fails immediately naming the pid: reclaiming a live
 * holder is the operator's decision. `.plugin-manager/run.json` is dropped only
 * when its pid is gone or clearly names another program, because `dsh` checks
 * it with `kill -0` alone and a recycled pid would block every later add.
 *
 * @module @dsh-waypoint/installer/profile-lock
 */

import { EXIT } from './errors.ts'

/**
 * Ceiling on one `dsh plugin add`, in seconds.
 *
 * Below the bootstrap's own SSH timeout, so the add gives up first and reports
 * why rather than letting the session expire with pnpm still running.
 */
export const PLUGIN_ADD_TIMEOUT_SECONDS = 300

/**
 * Render the lock guard and the `run.json` stale-record cleanup.
 *
 * Reads `PROFILE_DIR` from the script that splices it and assigns
 * `PROFILE_LOCK`/`RUN_RECORD` for the add that follows.
 *
 * @returns the shell fragment.
 */
export function renderProfileLockGuard(): string {
  return `PROFILE_LOCK="$PROFILE_DIR/package.json.lock"
RUN_RECORD="$PROFILE_DIR/.plugin-manager/run.json"

# A pid is the digits a lock or run record names; anything else is unknown.
lock_pid() {
  tr -cd '0-9' < "$1" 2>/dev/null | cut -c1-16 || true
}

# Whether a pid names a package run rather than a recycled number.
pid_is_package_run() {
  if [ -z "$1" ] || ! kill -0 "$1" 2>/dev/null; then return 1; fi
  if ! command -v ps >/dev/null 2>&1; then return 1; fi
  LOCAL_COMM="$(ps -p "$1" -o comm= 2>/dev/null || true)"
  case "$LOCAL_COMM" in
    *node*|*pnpm*|*dsh*) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(lock_pid "$PROFILE_LOCK")"
  if [ -z "$LOCK_PID" ] || ! kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "dsh-waypoint: removing $PROFILE_LOCK, left behind by pid \${LOCK_PID:-unknown} which is not running"
    rm -f "$PROFILE_LOCK"
  else
    echo "dsh-waypoint: the profile is locked by pid $LOCK_PID ($PROFILE_LOCK)" >&2
    if command -v ps >/dev/null 2>&1; then
      echo "dsh-waypoint: debug: $(ps -p "$LOCK_PID" -o comm= 2>/dev/null || echo unknown)" >&2
    fi
    echo "dsh-waypoint: stop that process and any pnpm it started, or delete the lock once they are gone, then retry" >&2
    exit ${EXIT.profileLocked}
  fi
fi

# Drop a run record whose process is gone or is clearly not a package run. An
# unreadable ps answer keeps the record: only positive evidence of another
# program removes a guard a live run might still be writing.
if [ -f "$RUN_RECORD" ]; then
  RUN_PID="$(lock_pid "$RUN_RECORD")"
  RUN_STALE=0
  if [ -z "$RUN_PID" ] || ! kill -0 "$RUN_PID" 2>/dev/null; then
    RUN_STALE=1
  elif command -v ps >/dev/null 2>&1; then
    RUN_CMD="$(ps -p "$RUN_PID" -o comm= 2>/dev/null || true)"
    case "$RUN_CMD" in
      *node*|*pnpm*|*dsh*) RUN_STALE=0 ;;
      '') RUN_STALE=0 ;;
      *) RUN_STALE=1 ;;
    esac
  fi
  if [ "$RUN_STALE" -eq 1 ]; then
    echo "dsh-waypoint: removing $RUN_RECORD, left behind by pid \${RUN_PID:-unknown} which is not a package run"
    rm -f "$RUN_RECORD"
  fi
fi`
}
