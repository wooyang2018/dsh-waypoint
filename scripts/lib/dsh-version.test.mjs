/**
 * The version site table and the in-place rewrite the adaptation tool uses.
 *
 * A rewrite that changes formatting or membership is how a baseline bump grows
 * an unrelated diff, so these cases assert exact text and exact membership.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { checkVersions, planSiteRewrites, readTarget } from './dsh-version.mjs'

const CI = 'env:\n  DSH_TARGET: 1.2.3-rc.4\njobs: {}\n'

/** @param {string} version */
function tree(version) {
  return {
    '.github/workflows/ci.yml': CI.replace('1.2.3-rc.4', version),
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

/** @param {Record<string, string>} files */
function reader(files) {
  /** @param {string} path */
  return path => files[path.replaceAll('\\', '/')]
}

describe('DSH version sites', () => {
  it('reads the authority from env and checks every site', () => {
    const files = tree('1.2.3-rc.4')
    assert.equal(readTarget(files['.github/workflows/ci.yml']), '1.2.3-rc.4')
    assert.deepEqual(checkVersions({ ciText: files['.github/workflows/ci.yml'], read: reader(files) }).problems, [])
  })

  it('reports the newly checked package README prose shape when it drifts', () => {
    const files = tree('1.2.3-rc.4')
    files['packages/local-plugin/README.md'] = files['packages/local-plugin/README.md']
      .replace('(`1.2.3-rc.4` tested, range', '(`0.2.2-rc.5` tested, range')
    const { problems } = checkVersions({ ciText: files['.github/workflows/ci.yml'], read: reader(files) })
    assert.equal(problems.length, 1)
    assert.equal(problems[0]?.file, 'packages/local-plugin/README.md')
    assert.equal(problems[0]?.found, '0.2.2-rc.5')
  })

  it('rewrites only the version text inside declared shapes', () => {
    const files = tree('1.2.3-rc.4')
    const { files: rewritten, problems } = planSiteRewrites({
      oldVersion: '1.2.3-rc.4',
      newVersion: '1.2.3-rc.5',
      read: reader(files),
    })
    assert.deepEqual(problems, [])
    assert.equal(rewritten['README.md'], tree('1.2.3-rc.5')['README.md'])
    assert.equal(rewritten['packages/local-plugin/README.md'], tree('1.2.3-rc.5')['packages/local-plugin/README.md'])
    assert.equal(rewritten['.github/workflows/ci.yml'], 'env:\n  DSH_TARGET: 1.2.3-rc.5\njobs: {}\n')
  })

  it('leaves an unrelated version untouched', () => {
    const files = tree('1.2.3-rc.4')
    files['README.md'] += '\nHistorical note: 0.2.2-rc.5 is gone.\n'
    const { files: rewritten } = planSiteRewrites({
      oldVersion: '1.2.3-rc.4',
      newVersion: '1.2.3-rc.5',
      read: reader(files),
    })
    assert.match(rewritten['README.md'] ?? '', /Historical note: 0\.2\.2-rc\.5 is gone\./u)
  })

  it('refuses to rewrite when a site does not hold the expected old version', () => {
    const files = tree('1.2.3-rc.4')
    files['SECURITY.md'] = files['SECURITY.md'].replaceAll('1.2.3-rc.4', '9.9.9')
    const { problems } = planSiteRewrites({
      oldVersion: '1.2.3-rc.4',
      newVersion: '1.2.3-rc.5',
      read: reader(files),
    })
    assert.ok(problems.some(problem => problem.includes('SECURITY.md') && problem.includes('9.9.9')))
  })
})
