/**
 * The DSH version check must fail on the mistakes it exists for.
 *
 * `check-dsh-version.mjs` runs from `pretypecheck`, so a false negative is invisible: the baseline
 * moves, the matrix and a script keep naming the old release, and the gate is green. Every case
 * below is one way that happened for real, plus the two structural failures that make a version
 * check pointless — a site whose pattern no longer matches (so it silently stopped being checked)
 * and a workflow with no target to compare against.
 *
 * The cases run against a synthetic tree rather than this checkout, so they stay true when the
 * repository's own version changes. `checkVersions` takes the reader as an option for exactly this
 * reason, in the same shape `check-docs-links.mjs` takes a root.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { checkVersions, describeProblem, readTarget } from './check-dsh-version.mjs'

/** The workflow text every fixture starts from. */
const CI = 'env:\n  # comment\n  DSH_TARGET: 1.2.3-rc.4\n\njobs: {}\n'

/**
 * A reader over a synthetic tree.
 *
 * @param {Record<string, string>} files Path to contents.
 * @returns {(path: string) => string | undefined} The reader `checkVersions` expects.
 */
function reader(files) {
  const table = new Map(Object.entries(files).map(([path, text]) => [normalize(path), text]))
  /** @param {string} path Site path as declared. */
  return path => table.get(normalize(path))
}

/**
 * Windows separators are what `join` produces here; fixtures are written with the other.
 *
 * @param {string} path Path in either separator style.
 * @returns {string} The same path, POSIX-separated.
 */
function normalize(path) {
  return path.replaceAll('\\', '/')
}

/**
 * Every declared site, filled in with one version, so a case only has to break what it tests.
 *
 * Kept as text that looks like the real files rather than as the real files: a case that broke
 * because `provisioner.ts` was refactored would be testing that file's shape, not the rule.
 *
 * @param {string} version Version every site carries.
 * @returns {Record<string, string>} Fixture tree, minus the workflow.
 */
function tree(version) {
  return {
    'packages/installer/src/options.ts': `let dshVersion = '${version}'\n`
      + `HELP: --dsh-version            @deepseek-ai/dsh version (default: ${version})\n`,
    'packages/local-plugin/src/remote/provisioner.ts': `const FALLBACK_REMOTE_DSH_VERSION = '${version}'\n`,
    'scripts/dev/capture-stock-shapes.mjs': `const DEFAULT_VERSION = '${version}'\n`,
    'scripts/test/provision-host-agent.mjs': `dshVersion: process.env.WP_PROVISION_DSH ?? '${version}',\n`,
    'packages/local-plugin/src/remote/namespace-policy.ts':
      ` * The Agent-addressed Remote namespaces a DSH \`${version}\` host exposes.\n`,
    'README.md': `| [DSH](https://github.com/deepseek-ai/deepseek-harness) | `
      + `[**${version}**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version}) (tested) |\n`
      + `    # remoteDshVersion: ${version}  # pin a remote DSH version\n`,
    'README.zh.md': `| [DSH](https://github.com/deepseek-ai/deepseek-harness) | `
      + `[**${version}**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version})（已测试） |\n`
      + `    # remoteDshVersion: ${version}  # 固定\n`,
    'packages/local-plugin/README.md':
      `- DSH [\`${version}\`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version})\n`
      + `supports the DSH 0.3 line (\`${version}\` tested, range \`>=0.3.0-rc.1 <0.4.0-0\`)\n`,
    'SECURITY.md':
      `The supported client is [DSH](https://github.com/deepseek-ai/deepseek-harness) `
      + `[\`${version}\`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version})\n`,
    'CONTRIBUTING.md': `- [DSH](https://github.com/deepseek-ai/deepseek-harness) `
      + `[\`${version}\`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version}) for the target\n`
      + `- CI runs against \`DSH_TARGET\` (\`${version}\`), re-pinning every package.\n`,
    'RELEASING.md':
      `[\`${version}\`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v${version}); other\n`,
    'examples/local-plugin.patch.yml': `    # remoteDshVersion: ${version}  # pin\n`,
  }
}

describe('reading the authority', () => {
  it('takes the env entry and ignores the uses of it', () => {
    // The workflow names `$DSH_TARGET` several times later (artifact names, the pin step's own
    // comparison). Reading one of those as the authority would compare a version against a shell
    // expansion.
    const workflow = 'env:\n'
      + '  DSH_TARGET: 1.2.3-rc.4\n'
      + 'steps:\n'
      + '  - run: node scripts/dev/pin-dsh-overrides.mjs "$DSH_TARGET"\n'
      + '  - run: test "$RESOLVED" = "$DSH_TARGET"\n'
    assert.equal(readTarget(workflow), '1.2.3-rc.4')
  })

  it('reads a quoted value and a plain release', () => {
    assert.equal(readTarget("  DSH_TARGET: '2.0.0'\n"), '2.0.0')
    assert.equal(readTarget('  DSH_TARGET: "2.0.0-rc.1"\n'), '2.0.0-rc.1')
  })

  it('answers undefined rather than guessing', () => {
    assert.equal(readTarget('# no target here\n'), undefined)
    assert.equal(readTarget('  DSH_TARGET_X: 1.2.3\n'), undefined)
  })
})

