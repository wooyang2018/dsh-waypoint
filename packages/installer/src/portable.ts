/**
 * POSIX-portable replacements for the GNU-only tools the rendered scripts used.
 *
 * `README.md` promises `Remote OS | Linux or macOS`, and the installer is
 * written on Windows, so every shell fragment here has to run on three
 * different `sort`/`readlink`/`base64` implementations. Three GNU-only flags
 * had crept in, and each failed in the same way on a Mac: silently, because the
 * pipeline carried `|| true` or `2>/dev/null`.
 *
 * - `sort -V` — BSD `sort` rejects `-V` outright. `nvm_node_bin` therefore
 *   answered "no nvm Node.js" on every macOS host, and the operator was told
 *   "Node.js was not found through this account's shell" while an nvm-installed
 *   Node.js sat in their home directory. The one-click repair in `node.ts` used
 *   the same flag, so it failed too.
 * - `readlink -f` — macOS only gained it in 12.3, and the fallback printed the
 *   unresolved path, which made every pnpm shim look prefix-owned.
 * - `base64 -d` — BSD spells it `-D` (and `--decode`); `-d` errors out, so the
 *   provider overlay was never written on a Mac.
 *
 * None of these is covered by a test that runs on macOS only: they are asserted
 * to work against deliberately hostile stand-ins, so a `macos-latest` runner is
 * not what makes the failure visible.
 *
 * @module @dsh-waypoint/installer/portable
 */

/**
 * A portable stand-in for `sort -V`, as a shell filter.
 *
 * The filter is plain POSIX: `awk` extracts the last path segment that looks
 * like a version, turns it into a fixed-width key, `sort` (no options) orders by
 * that key, and `cut` restores the original line. Fixed width is what makes it
 * version-aware — `sort` compares text, so zero padding is what puts 9 below
 * 19, which plain `sort` gets wrong and `sort -V` gets right.
 *
 * Inputs are whatever the call sites have: absolute nvm bin paths
 * (`…/versions/node/v22.19.0/bin`) and bare `major.minor` pairs. A line with no
 * version-shaped segment is dropped rather than sorted to the front, so a
 * stray diagnostic cannot win the comparison.
 *
 * @param indent - leading whitespace for each emitted line.
 * @returns the function definition, without a trailing newline.
 */
export function versionSortSnippet(indent: string): string {
  return [
    `${indent}# Newest last. Plain \`sort\` puts 22.9 after 22.19; \`sort -V\` is a`,
    `${indent}# GNU extension BSD rejects, so the version-aware key is built here.`,
    `${indent}dsh_version_sort() {`,
    `${indent}  awk -F/ '{`,
    `${indent}    v = ""`,
    `${indent}    for (i = NF; i > 0; i--) if ($i ~ /^v?[0-9]+([.][0-9]+)*$/) { v = $i; break }`,
    `${indent}    sub(/^v/, "", v)`,
    `${indent}    if (v == "") next`,
    `${indent}    n = split(v, p, ".")`,
    `${indent}    printf "%012d.%012d.%012d.%012d\\t%s\\n", p[1], p[2], p[3], p[4], $0`,
    `${indent}  }' | sort | cut -f 2-`,
    `${indent}}`,
  ].join('\n')
}

/**
 * A portable stand-in for `readlink -f`.
 *
 * The loop follows links with bare `readlink` (POSIX, no flags), joining a
 * relative target against the link's own directory, and stops at a hop budget
 * so a cycle terminates instead of hanging the install. Lexical `..` segments
 * are left in place: the only caller asks "does this resolve inside the npm
 * prefix", and a path it cannot resolve is reported as-is rather than as a
 * confident wrong answer.
 *
 * @param indent - leading whitespace for each emitted line.
 * @returns the function definition, without a trailing newline.
 */
