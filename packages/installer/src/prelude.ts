/**
 * The shell preludes spliced into the front of every rendered script.
 *
 * Each one answers a question the rest of the script depends on — which `node`
 * this account's shell resolves, which npm global prefix owns `dsh`, how this
 * host will reach pnpm, whether an install proxy is configured, and what provider
 * overlay to publish. They are separate functions because they are separately
 * interesting: a host can get all five wrong in five different ways, and each
 * one is worth reading on its own.
 *
 * @module @dsh-waypoint/installer/prelude
 */

import { base64FlagSnippet, nvmBinsSnippet, realPathSnippet, versionSortSnippet } from './portable.ts'
import { nvmDirSnippet } from './node-runtime.ts'
import { EXIT } from './errors.ts'
import { shellLiteral, shellPath } from './shell.ts'

/**
 * Shell prelude that adopts the Node.js the account's own shell resolves.
 *
 * A non-interactive SSH command sees a different `node` than the operator does
 * whenever a version manager is involved: nvm, fnm and Volta all prepend their
 * bin directory from a startup file that only interactive/logged-in shells
 * read. A bare `/usr/bin/node` may exist and still be the wrong one — on such a
 * host the installer would pick the system Node, compute a system-wide npm
 * prefix, and install `dsh` somewhere the operator's shell never looks.
 *
 * So the account's real shell is asked first, interactively, and its answer
 * wins. The candidate walk below is only a fallback for hosts where no shell
 * profile defines a Node.js at all.
 *
 * Not `export PATH` unconditionally: a shell that answers nothing must not
 * leave a half-built PATH behind.
 *
 * @param options.timeoutShim - emit whether `timeout` is real or the fallback
 *   shim. Only the bootstrap reads it: it is the one script that bounds
 *   `dsh plugin add`, and the shim cannot signal a process group, so a script
 *   that does not bound anything has no use for the answer — and a variable
 *   assigned and never read is exactly what shellcheck reports (SC2034).
 */
