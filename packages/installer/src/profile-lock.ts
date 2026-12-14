/**
 * The profile lock: bound our own `dsh plugin add`, and reclaim a wedged holder.
 *
 * `dsh plugin add` takes `<profile>/package.json.lock` and waits on it with no
 * bound of its own. Two different faults meet at that file, and they need two
 * different answers.
 *
 * **Ours to prevent.** A run whose pnpm finished but never exited keeps the lock
 * for as long as its process lives. Measured on three real hosts at once: native1
 * 1 h 09 m, devcloud 1 h 16 m, native2 20 h 16 m, all three stuck in
 * `agent/unavailable`. So the add runs under `timeout`, which puts the child in
 * its own process group and signals the whole group — the pnpm goes with the add
 * instead of outliving it. That is the part this repository can fix.
 *
 * **Ours to survive.** A host already wedged by an earlier run cannot be repaired
 * by a bound we only apply to runs we start. So a holder is reclaimed before the
 * wait, but only when it is *provably* dead. Four facts, all of them required:
 *
 * 1. the pid is alive (`kill -0`);
 * 2. its command is a package manager — the same `node`/`pnpm` vocabulary
 *    `RUN_RECORD` below already uses, not a new one invented here;
 * 3. the lock is older than `STALE_LOCK_MINUTES`, which is longer than any add
 *    this script starts can now live (rule above), so no *live* installation of
 *    ours can match;
 * 4. it is not working: its cumulative CPU time does not move across
 *    `STALE_LOCK_CPU_SAMPLE_SECONDS` and it is not runnable.
 *
 * The wedged pnpm measured on those hosts sat in `epoll_wait` with every thread
 * parked and no TCP connection open; a pnpm that is really downloading or linking
 * accumulates visible CPU within seconds. Anything this cannot judge — no `ps`,
 * no `find`, an unreadable sample — reclaims nothing and falls through to the
 * bounded wait, because killing a working install is the one outcome worse than
 * making a person clear the lock once.
 *
 * @module @dsh-waypoint/installer/profile-lock
 */

import { EXIT } from './errors.ts'

/** How long to wait on a live holder before failing, in seconds. */
export const PROFILE_LOCK_WAIT_SECONDS = 60

/**
 * Ceiling on one `dsh plugin add`, in seconds.
 *
 * Deliberately below the bootstrap's own ceiling: `provision.ts` gives the whole
 * script `max(timeoutMs, 600_000)`, and an add that outlived the SSH session
 * would leave exactly the unsupervised pnpm this module exists to prevent — so
 * the add has to give up first and report its own cause.
 */
export const PLUGIN_ADD_TIMEOUT_SECONDS = 300

/**
 * Age after which a lock is older than any add this script starts.
 *
 * `PLUGIN_ADD_TIMEOUT_SECONDS` is the bound; this sits well above it so a clock
 * skew or a slow `find` cannot make a live install look stale.
 */
export const STALE_LOCK_MINUTES = 10

/** Seconds between the two CPU samples that decide whether a holder is working. */
export const STALE_LOCK_CPU_SAMPLE_SECONDS = 5

/** Seconds to wait after `SIGTERM` before escalating to `SIGKILL`. */
export const STALE_LOCK_TERM_GRACE_SECONDS = 10

/** Options for {@link renderProfileLockGuard}; all thresholds are injectable for tests. */
export interface ProfileLockGuardOptions {
  /** Seconds to wait on a live holder. */
  readonly waitSeconds?: number
  /** Minutes of lock age that make a holder a candidate for reclamation. */
  readonly staleMinutes?: number
  /** Seconds between the two CPU samples. */
  readonly sampleSeconds?: number
  /** Seconds between `SIGTERM` and `SIGKILL`. */
  readonly termGraceSeconds?: number
}

/**
 * Render the lock guard: reclaim a provably wedged holder, then wait bounded.
 *
 * Reads `PROFILE_DIR` and `EXIT.profileLocked` from the script that splices it,
 * and assigns `RUN_RECORD` for the add's own stale-record guard.
 *
 * @param options - threshold overrides, for tests that cannot wait ten minutes.
 * @returns the shell fragment.
 */