export function realPathSnippet(indent: string): string {
  return [
    `${indent}# \`readlink -f\` is GNU and only reached macOS in 12.3; bare`,
    `${indent}# \`readlink\` is POSIX, so the walk is spelled out.`,
    `${indent}dsh_real_path() {`,
    `${indent}  DSH_RP_PATH="$1"`,
    `${indent}  DSH_RP_HOPS=0`,
    `${indent}  while [ -L "$DSH_RP_PATH" ] && [ "$DSH_RP_HOPS" -lt 40 ]; do`,
    `${indent}    DSH_RP_LINK="$(readlink "$DSH_RP_PATH" 2>/dev/null || true)"`,
    `${indent}    if [ -z "$DSH_RP_LINK" ]; then break; fi`,
    `${indent}    case "$DSH_RP_LINK" in`,
    `${indent}      /*) DSH_RP_PATH="$DSH_RP_LINK" ;;`,
    `${indent}      *) DSH_RP_PATH="$(dirname "$DSH_RP_PATH")/$DSH_RP_LINK" ;;`,
    `${indent}    esac`,
    `${indent}    DSH_RP_HOPS=$((DSH_RP_HOPS + 1))`,
    `${indent}  done`,
    `${indent}  printf '%s\\n' "$DSH_RP_PATH"`,
    `${indent}}`,
  ].join('\n')
}

/**
 * A portable base64 decoder, chosen once at run time.
 *
 * The flag cannot be picked statically: the three implementations disagree
 * (`-d` GNU, `-D` BSD, `--decode` both), and a wrong one fails on an empty
 * input just as loudly on real data — which is why the probe feeds it nothing
 * and only reads the exit status. Probing is also what keeps stdin intact for
 * the real call; a decoder tried twice would consume the payload.
 *
 * @param indent - leading whitespace for each emitted line.
 * @returns the assignment block, without a trailing newline.
 */
export function base64FlagSnippet(indent: string): string {
  return [
    `${indent}# GNU spells it -d, BSD -D, and both accept --decode. Decide once,`,
    `${indent}# on an empty input, so a rejected flag cannot eat the payload.`,
    `${indent}DSH_BASE64_FLAG="-d"`,
    `${indent}if ! printf '' | base64 "$DSH_BASE64_FLAG" >/dev/null 2>&1; then`,
    `${indent}  if printf '' | base64 "-D" >/dev/null 2>&1; then`,
    `${indent}    DSH_BASE64_FLAG="-D"`,
    `${indent}  else`,
    `${indent}    DSH_BASE64_FLAG="--decode"`,
    `${indent}  fi`,
    `${indent}fi`,
  ].join('\n')
}

/**
 * The nvm Node.js bin directories, one per line, without `ls`.
 *
 * Every call site used `ls -d` over the `versions/node` glob, which is the nvm
 * idiom and also the thing a path with a space breaks: `ls` separates names by
 * whitespace, and the `sort`/`tail` that follows reads lines. A glob in a shell
 * loop has neither problem — the shell expands it to the matching paths
 * themselves, spaces included.
 *
 * `return 0` matters under `set -e`: a host with nvm installed but no Node.js
 * under it leaves the glob unmatched, every `[ -d ]` test fails, and the
 * function would otherwise return 1 and abort the script before its own
 * diagnostics run.
 *
 * @param indent - leading whitespace for each emitted line.
 * @returns the function definition, without a trailing newline.
 */
export function nvmBinsSnippet(indent: string): string {
  return [
    `${indent}# The nvm bin directories, one per line. Not \`ls -d\`: that splits on`,
    `${indent}# whitespace in a path and cannot survive a name with a newline.`,
    `${indent}dsh_nvm_bins() {`,
    `${indent}  for dsh_candidate in "$NVM_DIR"/versions/node/*/bin; do`,
    `${indent}    if [ -d "$dsh_candidate" ]; then printf '%s\\n' "$dsh_candidate"; fi`,
    `${indent}  done`,
    `${indent}  return 0`,
    `${indent}}`,
  ].join('\n')
}