export function nodePathPrelude(options: { readonly timeoutShim?: boolean } = {}): string {
  return `# The one definition of "which shell does this account actually use".
#
# Three call sites need it: the Node.js probe below, the proxy-environment probe
# further down, and \`doctor\`'s "can the operator type dsh" line. It used to be
# written three times with three different fallback chains, so the same host
# could be judged by three different shells. \`$SHELL\` first (that is what the
# operator types), then the passwd entry when \`$SHELL\` is unset or unusable,
# then \`/bin/sh\`.
#
# The whitelist matters: \`$SHELL\` can name fish or something else that does not
# accept \`-lic 'command -v node'\`, and the probe would then report "no Node"
# for a host that has one.
find_login_shell() {
  LOGIN_SHELL="\${SHELL:-}"
  if [ -z "$LOGIN_SHELL" ] || [ ! -x "$LOGIN_SHELL" ]; then
    if command -v getent >/dev/null 2>&1; then
      LOGIN_SHELL="$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)"
    elif [ -r /etc/passwd ] && command -v awk >/dev/null 2>&1; then
      # BusyBox and minimal containers often have neither getent nor a passwd
      # database helper; awk over /etc/passwd is the only remaining answer.
      LOGIN_SHELL="$(awk -F: -v u="$(id -un 2>/dev/null || true)" '$1 == u { print $7; exit }' /etc/passwd 2>/dev/null || true)"
    fi
  fi
  case "$LOGIN_SHELL" in
    */bash|*/zsh|*/sh|*/dash|*/ksh) : ;;
    *) LOGIN_SHELL=/bin/sh ;;
  esac
}

# Ask the operator's shell what it would run. \`-lic\` (login + interactive) is
# what actually reads nvm/fnm/Volta blocks; \`-lc\` alone misses zsh setups.
login_shell_node() {
  LOGIN_NODE=""
  if [ -x "$LOGIN_SHELL" ]; then
    LOGIN_NODE="$(timeout 10 env -i HOME="$HOME" PATH="$PATH" TERM=dumb \\
      "$LOGIN_SHELL" -lic 'command -v node' 2>/dev/null | tail -n 1 || true)"
    if [ -z "$LOGIN_NODE" ]; then
      LOGIN_NODE="$(timeout 10 env -i HOME="$HOME" PATH="$PATH" TERM=dumb \\
        "$LOGIN_SHELL" -lc 'command -v node' 2>/dev/null | tail -n 1 || true)"
    fi
  fi
  case "$LOGIN_NODE" in
    # An \`if\`, not a bare \`&&\` list: with errexit on, the failing test of a
    # trailing \`&&\` list aborts the whole script with no output at all. A login
    # shell answering a stale \`/…/node\` path is exactly that case, and it used to
    # skip every diagnostic below — the operator saw only a bare non-zero status.
    /*/node) if [ -x "$LOGIN_NODE" ]; then PATH="\$(dirname "$LOGIN_NODE"):$PATH"; fi ;;
  esac
}

if command -v timeout >/dev/null 2>&1; then
  # A real \`timeout\` runs its child in its own process group and signals the
  # whole group, which is what makes the plugin-add bound also reach the pnpm it
  # started. The shim below cannot do that, so the caller that depends on it has
  # to know which one it got.
  ${options.timeoutShim === true ? 'DSH_TIMEOUT_SHIM=0' : ':'}
else
  # BusyBox-less hosts may lack timeout; run without the guard rather than fail.
  timeout() { shift; "$@"; }
  ${options.timeoutShim === true ? 'DSH_TIMEOUT_SHIM=1' : ':'}
fi
find_login_shell
login_shell_node

# Best-effort nvm probe, defined before the branch below so the version-aware
# selection after it can reuse it. Without a match \`ls\` exits non-zero, and
# pipefail would abort this script before the Node check runs.
${versionSortSnippet('')}

${realPathSnippet('')}

${nvmBinsSnippet('')}

nvm_node_bin() {
  # nvm's own directory rule, not a guess: the prelude's fallback used to look only
  # in $HOME/.nvm, so a host whose nvm lives under XDG_CONFIG_HOME was found by the
  # installer and missed by this probe.
${nvmDirSnippet('  ')}
  dsh_nvm_bins | dsh_version_sort | tail -1 || true
}

if ! command -v node >/dev/null 2>&1; then
  for candidate in \\
    "$HOME/.volta/bin" \\
    "$HOME/.local/share/fnm" \\
    "$HOME/.bun/bin" \\
    "$HOME/.asdf/shims" \\
    "$HOME/.local/share/mise/shims" \\
    "$HOME/.nix-profile/bin" \\
    "$HOME/.n/bin" \\
    "$HOME/.local/bin" \\
    "/opt/homebrew/bin" \\
    "/usr/local/bin"; do
    if [ -d "$candidate" ]; then PATH="$candidate:$PATH"; fi
  done
  NODE_BIN_DIR="$(nvm_node_bin)"
  if [ -n "$NODE_BIN_DIR" ]; then PATH="$NODE_BIN_DIR:$PATH"; fi
  if ! command -v node >/dev/null 2>&1 && [ -x "$LOGIN_SHELL" ]; then
    login_shell_node
  fi
fi
# A version manager can hold a usable Node.js while an older system one answers
# first. That is exactly the state "install the latest LTS" leaves a host in, so
# prefer the newest nvm Node.js when it is the newer of the two — otherwise a
# reinstall would keep running the runtime the operator just replaced.
NVM_NODE_BIN="$(nvm_node_bin)"
if [ -n "$NVM_NODE_BIN" ] && [ -x "$NVM_NODE_BIN/node" ]; then
  CURRENT_NODE="$(command -v node 2>/dev/null || true)"
  CURRENT_MAJOR_MINOR=""
  if [ -n "$CURRENT_NODE" ]; then
    CURRENT_MAJOR_MINOR="$(node -p 'process.versions.node.split(".").slice(0,2).join(".")' 2>/dev/null || true)"
  fi
  NVM_MAJOR_MINOR="$(PATH="$NVM_NODE_BIN:$PATH" node -p 'process.versions.node.split(".").slice(0,2).join(".")' 2>/dev/null || true)"
  if [ -n "$NVM_MAJOR_MINOR" ] && [ "$NVM_MAJOR_MINOR" != "$CURRENT_MAJOR_MINOR" ]; then
    # String comparison of "22.9" vs "22.19" is wrong, so compare numerically.
    if [ -z "$CURRENT_MAJOR_MINOR" ] || [ "$(printf '%s\\n%s\\n' "$CURRENT_MAJOR_MINOR" "$NVM_MAJOR_MINOR" | dsh_version_sort | tail -1)" = "$NVM_MAJOR_MINOR" ]; then
      PATH="$NVM_NODE_BIN:$PATH"
    fi
  fi
fi
export PATH`
}

/**
 * Shell prelude that pins the npm global prefix which owns the `dsh` command.
 *
 * There is exactly one rule: an explicit option wins, otherwise npm answers.
 * A second candidate location would install DSH somewhere the operator will
 * not look, and the symlink that "worked" once would silently diverge from the
 * command they type later.
 *
 * Runs after {@link nodePathPrelude} because `npm prefix -g` needs node/npm.
 */
