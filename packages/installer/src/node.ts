/**
 * Explicit remote Node.js provisioning: probe, then install nvm + latest LTS.
 *
 * The bootstrap script deliberately never installs a runtime. Choosing which
 * Node.js a host runs is the operator's decision, and a silently downloaded
 * second runtime is how one machine ends up with two versions fighting over
 * one `node` command. What the installer does instead is *fail*, name what it
 * found, and let Settings offer this module as a one-click fix.
 *
 * Installing through nvm is the same decision made explicitly: nvm is a
 * per-user, per-shell version manager, `nvm install --lts` tracks the current
 * LTS line, and an operator who later runs `nvm use 20` keeps working the way
 * they expect. Nothing here edits a shell startup file.
 *
 * @module @dsh-waypoint/installer/node
 */

import { nodePathPrelude } from './bootstrap.ts'
import { nvmBinsSnippet, versionSortSnippet } from './portable.ts'
import { minimumNodeCheckScript, minimumNodeFloor, nvmDirSnippet } from './node-runtime.ts'

/** nvm release this installer pins. */
export const NVM_VERSION = '0.40.1'

/** Stable failure codes this module can report. */
export type NodeProvisionCode =
  /** The remote is Windows, or its CPU architecture has no official build. */
  | 'node/unsupported-platform'
  /** Neither curl nor wget is available to fetch nvm. */
  | 'node/no-downloader'
  /** nvm or the Node.js download failed. */
  | 'node/install-failed'
  /** Something was installed but does not satisfy the minimum. */
  | 'node/verify-failed'

/**
 * One Node.js provisioning failure.
 *
 * Deliberately not part of `BOOTSTRAP_EXIT_CODES`: the bootstrap script never
 * returns these, and its table is asserted to list exactly the codes the script
 * can produce. A second taxonomy keeps that assertion honest.
 */
export class NodeProvisionError extends Error {
  readonly installerCode: NodeProvisionCode

  constructor(code: NodeProvisionCode, message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'NodeProvisionError'
    this.installerCode = code
  }
}

/** What the remote currently has. */
export interface RemoteNodeStatus {
  /** Whether this remote can be provisioned at all (Linux/macOS, known arch). */
  readonly supported: boolean
  /** `node` path resolved through the account's own shell, or `''`. */
  readonly nodePath: string
  /** Version the remote would run today, or `''` when absent/unreadable. */
  readonly version: string
  /** Whether {@link version} satisfies the minimum. */
  readonly satisfied: boolean
  /** Whether the resolved Node.js ships npm. */
  readonly hasNpm: boolean
  /** Login shell that answered, for the error message. */
  readonly loginShell: string
  /** `curl`, `wget`, or `none`. */
  readonly downloader: string
}


/**
 * Read-only probe.
 *
 * `set -u` but never `set -e`: every command here is expected to fail on some
 * host, and aborting at the first miss would report "no Node.js" without ever
 * reaching the rest of the diagnosis the error message depends on.
 */
export function renderNodeProbeScript(): string {
  const node = minimumNodeFloor()
  return `set -u
${nodePathPrelude()}
NODE_PATH_RESOLVED="$(command -v node 2>/dev/null || true)"
NODE_VERSION_RESOLVED=""
if [ -n "$NODE_PATH_RESOLVED" ]; then
  NODE_VERSION_RESOLVED="$(node --version 2>/dev/null || true)"
fi
NODE_SATISFIED=no
if [ -n "$NODE_PATH_RESOLVED" ] && ${minimumNodeCheckScript()} 2>/dev/null; then
  NODE_SATISFIED=yes
fi
NPM_RESOLVED=no
if command -v npm >/dev/null 2>&1; then NPM_RESOLVED=yes; fi

DOWNLOADER=none
if command -v curl >/dev/null 2>&1; then DOWNLOADER=curl
elif command -v wget >/dev/null 2>&1; then DOWNLOADER=wget
fi

OS_RESOLVED="$(uname -s 2>/dev/null || true)"
ARCH_RESOLVED="$(uname -m 2>/dev/null || true)"
PLATFORM_SUPPORTED=no
case "$OS_RESOLVED" in
  Linux|Darwin)
    case "$ARCH_RESOLVED" in
      x86_64|amd64|aarch64|arm64|armv7l) PLATFORM_SUPPORTED=yes ;;
    esac
    ;;
esac

echo "node=$NODE_PATH_RESOLVED"
echo "node_version=$NODE_VERSION_RESOLVED"
echo "node_satisfied=$NODE_SATISFIED"
echo "node_minimum=v${node.major}.${node.minor}.0"
echo "npm=$NPM_RESOLVED"
echo "login_shell=$LOGIN_SHELL"
echo "downloader=$DOWNLOADER"
echo "platform_supported=$PLATFORM_SUPPORTED"
`
}

