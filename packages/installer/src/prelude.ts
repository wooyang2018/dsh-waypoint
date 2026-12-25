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

import { base64FlagSnippet, nvmBinsSnippet, versionSortSnippet } from './portable.ts'
import { nvmDirSnippet } from './node-runtime.ts'
import { EXIT } from './errors.ts'
import { shellLiteral, shellPath } from './shell.ts'

/**
 * Shell prelude that adopts the Node.js the account's own shell resolves.
 *
 * A non-interactive SSH command sees a different `node` than the operator does
 * whenever a version manager is involved: nvm, fnm and Volta prepend their
 * bin directory from startup files only interactive/logged-in shells read.
 * So the account's real shell is asked (`-lic`, falling back to `-lc`) and its
 * answer wins; when the shell defines no node, the newest nvm Node.js is used.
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
# Shared by the Node.js probe below, the proxy-environment probe further down,
# and \`doctor\`'s "can the operator type dsh" line. \`$SHELL\` first, then the
# passwd entry when \`$SHELL\` is unset or unusable, then \`/bin/sh\`.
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

# The one login-shell protocol. \`-lic\` reads the startup files; \`-lc\` is the
# fallback. \`$LOGIN_TIMEOUT\` (when set, as in the proxy probe) bounds each attempt;
# without it the command runs under the same form.
dsh_login_env() {
  if [ ! -x "$LOGIN_SHELL" ]; then return 0; fi
  LOGIN_OUTPUT="$(dsh_login_attempt -lic "$@" 2>/dev/null || true)"
  if [ -z "$LOGIN_OUTPUT" ]; then
    LOGIN_OUTPUT="$(dsh_login_attempt -lc "$@" 2>/dev/null || true)"
  fi
  printf '%s\\n' "$LOGIN_OUTPUT"
}

dsh_login_attempt() {
  if [ -n "\${LOGIN_TIMEOUT:-}" ]; then
    $LOGIN_TIMEOUT env -i HOME="$HOME" PATH="$PATH" TERM=dumb "$LOGIN_SHELL" "$@"
  else
    env -i HOME="$HOME" PATH="$PATH" TERM=dumb "$LOGIN_SHELL" "$@"
  fi
}

login_shell_node() {
  LOGIN_NODE="$(dsh_login_env -c 'command -v node' | tail -n 1 || true)"
  case "$LOGIN_NODE" in
    # An \`if\`, not a bare \`&&\` list: with errexit on, a failing trailing \`&&\`
    # test would abort the script before any diagnostic is printed.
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

${nvmBinsSnippet('')}

nvm_node_bin() {
# nvm's own directory rule: $NVM_DIR, else $XDG_CONFIG_HOME/nvm, else $HOME/.nvm.
${nvmDirSnippet('  ')}
  dsh_nvm_bins | dsh_version_sort | tail -1 || true
}

if ! command -v node >/dev/null 2>&1; then
  NODE_BIN_DIR="$(nvm_node_bin)"
  if [ -n "$NODE_BIN_DIR" ]; then PATH="$NODE_BIN_DIR:$PATH"; fi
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
  exit ${EXIT.installFailed}
fi
DSH_PREFIX="$PREFIX_OUTPUT"`
    : `DSH_PREFIX=${shellPath(trimmed)}`
  return `${resolve}
DSH_BIN="$DSH_PREFIX/bin/dsh"
# The directory, or a failure: \`dirname ""\` prints \`.\` and exits 0, which would
# put the current directory on a service's PATH.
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
# Quoted like every other configured value.
DSH_PNPM_VERSION=${shellLiteral(pnpmVersion)}
# Step 1: a pnpm that already answers from this prefix is used as it is.
if [ -x "$DSH_PREFIX/bin/pnpm" ] && "$DSH_PREFIX/bin/pnpm" --version >/dev/null 2>&1; then
  DSH_PNPM="$DSH_PREFIX/bin/pnpm"
fi
# Step 2: a corepack shim owns the name: prepare through corepack, never replace the link.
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
    echo "dsh-waypoint: set remoteGlobalPrefix to an empty directory this account owns, or prepare pnpm@$DSH_PNPM_VERSION with corepack" >&2
    echo "dsh-waypoint: leave corepack's link alone; to install pnpm over it, remove the link only if no other project needs corepack: rm -f \\"$DSH_PREFIX/bin/pnpm\\"" >&2
    exit ${EXIT.installFailed}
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
  LOGIN_TIMEOUT="timeout 5"
  proxy_from_env() {
    local proxy_value
    proxy_value="$(printf '%s\\n' "$1" | tr -d '\\r' | sed -n -e 's/^HTTPS_PROXY=//p' -e 's/^https_proxy=//p' | head -n 1)"
    if [ -z "$proxy_value" ]; then
      proxy_value="$(printf '%s\\n' "$1" | tr -d '\\r' | sed -n -e 's/^HTTP_PROXY=//p' -e 's/^http_proxy=//p' | head -n 1)"
    fi
    printf '%s' "$proxy_value"
  }
  PROXY_URL="$(proxy_from_env "$(dsh_login_env -c env)")"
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
 * The systemd unit and the nohup launch name `--patch <file>`, and `dsh` makes
 * a named overlay compulsory — a missing file aborts startup. Remove-only is
 * therefore never correct: a run that fails between removing and rewriting the
 * launcher would leave a unit that cannot boot. Writing to a temp file and
 * renaming means a killed run leaves either the previous overlay or the new
 * one, never half-written JSON.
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
  # The previous overlay stays in place; refuse the write before any start.
  rm -f "$MODEL_ROUTES_TMP"
  echo "dsh-waypoint: could not write the provider overlay; the previous one stays in place" >&2
  exit ${EXIT.installFailed}
fi`
}