export function globalPrefixPrelude(configured?: string): string {
  const trimmed = configured?.trim() ?? ''
  const resolve = trimmed === ''
    ? `PREFIX_OUTPUT="$(npm prefix -g 2>/dev/null | tr -d '\\r' | tail -n 1 || true)"
if [ -z "$PREFIX_OUTPUT" ]; then
  echo "dsh-waypoint: could not read the npm global prefix; 'npm prefix -g' returned nothing" >&2
  exit ${EXIT.prefixUnreadable}
fi
DSH_PREFIX="$PREFIX_OUTPUT"`
    : `DSH_PREFIX=${shellPath(trimmed)}`
  return `${resolve}
DSH_BIN="$DSH_PREFIX/bin/dsh"
# The directory, or a failure. \`dirname ""\` prints \`.\` and exits 0, so a host
# where node is not on PATH used to leave \`DSH_NODE_BIN_DIR=.\` here. The
# bootstrap's own \`command -v node\` check runs before this, so it never saw the
# damage; the restart script has no such check before the prelude, so its unit
# and its nohup environment could carry \`PATH=.:…\` — a wrong diagnosis, and the
# current directory on a service's PATH.
DSH_NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$DSH_NODE_BIN" ]; then
  echo "dsh-waypoint: node is not on PATH, so the directory that holds it is unknown" >&2
  exit ${EXIT.nodeMissing}
fi
DSH_NODE_BIN_DIR="$(dirname "$DSH_NODE_BIN")"
export DSH_PREFIX DSH_BIN DSH_NODE_BIN_DIR`
}

/**
 * Shell prelude that decides how this host will run pnpm.
 *
 * The install needs a pnpm only to provision `dsh`; it does not own the pnpm a
 * person types in their own shell. Three states are distinguished, in order:
 *
 * 1. `<prefix>/bin/pnpm` resolves to a pnpm this prefix owns — either the npm
 *    shim into `<prefix>/lib/node_modules/pnpm`, or a hand-placed binary. Use it.
 *    Note that npm itself installs pnpm as a **symlink** into its own store, so
 *    "is a symlink" alone cannot mean corepack.
 * 2. `<prefix>/bin/pnpm` is a symlink that resolves *outside* the prefix, which
 *    on a Node.js distribution means corepack. Writing a real binary over that
 *    link fails with `EEXIST`, and deleting it would silently take corepack away
 *    from every other project in the account. So prepare the pinned version
 *    through corepack instead and leave the link alone.
 * 3. Nothing usable is there — install pnpm into the prefix exactly as before.
 *
 * Sets `DSH_PNPM` to a command prefix (`"<prefix>/bin/pnpm"`, `"corepack pnpm"`)
 * that the rest of the script appends arguments to.
 *
 * @param pnpmVersion - exact pnpm version the remote runtime expects.
 * @returns the shell prelude; `DSH_PNPM` is always set when it exits 0.
 */