export function renderProfileLockGuard(options: ProfileLockGuardOptions = {}): string {
  const wait = String(options.waitSeconds ?? PROFILE_LOCK_WAIT_SECONDS)
  const stale = String(options.staleMinutes ?? STALE_LOCK_MINUTES)
  const sample = String(options.sampleSeconds ?? STALE_LOCK_CPU_SAMPLE_SECONDS)
  const grace = String(options.termGraceSeconds ?? STALE_LOCK_TERM_GRACE_SECONDS)
  return `PROFILE_LOCK="$PROFILE_DIR/package.json.lock"
RUN_RECORD="$PROFILE_DIR/.plugin-manager/run.json"

# \`dsh plugin add\` takes a lock beside the profile manifest and waits on it
# without a bound. A previous run whose pnpm finished but never exited keeps
# that lock for as long as its process lives, so the add would sit here until
# this script's own timeout — the card showing "installing" and saying nothing
# else.
#
# Two steps, in this order, because they answer two different faults. The holder
# is reclaimed first, and only when it is provably dead (see the four facts in
# \`profile-lock.ts\`); then a holder that survived that judgement is waited on for
# a bounded time and reported by pid, because no retry can clear a live lock.
#
# Reclaiming means the pid in the lock AND the pid in \`.plugin-manager/run.json\`:
# killing only the lock's holder leaves the pnpm it spawned behind, and that pnpm
# is what keeps the file. Measured on three real hosts, where the lock named the
# \`dsh plugin\` process and the wedged one was its \`pnpm add\` child.
lock_pid() {
  tr -cd '0-9' < "$1" 2>/dev/null | cut -c1-16 || true
}

# Whether a pid names a package manager rather than some unrelated process the
# kernel has since given the same number.
lock_pid_is_package_run() {
  if ! kill -0 "$1" 2>/dev/null; then return 1; fi
  if ! command -v ps >/dev/null 2>&1; then return 1; fi
  LOCAL_COMM="$(ps -p "$1" -o comm= 2>/dev/null || true)"
  case "$LOCAL_COMM" in
    # An empty answer means \`ps\` could not name it, which is not evidence.
    '') return 1 ;;
    *node*|*pnpm*|*dsh*) return 0 ;;
    *) return 1 ;;
  esac
}

# Whether the holder is wedged rather than working: two CPU samples with the same
# accumulated time, and not runnable at either sample.
lock_pid_is_wedged() {
  SAMPLE_ONE="$(ps -p "$1" -o time=,stat= 2>/dev/null || true)"
  case "$SAMPLE_ONE" in '') return 1 ;; esac
  case "$SAMPLE_ONE" in *R*) return 1 ;; esac
  sleep ${sample}
  SAMPLE_TWO="$(ps -p "$1" -o time=,stat= 2>/dev/null || true)"
  case "$SAMPLE_TWO" in '') return 1 ;; esac
  case "$SAMPLE_TWO" in *R*) return 1 ;; esac
  [ "$SAMPLE_ONE" = "$SAMPLE_TWO" ]
}

# Stop one package run, escalating only when it ignores \`SIGTERM\`.
stop_package_run() {
  kill -TERM "$1" 2>/dev/null || return 0
  STOPPED_WAIT=0
  while [ "$STOPPED_WAIT" -lt ${grace} ]; do
    if ! kill -0 "$1" 2>/dev/null; then return 0; fi
    sleep 1
    STOPPED_WAIT=$((STOPPED_WAIT + 1))
  done
  echo "dsh-waypoint: pid $1 ignored SIGTERM; sending SIGKILL" >&2
  kill -KILL "$1" 2>/dev/null || true
}

if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(lock_pid "$PROFILE_LOCK")"
  if [ -n "$LOCK_PID" ] && ! kill -0 "$LOCK_PID" 2>/dev/null; then
    # A lock whose owner is not running protects nothing. A SIGKILL leaves one
    # behind, and the next add would otherwise wait on it forever.
    echo "dsh-waypoint: removing $PROFILE_LOCK, left behind by pid $LOCK_PID which is not running"
    rm -f "$PROFILE_LOCK"
  fi
fi

# The reclaim decision, taken once and reused for the report below.
if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(lock_pid "$PROFILE_LOCK")"
  LOCK_STALE=0
  if command -v find >/dev/null 2>&1; then
    # No pipe into a quiet grep: under pipefail its exit status races with
    # SIGPIPE from find, so a *matching* lock could read as not-stale (SC2337).
    # Reading the output keeps the answer a property of the file, not of timing.
    if [ -n "$(find "$PROFILE_LOCK" -mmin +${stale} 2>/dev/null || true)" ]; then LOCK_STALE=1; fi
  fi
  if [ -n "$LOCK_PID" ] && [ "$LOCK_STALE" -eq 1 ] && lock_pid_is_package_run "$LOCK_PID"; then
    if lock_pid_is_wedged "$LOCK_PID"; then
      # The pnpm to stop is the one named by the run record, not the lock: the
      # lock names the \`dsh plugin\` parent, and the parent waiting on a child that
      # never returns is exactly the shape this recovers from.
      RUN_PID="$( [ -f "$RUN_RECORD" ] && lock_pid "$RUN_RECORD" || true)"
      if [ -n "$RUN_PID" ] && [ "$RUN_PID" != "$LOCK_PID" ] && lock_pid_is_package_run "$RUN_PID"; then
        echo "dsh-waypoint: reclaiming the profile lock from pid $LOCK_PID and its package run $RUN_PID: no CPU progress for ${sample}s and the lock is older than ${stale} minutes"
        stop_package_run "$RUN_PID"
      else
        echo "dsh-waypoint: reclaiming the profile lock from pid $LOCK_PID: no CPU progress for ${sample}s and the lock is older than ${stale} minutes"
      fi
      stop_package_run "$LOCK_PID"
      # Re-read before deleting: another client may have built a new lock while
      # this one was being stopped, and that lock must not be mistaken for ours.
      if [ "$(lock_pid "$PROFILE_LOCK")" = "$LOCK_PID" ]; then
        rm -f "$PROFILE_LOCK"
      fi
    else
      echo "dsh-waypoint: the lock holder $LOCK_PID is working; leaving it alone" >&2
    fi
  fi
fi

if [ -f "$PROFILE_LOCK" ]; then
  LOCK_PID="$(lock_pid "$PROFILE_LOCK")"
  echo "dsh-waypoint: the profile is locked by pid \${LOCK_PID:-unknown}; waiting up to ${wait}s"
  LOCK_WAIT=0
  while [ -f "$PROFILE_LOCK" ] && [ "$LOCK_WAIT" -lt ${wait} ]; do
    sleep 1
    LOCK_WAIT=$((LOCK_WAIT + 1))
  done
  if [ -f "$PROFILE_LOCK" ]; then
    echo "dsh-waypoint: pid \${LOCK_PID:-unknown} has held $PROFILE_LOCK for ${wait}s without progressing" >&2
    echo "dsh-waypoint: dsh plugin add waits on that file forever; end that process, or delete the file once it is gone, then retry" >&2
    exit ${EXIT.profileLocked}
  fi
fi

# \`dsh plugin add\` refuses to start while \`.plugin-manager/run.json\` names a
# package run it believes is alive, and it decides that with \`kill -0 <pid>\`.
# That cannot tell a live pnpm from an unrelated process the kernel has since
# given the same pid, so one killed pnpm poisons every later install for as long
# as something else happens to hold that number: reproduced on a real host,
# where the add answered "process 1528515 ... is still running" and never
# spawned pnpm at all. Judge the record the way this script already judges
# \`web.pid\` — a pid that is gone, or whose command is no longer node/pnpm,
# protects nothing.
if [ -f "$RUN_RECORD" ]; then
  RUN_PID="$(lock_pid "$RUN_RECORD")"
  RUN_STALE=0
  if [ -z "$RUN_PID" ] || ! kill -0 "$RUN_PID" 2>/dev/null; then
    RUN_STALE=1
  elif command -v ps >/dev/null 2>&1; then
    RUN_CMD="$(ps -p "$RUN_PID" -o comm= 2>/dev/null || true)"
    case "$RUN_CMD" in
      # An empty answer means \`ps\` could not name it; keep the record rather
      # than delete the guard of a run that might still be writing.
      '') RUN_STALE=0 ;;
      *node*|*pnpm*|*dsh*) RUN_STALE=0 ;;
      *) RUN_STALE=1 ;;
    esac
  fi
  if [ "$RUN_STALE" -eq 1 ]; then
    echo "dsh-waypoint: removing $RUN_RECORD, left behind by pid \${RUN_PID:-unknown} which is not a package run"
    rm -f "$RUN_RECORD"
  fi
fi`
}