/** Parse {@link renderNodeProbeScript} output. */
export function parseNodeProbe(stdout: string): RemoteNodeStatus {
  const values = new Map<string, string>()
  for (const line of stdout.split(/\r?\n/u)) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    values.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const yes = (key: string): boolean => values.get(key) === 'yes'
  return {
    supported: yes('platform_supported') && values.has('downloader') && values.get('downloader') !== 'none',
    nodePath: values.get('node') ?? '',
    version: values.get('node_version') ?? '',
    satisfied: yes('node_satisfied'),
    hasNpm: yes('npm'),
    loginShell: values.get('login_shell') ?? '',
    downloader: values.get('downloader') ?? 'none',
  }
}

/**
 * Render the nvm + latest-LTS install script.
 *
 * `set -u` and explicit return-code checks, never `set -e`: nvm documents
 * `set -e` among its known incompatibilities, and a pipefail abort halfway
 * through would leave `$NVM_DIR` in an unusable state with no message.
 */
export function renderNodeInstallScript(): string {
  const node = minimumNodeFloor()
  return `set -u
DSH_WAYPOINT_NVM_VERSION='${NVM_VERSION}'
${nvmDirSnippet('')}
# An nvm.sh this account already loads stays where it is, even when XDG says
# otherwise: reinstalling around the directory the shell actually sources is
# what makes the button harmless on a host that already has nvm.
if [ -z "\${NVM_DIR:-}" ]; then NVM_DIR_OVERRIDE=no; else NVM_DIR_OVERRIDE=yes; fi
if [ "$NVM_DIR_OVERRIDE" = no ] && [ -s "$HOME/.nvm/nvm.sh" ] && [ ! -s "$NVM_DIR/nvm.sh" ]; then
  NVM_DIR="$HOME/.nvm"
  export NVM_DIR
fi

has_command() { command -v "$1" >/dev/null 2>&1; }

# \`nvm which 'lts/*'\` is the preferred answer below and is portable; this is the
# fallback for a host that cannot reach the LTS index but already has the
# runtime on disk. It must not rely on \`sort -V\`: that returns nothing on macOS,
# which README.md lists as a supported remote, and it would take the probe's nvm
# version readout down with it.
${versionSortSnippet('')}

${nvmBinsSnippet('')}

# An unusable PATH is reported before the platform check: \`uname\` lives on PATH
# too, so a broken PATH makes the OS look empty and the generic "unsupported
# platform" sentence would send the operator after the wrong problem.
if ! has_command uname; then
  echo "dsh-waypoint: PATH is unusable on the remote host (\${PATH:-unset}), so nvm and Node.js cannot be installed" >&2
  exit 4
fi

case "$(uname -s 2>/dev/null || true)" in
  Linux|Darwin) : ;;
  *)
    echo "dsh-waypoint: automatic Node.js install supports Linux and macOS only" >&2
    exit 3
    ;;
esac
case "$(uname -m 2>/dev/null || true)" in
  x86_64|amd64|aarch64|arm64|armv7l) : ;;
  *)
    echo "dsh-waypoint: no official Node.js build for architecture $(uname -m 2>/dev/null)" >&2
    exit 3
    ;;
esac

if ! has_command curl && ! has_command wget; then
  echo "dsh-waypoint: installing Node.js needs curl or wget on the remote host" >&2
  exit 4
fi

install_nvm_script() {
  echo "dsh-waypoint: installing nvm $DSH_WAYPOINT_NVM_VERSION from install.sh"
  mkdir -p "$NVM_DIR" || return 1
  # PROFILE=/dev/null is nvm's documented way to install without editing a
  # shell startup file. Without it the installer appends its snippet to
  # ~/.bashrc or ~/.zshrc, which this project never does on someone's behalf.
  if has_command curl; then
    if ! curl -fsSL --retry 3 \\
      "https://raw.githubusercontent.com/nvm-sh/nvm/v$DSH_WAYPOINT_NVM_VERSION/install.sh" \\
      -o "$NVM_DIR/.install.sh"; then
      echo "dsh-waypoint: could not download nvm install.sh" >&2
      return 1
    fi
  else
    if ! wget -q -O "$NVM_DIR/.install.sh" \\
      "https://raw.githubusercontent.com/nvm-sh/nvm/v$DSH_WAYPOINT_NVM_VERSION/install.sh"; then
      echo "dsh-waypoint: could not download nvm install.sh" >&2
      return 1
    fi
  fi
  # NVM_DIR is already exported above; passing it again as a prefix
  # assignment only hides the path from nvm (shellcheck SC2097/SC2098), so it
  # is spelled once, as an export, and read from there.
  PROFILE=/dev/null bash "$NVM_DIR/.install.sh" || {
    echo "dsh-waypoint: nvm install.sh failed" >&2
    rm -f "$NVM_DIR/.install.sh"
    return 1
  }
  rm -f "$NVM_DIR/.install.sh"
}

if [ ! -s "$NVM_DIR/nvm.sh" ]; then
  install_nvm_script || exit 5
fi
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
  echo "dsh-waypoint: nvm is still missing after installation" >&2
  exit 5
fi
# shellcheck disable=SC1090,SC1091
# SC1091 is a false positive here and is named rather than silenced blindly:
# this file did not exist when the script was rendered — it was downloaded, or
# cloned, by the code above — so even \`shellcheck -x\` cannot follow it and
# there is nothing to read. SC1090 is the variable-path half of the same fact:
# nvm's own shell library is sourced from wherever nvm was installed.
. "$NVM_DIR/nvm.sh" || {
  echo "dsh-waypoint: could not load $NVM_DIR/nvm.sh" >&2
  exit 5
}

echo "dsh-waypoint: installing the latest Node.js LTS with nvm"
nvm install --lts || {
  echo "dsh-waypoint: nvm install --lts failed" >&2
  exit 6
}

# Deliberately no \`nvm alias default\`. Rewriting the default alias would change
# which Node.js every future shell of this account runs, which is a decision
# about the operator's environment rather than about DSH. The alias also is not
# needed to use the runtime: "lts/*" resolves directly, and that is what the
# bootstrap prepends to PATH.
NODE_BIN_DIR="$(nvm which 'lts/*' 2>/dev/null | tail -n 1 || true)"
case "$NODE_BIN_DIR" in
  /*/node) : ;;
  *)
    # A host offline from the LTS index can still have installed the runtime.
    NODE_BIN_DIR="$(dsh_nvm_bins | dsh_version_sort | tail -1 || true)"
    NODE_BIN_DIR="\${NODE_BIN_DIR:+$NODE_BIN_DIR/node}"
    ;;
esac
case "$NODE_BIN_DIR" in
  /*/node) : ;;
  *)
    echo "dsh-waypoint: nvm reported no usable node path (got: \${NODE_BIN_DIR:-none})" >&2
    exit 7
    ;;
esac
if [ ! -x "$NODE_BIN_DIR" ]; then
  echo "dsh-waypoint: $NODE_BIN_DIR is not executable" >&2
  exit 7
fi

ACTUAL_VERSION="$(PATH="$(dirname "$NODE_BIN_DIR"):$PATH" node --version 2>/dev/null | tail -n 1 || true)"
if ! ${minimumNodeCheckScript('PATH="$(dirname "$NODE_BIN_DIR"):$PATH"')} 2>/dev/null; then
  echo "dsh-waypoint: installed Node.js does not satisfy v${node.major}.${node.minor}+ (got: \${ACTUAL_VERSION:-none})" >&2
  exit 7
fi

echo "dsh-waypoint: node ready (\${ACTUAL_VERSION:-unknown})"
echo "dsh-waypoint: node path $NODE_BIN_DIR"
echo "dsh-waypoint: to use it in your own shell, add: export NVM_DIR=\\"$NVM_DIR\\"; . \\"$NVM_DIR/nvm.sh\\""
`
}