export function pnpmResolutionPrelude(pnpmVersion: string): string {
  return `# Decide how to reach pnpm without disturbing a corepack install.
DSH_PNPM=""
# Quoted like every other configured value. It used to be interpolated straight
# into the double quotes below, which made a version containing a quote render a
# live command line — six of them — on the remote host.
DSH_PNPM_VERSION=${shellLiteral(pnpmVersion)}
if [ -f "$DSH_PREFIX/bin/pnpm" ]; then
  # npm installs pnpm as a symlink into <prefix>/lib/node_modules/pnpm, so a
  # link alone proves nothing; what matters is whether it resolves inside the
  # prefix. A corepack shim resolves into the Node.js installation instead.
  DSH_PNPM_TARGET="$(dsh_real_path "$DSH_PREFIX/bin/pnpm")"
  case "$DSH_PNPM_TARGET" in
    "$DSH_PREFIX"/*) DSH_PNPM="$DSH_PREFIX/bin/pnpm" ;;
  esac
fi
if [ -z "$DSH_PNPM" ] && [ -L "$DSH_PREFIX/bin/pnpm" ] && command -v corepack >/dev/null 2>&1; then
  # A corepack shim owns this name. Prepare the version in corepack's own store
  # so the link keeps working for every other project in this account.
  if corepack prepare "pnpm@$DSH_PNPM_VERSION" --activate >/dev/null 2>&1; then
    DSH_PNPM="corepack pnpm"
    echo "dsh-waypoint: using corepack for pnpm@$DSH_PNPM_VERSION (a corepack shim owns $DSH_PREFIX/bin/pnpm)"
  fi
fi
if [ -z "$DSH_PNPM" ]; then
  echo "dsh-waypoint: installing pnpm@$DSH_PNPM_VERSION globally into $DSH_PREFIX"
  if ! npm install --global --prefix "$DSH_PREFIX" --no-audit --no-fund "pnpm@$DSH_PNPM_VERSION"; then
    echo "dsh-waypoint: npm could not install pnpm into $DSH_PREFIX" >&2
    echo "dsh-waypoint: npm writes <prefix>/lib/node_modules and <prefix>/bin, so $DSH_PREFIX must be writable by this account" >&2
    echo "dsh-waypoint: if it is writable, npm probably refused to replace an existing file there; see the npm error above, or set remoteGlobalPrefix to an empty directory this account owns" >&2
    # The common cause on hosts that ship corepack: <prefix>/bin/pnpm is a symlink
    # into corepack, and npm refuses to replace it ("EEXIST: file already exists")
    # without --force. dsh is never attempted, so this must not report itself as a
    # dsh failure. Two paths are named because removing the shim costs the account
    # its corepack setup, and that is not a decision this installer should force.
    echo "dsh-waypoint: if <prefix>/bin/pnpm or pnpx are corepack shims, either use them:" >&2
    echo "dsh-waypoint:   corepack prepare \\"pnpm@$DSH_PNPM_VERSION\\" --activate" >&2
    echo "dsh-waypoint: or remove them and retry:" >&2
    echo "dsh-waypoint:   rm -f \\"$DSH_PREFIX/bin/pnpm\\" \\"$DSH_PREFIX/bin/pnpx\\"" >&2
    exit ${EXIT.pnpmMissing}
  fi
  DSH_PNPM="$DSH_PREFIX/bin/pnpm"
fi
export DSH_PNPM DSH_PNPM_VERSION`
}

/**
 * Shell block that discovers the install proxy and pre-renders the unit's
 * `Environment=` lines for it.
 *
 * Shared by the install and restart renderers. The unit is written whole on
 * both paths, so a restart that skipped this block would take away a proxy the
 * account's shell had configured and the install run had persisted.
 *
 * @param options - configured proxy URL (empty asks the login shell) and bypass list.
 * @param announce - whether to print the progress line the Settings card matches.
 * @returns the shell block; sets `PROXY_URL`, `PROXY_NO_PROXY` and `PROXY_ENV_LINES`.
 */
export function renderProxyEnvBlock(
  options: { readonly proxyUrl?: string; readonly noProxy?: string },
  announce = true,
): string {
  return `PROXY_URL=${options.proxyUrl === undefined ? "''" : shellLiteral(options.proxyUrl)}
PROXY_NO_PROXY=${options.noProxy === undefined ? "''" : shellLiteral(options.noProxy)}

# Defined here rather than at its use site so find_login_shell (from the prelude
# above) is in scope, and so the main line of the script reads as steps.
discover_proxy_url() {
  # Reuse a proxy already configured by the account's actual login shell. The
  # shell itself comes from the prelude's single resolver, not from a second copy
  # of the fallback chain.
  find_login_shell
  PROXY_TIMEOUT=""
  if command -v timeout >/dev/null 2>&1; then
    PROXY_TIMEOUT="timeout 5"
  fi
  read_proxy_env() {
    if [ -n "$PROXY_TIMEOUT" ]; then
      $PROXY_TIMEOUT "$LOGIN_SHELL" "$@" -c 'env' 2>/dev/null || true
    else
      "$LOGIN_SHELL" "$@" -c 'env' 2>/dev/null || true
    fi
  }
  proxy_from_env() {
    local proxy_value
    proxy_value="$(printf '%s\\n' "$1" | tr -d '\\r' | sed -n -e 's/^HTTPS_PROXY=//p' -e 's/^https_proxy=//p' | head -n 1)"
    if [ -z "$proxy_value" ]; then
      proxy_value="$(printf '%s\\n' "$1" | tr -d '\\r' | sed -n -e 's/^HTTP_PROXY=//p' -e 's/^http_proxy=//p' | head -n 1)"
    fi
    printf '%s' "$proxy_value"
  }
  PROXY_ENV="$(read_proxy_env -l -i)"
  PROXY_URL="$(proxy_from_env "$PROXY_ENV")"
  if [ -z "$PROXY_URL" ]; then
    PROXY_ENV="$(read_proxy_env -l)"
    PROXY_URL="$(proxy_from_env "$PROXY_ENV")"
  fi
  if [ -z "$PROXY_URL" ]; then
    PROXY_ENV="$(read_proxy_env -i)"
    PROXY_URL="$(proxy_from_env "$PROXY_ENV")"
  fi
}

if [ -z "$PROXY_URL" ]; then
  discover_proxy_url
fi
if [ -n "$PROXY_URL" ]; then
  export HTTP_PROXY="$PROXY_URL" http_proxy="$PROXY_URL"
  export HTTPS_PROXY="$PROXY_URL" https_proxy="$PROXY_URL"
  export ALL_PROXY="$PROXY_URL" all_proxy="$PROXY_URL"
  export npm_config_proxy="$PROXY_URL" npm_config_https_proxy="$PROXY_URL"
  if [ -n "$PROXY_NO_PROXY" ]; then
    export NO_PROXY="$PROXY_NO_PROXY" no_proxy="$PROXY_NO_PROXY"
  fi
${announce ? '  echo "dsh-waypoint: install proxy configured"' : '  :'}
fi
PROXY_ENV_LINES=""
if [ -n "$PROXY_URL" ]; then
  PROXY_ENV_LINES="Environment=\\"HTTP_PROXY=$PROXY_URL\\"
Environment=\\"HTTPS_PROXY=$PROXY_URL\\"
Environment=\\"ALL_PROXY=$PROXY_URL\\""
  if [ -n "$PROXY_NO_PROXY" ]; then
    PROXY_ENV_LINES="$PROXY_ENV_LINES
Environment=\\"NO_PROXY=$PROXY_NO_PROXY\\""
  fi
fi
`
}