describe('a tree that agrees with its authority', () => {
  it('reports no problems', () => {
    const { target, checked, problems } = checkVersions({ ciText: CI, read: reader(tree('1.2.3-rc.4')) })
    assert.equal(target, '1.2.3-rc.4')
    assert.deepEqual(problems, [])
    assert.ok(checked > 0)
  })
})

describe('a site that drifted', () => {
  it('is named with its file and line', () => {
    const files = tree('1.2.3-rc.4')
    files['packages/local-plugin/src/remote/provisioner.ts'] = "const FALLBACK_REMOTE_DSH_VERSION = '9.9.9'\n"
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.file, 'packages/local-plugin/src/remote/provisioner.ts')
    assert.equal(problems[0]?.line, 1)
    assert.equal(problems[0]?.found, '9.9.9')
    assert.match(problems[0]?.reason ?? '', /must equal 1\.2\.3-rc\.4/u)
  })

  it('catches a support-matrix badge whose label and link disagree', () => {
    // The shape this check's first version missed: the page still named the tested release in the
    // URL and in a config comment, so a "does it mention the version anywhere" rule stayed green
    // while the visible label said the retired one.
    const files = tree('1.2.3-rc.4')
    files['README.md'] = `| [DSH](https://github.com/deepseek-ai/deepseek-harness) | `
      + `[**0.9.9**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.2.3-rc.4) (tested) |\n`
      + `    # remoteDshVersion: 1.2.3-rc.4\n`
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.found, '0.9.9')
    assert.equal(problems[0]?.line, 1)
  })

  it('catches a badge whose link points at another release', () => {
    // The other half of the same row: the visible label is right and the URL is stale.
    const files = tree('1.2.3-rc.4')
    files['SECURITY.md'] = `The supported client is [DSH](x) `
      + `[\`1.2.3-rc.4\`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5)\n`
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.found, '0.2.2-rc.5')
  })

  it('catches the HELP text disagreeing with the parsed default', () => {
    // Two pins in one file that can be edited apart. The default is what runs; the HELP is what a
    // person reads before typing `--dsh-version`.
    const files = tree('1.2.3-rc.4')
    files['packages/installer/src/options.ts'] = `let dshVersion = '1.2.3-rc.4'\n`
      + 'HELP: --dsh-version            @deepseek-ai/dsh version (default: 0.2.2-rc.5)\n'
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.line, 2)
  })
})

describe('a site whose pattern rotted', () => {
  it('fails instead of silently checking nothing', () => {
    // The failure mode that makes a version gate worthless: the constant was renamed, the pattern
    // stopped matching, and the check reported success about a line it no longer looked at.
    const files = tree('1.2.3-rc.4')
    files['packages/local-plugin/src/remote/provisioner.ts'] = "const OTHER_NAME = '1.2.3-rc.4'\n"
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.found, '<no match>')
    assert.match(problems[0]?.reason ?? '', /stopped being checked/u)
  })

  it('fails when a declared site file is gone', () => {
    // A page that carries two shapes reports once per shape. Both are the same fact — the file the
    // site table points at is not there — and collapsing them into one would mean deciding which
    // shape is "the" identity of a page that declares two.
    const files = tree('1.2.3-rc.4')
    delete files['README.zh.md']
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.ok(problems.length > 0, 'a missing site must fail')
    assert.ok(problems.every(problem => problem.file === 'README.zh.md'), 'only that file is reported')
    assert.ok(problems.every(problem => problem.found === '<missing>'), 'each shape reports the absence')
  })
})

describe('an authority that cannot be read', () => {
  it('fails when the workflow is missing', () => {
    const { target, problems } = checkVersions({ ciText: undefined, read: reader(tree('1.2.3-rc.4')) })
    assert.equal(target, undefined)
    assert.equal(problems.length, 1)
    assert.match(problems[0]?.reason ?? '', /cannot be compared|not readable/u)
  })

  it('fails when the workflow has no target line', () => {
    const { target, problems } = checkVersions({ ciText: 'env: {}\n', read: reader(tree('1.2.3-rc.4')) })
    assert.equal(target, undefined)
    assert.equal(problems.length, 1)
    assert.match(problems[0]?.reason ?? '', /no `DSH_TARGET:` line/u)
  })
})

describe('what the check deliberately does not scan', () => {
  it('leaves a history document alone', () => {
    // `CHANGELOG.md` records what shipped in earlier versions. Rewriting those numbers would be
    // editing history, and a rule that failed on them would be red permanently. Current support
    // statements and mechanism pages, not the release log, are what the gate checks.
    const files = tree('1.2.3-rc.4')
    files['CHANGELOG.md'] = '## 1.0.0\n- the tested release moves to 0.2.2-rc.5\n'
    const { problems } = checkVersions({ ciText: CI, read: reader(files) })
    assert.deepEqual(problems, [])
  })
})

describe('describing a problem', () => {
  it('names the line when there is one, and the file when there is not', () => {
    assert.equal(
      describeProblem({ file: 'a.md', line: 7, found: '1.0.0', reason: 'must equal 2.0.0' }),
      'a.md:7 → 1.0.0 (must equal 2.0.0)',
    )
    assert.equal(
      describeProblem({ file: 'a.md', line: 0, found: '<missing>', reason: 'not there' }),
      'a.md → <missing> (not there)',
    )
  })
})