/**
 * Shell block that publishes the provider overlay.
 *
 * The overlay is carried as base64 so no byte of a provider display name,
 * header value or model description can be read as shell syntax.
 *
 * The file is written **unconditionally and atomically**, and "publish nothing"
 * is expressed as the empty patch list `[]` rather than by removing the file.
 * That invariant is what keeps a host bootable through any interruption:
 *
 * - The systemd unit and the nohup launch name `--patch <file>`, and `dsh`
 *   makes a named overlay compulsory — a missing file aborts startup. Removing
 *   the file therefore has to happen in the same breath as rewriting the
 *   launcher, and it did not: the removal ran at the top of each script, the
 *   launcher was rewritten at the bottom, and every failure in between (npm,
 *   the profile lock, a timeout) left a unit pointing at a file that no longer
 *   existed. `Restart=always` turned that into a restart loop that never
 *   reached the step which would have fixed it.
 * - Writing to a temp file and renaming means a killed run leaves either the
 *   previous overlay or the new one, never a half-written JSON that would fail
 *   to parse at the next boot. `[]` parses as an empty patch list, which is
 *   exactly the behaviour removal was trying to express.
 *
 * @param options - overlay text, or nothing to publish (written as `[]`).
 * @returns the shell block; `MODEL_ROUTES_FILE` must already be defined.
 */
export function renderModelRoutesBlock(options: { readonly modelRoutes?: string }): string {
  const published = options.modelRoutes ?? '[]\n'
  return `# The provider overlay is carried as base64 so no byte of a provider display
# name, header value or model description can be read as shell syntax.
#
# It is always written, and "nothing to publish" is the empty patch list [].
# A launcher that names this file as a required overlay aborts startup when it
# is missing, so deleting the file is never correct here: it would leave the
# unit and the disk disagreeing whenever the run stopped between the two.
MODEL_ROUTES_B64=${shellLiteral(Buffer.from(published, 'utf8').toString('base64'))}
${base64FlagSnippet('')}
# Write beside the target and rename, so an interrupted run cannot leave a
# half-written JSON file for the next boot to reject.
MODEL_ROUTES_DIR="\${MODEL_ROUTES_FILE%/*}"
[ "$MODEL_ROUTES_DIR" = "$MODEL_ROUTES_FILE" ] || mkdir -p "$MODEL_ROUTES_DIR"
MODEL_ROUTES_TMP="$MODEL_ROUTES_FILE.tmp.$$"
if printf '%s' "$MODEL_ROUTES_B64" | base64 "$DSH_BASE64_FLAG" > "$MODEL_ROUTES_TMP"; then
  chmod 600 "$MODEL_ROUTES_TMP"
  mv -f "$MODEL_ROUTES_TMP" "$MODEL_ROUTES_FILE"
  echo "dsh-waypoint: wrote provider overlay"
else
  # Reflection, not the only guard: the file is only ever removed by hand now,
  # so the launcher naming it is who a missing file actually breaks. Refuse the
  # write — and say so — rather than let the start block run into a boot the
  # unit will repeat forever.
  rm -f "$MODEL_ROUTES_TMP"
  echo "dsh-waypoint: could not write the provider overlay; the previous one stays in place" >&2
  exit ${EXIT.overlayWriteFailed}
fi`
}