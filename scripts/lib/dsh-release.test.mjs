/**
 * Pure decisions behind the DSH adaptation tool.
 *
 * The CLI is mostly orchestration; these cases pin the rules that must not
 * regress: three-state registry answers, range decisions, formatting-preserving
 * pin rewrites, copy and terminal-face reads, and lib comparison.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  compareLibs,
  compareVersions,
  copyProblems,
  countVersionOccurrences,
  extractDeleteDesc,
  hashTree,
  mixedProbeVersions,
  parseDshCopy,
  parseRequiredMethods,
  parseSignatureTables,
  patchedTerminalMethods,
  lockfileProblems,
  planManifestRewrite,
  planDeclaredRewrites,
  planProbePackages,
  planWorkspaceRewrite,
  rangeAdmits,
  readWorkspacePins,
  resolveOldProbePackages,
  shapeMismatches,
  shapeUncoveredRequired,
  terminalFaceMethods,
  unpatchedTerminalMethods,
} from './dsh-release.mjs'

const WORKSPACE = [
  'packages:',
  '  - packages/*',
  'minimumReleaseAgeExclude:',
  "  - '@deepseek-ai/dsh-a@1.0.0'",
  "  - '@deepseek-ai/dsh-b@1.0.0'",
  'overrides:',
  "  '@deepseek-ai/cordis': 4.2.0",
  "  '@deepseek-ai/dsh-a': 1.0.0",
  "  '@deepseek-ai/dsh-b': 1.0.0",
  '',
].join('\n')

describe('workspace pins', () => {
  it('reads overrides and excludes, ignoring cordis', () => {
    const pins = readWorkspacePins(WORKSPACE)
    assert.deepEqual(pins.problems, [])
    assert.deepEqual(Object.keys(pins.overrides), ['@deepseek-ai/dsh-a', '@deepseek-ai/dsh-b'])
    assert.deepEqual(pins.minimumReleaseAgeExclude, [
      '@deepseek-ai/dsh-a@1.0.0',
      '@deepseek-ai/dsh-b@1.0.0',
    ])
  })

  it('rewrites versions in place and keeps membership and cordis', () => {
    const result = planWorkspaceRewrite(WORKSPACE, '1.0.0', '2.0.0')
    assert.deepEqual(result.problems, [])
    assert.equal(result.changed, 4)
    assert.equal(result.text, WORKSPACE.replaceAll('@1.0.0', '@2.0.0').replaceAll(': 1.0.0', ': 2.0.0'))
    assert.match(result.text, /'@deepseek-ai\/cordis': 4\.2\.0/u)
  })

  it('reports a member that is not the expected old version', () => {
    const partial = WORKSPACE.replace("'@deepseek-ai/dsh-b': 1.0.0", "'@deepseek-ai/dsh-b': 0.9.0")
    const result = planWorkspaceRewrite(partial, '1.0.0', '2.0.0')
    assert.ok(result.problems.some(problem => problem.includes('dsh-b') && problem.includes('0.9.0')))
  })
})

describe('probe package plans', () => {
  const inputs = {
    overrideNames: ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-agent'],
    devDependencyNames: ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-api-gateway', '@deepseek-ai/dsh-session'],
    serviceModules: ['@deepseek-ai/dsh-api-terminal-controller'],
  }

  it('pins every release-versioned package to the release whose tree is built', () => {
    const oldPlan = planProbePackages('0.3.0-rc.4', inputs)
    const newPlan = planProbePackages('0.3.0-rc.5', inputs)
    for (const name of oldPlan.versioned) {
      assert.equal(oldPlan.packages.get(name), '0.3.0-rc.4', `${name} follows the old release`)
      assert.equal(newPlan.packages.get(name), '0.3.0-rc.5', `${name} follows the new release`)
    }
    for (const name of [
      '@deepseek-ai/cordis-plugin-group',
      '@deepseek-ai/cordis-plugin-include',
      '@deepseek-ai/cordis-plugin-loader',
    ]) {
      assert.equal(oldPlan.packages.get(name), '1.2.1', `${name} keeps its fixed version in the old tree`)
      assert.equal(newPlan.packages.get(name), '1.2.1', `${name} keeps its fixed version in the new tree`)
      assert.equal(oldPlan.versioned.includes(name), false, `${name} is not treated as release-versioned`)
    }
    assert.equal(oldPlan.packages.get('@deepseek-ai/dsh-anonymous-user-id'), '0.3.0-rc.4')
    assert.equal(newPlan.packages.get('@deepseek-ai/dsh-anonymous-user-id'), '0.3.0-rc.5')
  })

  it('drops packages confirmed absent from the previous release and keeps fixed pins', () => {
    const oldPlan = planProbePackages('0.3.0-rc.4', inputs)
    const resolved = resolveOldProbePackages(oldPlan, '0.3.0-rc.4', name => (
      name === '@deepseek-ai/dsh-api-terminal-controller'
        ? { state: 'absent' }
        : { state: 'published', version: '0.3.0-rc.4' }
    ))
    assert.equal(resolved.packages.has('@deepseek-ai/dsh-api-terminal-controller'), false)
    assert.equal(resolved.packages.get('@deepseek-ai/dsh-session'), '0.3.0-rc.4')
    assert.equal(resolved.packages.get('@deepseek-ai/cordis-plugin-group'), '1.2.1')
    assert.deepEqual(resolved.absent, ['@deepseek-ai/dsh-api-terminal-controller'])
    assert.deepEqual(resolved.unknown, [])
  })

  it('stops the comparison when a previous-release answer cannot be verified', () => {
    const oldPlan = planProbePackages('0.3.0-rc.4', inputs)
    const resolved = resolveOldProbePackages(oldPlan, '0.3.0-rc.4', name => (
      name === '@deepseek-ai/dsh-agent'
        ? { state: 'unknown', failure: 'registry unavailable' }
        : { state: 'published', version: '0.3.0-rc.4' }
    ))
    assert.equal(resolved.packages.has('@deepseek-ai/dsh-agent'), false)
    assert.equal(resolved.absent.length, 0)
    assert.deepEqual(resolved.unknown, ['@deepseek-ai/dsh-agent: registry unavailable'])
  })

  it('flags a target-version package installed into the previous-release tree', () => {
    const installed = {
      '@deepseek-ai/dsh-session': 'old/session',
      '@deepseek-ai/dsh-agent': 'old/agent',
      '@deepseek-ai/cordis-plugin-group': 'old/cordis',
    }
    const names = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-api-gateway']
    /** @type {Record<string, string>} */
    const versions = {
      'old/session': '0.3.0-rc.5',
      'old/agent': '0.3.0-rc.4',
      'old/cordis': '1.2.1',
    }
    assert.deepEqual(
      mixedProbeVersions(installed, names, '0.3.0-rc.4', directory => versions[directory]),
      ['@deepseek-ai/dsh-session@0.3.0-rc.5'],
    )
    versions['old/session'] = '0.3.0-rc.4'
    assert.deepEqual(
      mixedProbeVersions(installed, names, '0.3.0-rc.4', directory => versions[directory]),
      [],
      'a tree whose present versioned packages all match passes; an absent package is simply not compared',
    )
  })
})

describe('manifest pins', () => {
  it('rewrites DSH devDependencies and preserves formatting', () => {
    const text = [
      '{',
      '  "devDependencies": {',
      '    "@deepseek-ai/dsh-a": "1.0.0",',
      '    "@deepseek-ai/dsh-b": "1.0.0",',
      '    "@deepseek-ai/cordis": "4.2.0",',
      '    "typescript": "^5.9.3"',
      '  }',
      '}',
      '',
    ].join('\n')
    const result = planManifestRewrite(text, '1.0.0', '2.0.0')
    assert.deepEqual(result.problems, [])
    assert.equal(result.changed, 2)
    assert.match(result.text, /"@deepseek-ai\/dsh-a": "2\.0\.0"/u)
    assert.match(result.text, /"@deepseek-ai\/cordis": "4\.2\.0"/u)
  })

  it('reports a DSH devDependency at another version', () => {
    const result = planManifestRewrite('{"devDependencies":{"@deepseek-ai/dsh-a":"0.9.0"}}', '1.0.0', '2.0.0')
    assert.ok(result.problems.some(problem => problem.includes('0.9.0')))
  })
})

describe('declared baseline rewrites', () => {
  it('rewrites the site table, workspace pins and three manifests together', () => {
    const files = {
      '.github/workflows/ci.yml': 'env:\n  DSH_TARGET: 1.0.0\njobs: {}\n',
      'packages/installer/src/options.ts': "let dshVersion = '1.0.0'\n--dsh-version @deepseek-ai/dsh version (default: 1.0.0)\n",
      'packages/local-plugin/src/remote/provisioner.ts': "const FALLBACK_REMOTE_DSH_VERSION = '1.0.0'\n",
      'scripts/dev/capture-stock-shapes.mjs': "const DEFAULT_VERSION = '1.0.0'\n",
      'scripts/dev/provision-host-agent.mjs': "dshVersion: process.env.WP_PROVISION_DSH ?? '1.0.0',\n",
      'packages/local-plugin/src/remote/surface-manifest.ts':
        ' * The Agent-addressed Remote namespaces a DSH `1.0.0` host exposes.\n',
      'README.md': '| [DSH](https://github.com/deepseek-ai/deepseek-harness) | '
        + '[**1.0.0**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0) (tested) |\n',
      'README.zh.md': '| [DSH](https://github.com/deepseek-ai/deepseek-harness) | '
        + '[**1.0.0**](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0)（已测试） |\n',
      'packages/local-plugin/README.md': '[`1.0.0`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0)\n'
        + 'supports the DSH 0.3 line (`1.0.0` tested, range `>=0.3.0-rc.1 <0.4.0-0`)\n',
      'SECURITY.md': '[`1.0.0`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0)\n',
      'CONTRIBUTING.md': '[`1.0.0`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0)\n'
        + 'CI runs against `DSH_TARGET` (`1.0.0`), re-pinning.\n',
      'RELEASING.md': '[`1.0.0`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v1.0.0); other\n',
      'pnpm-workspace.yaml': WORKSPACE.replaceAll('1.0.0', '1.0.0'),
      'package.json': '{"devDependencies":{"@deepseek-ai/dsh-a":"1.0.0","@deepseek-ai/cordis":"4.2.0"}}',
      'packages/local-plugin/package.json': '{"devDependencies":{"@deepseek-ai/dsh-a":"1.0.0"}}',
      'packages/remote-agent/package.json': '{"devDependencies":{"@deepseek-ai/dsh-a":"1.0.0"}}',
      'CHANGELOG.md': '## 1.0.0\n- old text\n',
    }
    const { files: rewritten, problems } = planDeclaredRewrites({
      oldVersion: '1.0.0',
      newVersion: '2.0.0',
      read: path => files[/** @type {keyof typeof files} */ (path.replaceAll('\\', '/'))],
    })
    assert.deepEqual(problems, [])
    assert.equal(rewritten['CHANGELOG.md'], undefined)
    assert.match(rewritten['README.md'] ?? '', /\*\*2\.0\.0\*\*/u)
    assert.match(rewritten['pnpm-workspace.yaml'] ?? '', /'@deepseek-ai\/cordis': 4\.2\.0/u)
    assert.equal(rewritten['packages/local-plugin/README.md'], files['packages/local-plugin/README.md'].replaceAll('1.0.0', '2.0.0'))
  })
})

describe('lockfile verification', () => {
  it('accepts a lockfile carrying only the new target', () => {
    assert.deepEqual(lockfileProblems('version: 2.0.0\n', '1.0.0', '2.0.0'), [])
  })

  it('refuses an old occurrence or a missing new one', () => {
    assert.match(lockfileProblems('version: 1.0.0\n', '1.0.0', '2.0.0')[0] ?? '', /no occurrence/u)
    assert.match(lockfileProblems('version: 2.0.0\n1.0.0\n', '1.0.0', '2.0.0')[0] ?? '', /still has/u)
  })
})

describe('ranges and versions', () => {
  it('orders prereleases and releases', () => {
    assert.ok(compareVersions('0.3.0-rc.2', '0.3.0') < 0)
    assert.ok(compareVersions('0.3.0-rc.2', '0.3.0-rc.10') < 0)
    assert.equal(compareVersions('0.3.0-rc.2', '0.3.0-rc.2'), 0)
  })

  it('decides the single line range shape and refuses unsupported shapes', () => {
    assert.deepEqual(rangeAdmits('>=0.3.0-rc.1 <0.4.0-0', '0.3.0-rc.2'), { supported: true, admitted: true })
    assert.deepEqual(rangeAdmits('>=0.3.0-rc.1 <0.4.0-0', '0.4.0-rc.1'), { supported: true, admitted: false })
    assert.deepEqual(rangeAdmits('^0.3.0', '0.3.0'), { supported: false, admitted: false })
  })

  it('counts exact versions only', () => {
    assert.equal(countVersionOccurrences('1.2.3 1.2.30 1.2.3-rc.1', '1.2.3'), 1)
    assert.equal(countVersionOccurrences('1.2.3-rc.1 1.2.3-rc.10', '1.2.3-rc.1'), 1)
  })
})

describe('DSH copy and terminal face', () => {
  const locales = [
    'export const zh = {',
    "  'delete.desc': '将把“{name}”从工作区列表中移除。其会话将显示在“未分组”下。',",
    '}',
    'export const en = {',
    "  'delete.desc': 'This removes “{name}” from the list. Its sessions will appear under Ungrouped.',",
    '}',
  ].join('\n')

  it('extracts en and zh delete.desc', () => {
    assert.equal(extractDeleteDesc(locales, 'zh'), '将把“{name}”从工作区列表中移除。其会话将显示在“未分组”下。')
    assert.match(extractDeleteDesc(locales, 'en') ?? '', /Its sessions will appear under Ungrouped\./u)
  })

  it('reports a changed claim or quote style', () => {
    const copy = {
      en: { claim: 'Its sessions will appear under Ungrouped.' },
      zh: { claim: '其会话将显示在“未分组”下。' },
    }
    assert.deepEqual(copyProblems(copy, {
      en: extractDeleteDesc(locales, 'en'),
      zh: extractDeleteDesc(locales, 'zh'),
    }), [])
    const changed = 'Its sessions go elsewhere.'
    assert.ok(copyProblems(copy, { ...{ zh: copy.zh.claim }, en: changed }).some(problem => problem.includes('no longer contains')) ||
      copyProblems(copy, { zh: copy.zh.claim, en: changed }).length > 0)
  })

  it('parses DSH_COPY from the client source', () => {
    const source = [
      'export const DSH_COPY = {',
      "  en: { claim: 'Its sessions will appear under Ungrouped.', replacement: 'archived' },",
      "  zh: { claim: '其会话将显示在“未分组”下。', replacement: '归档' },",
      '} as const',
    ].join('\n')
    const copy = parseDshCopy(source)
    assert.equal(copy.en?.claim, 'Its sessions will appear under Ungrouped.')
    assert.equal(copy.zh?.replacement, '归档')
  })

  it('reads the terminal face and reports unpatched methods', () => {
    const face = [
      '{ "key": "terminalController", "members": [',
      '  { "kind": "method", "name": "environment" },',
      '  { "kind": "method", "name": "newMethod" }',
      '], "types": [',
    ].join('\n')
    assert.deepEqual(terminalFaceMethods(face), ['environment', 'newMethod'])
    assert.deepEqual(unpatchedTerminalMethods(terminalFaceMethods(face), ['environment']), ['newMethod'])
  })

  it('reads PATCHED_TERMINAL_METHODS from the adapter source', () => {
    const source = "export const PATCHED_TERMINAL_METHODS = [\n  'environment',\n  'close',\n] as const"
    assert.deepEqual(patchedTerminalMethods(source), ['environment', 'close'])
  })
})

describe('stock shapes', () => {
  const contract = [
    'export const REQUIRED_A_METHODS = [\'one\', \'two\'] as const',
    'export const A_SIGNATURES: Readonly<Record<string, StockMethodSignature>> = {',
    '  one: { arity: 2, returnsPromise: true },',
    '}',
  ].join('\n')

  it('parses signature tables and required lists', () => {
    const tables = parseSignatureTables(contract)
    assert.deepEqual(tables.A_SIGNATURES, { one: { arity: 2, returnsPromise: true } })
    assert.deepEqual(parseRequiredMethods(contract), { REQUIRED_A_METHODS: ['one', 'two'] })
  })

  it('reports mismatches and uncovered required methods', () => {
    assert.deepEqual(shapeMismatches(
      { one: { arity: 2, returnsPromise: true } },
      { one: { arity: 3, returnsPromise: true } },
    ), ['one: arity 3, declared 2'])
    assert.deepEqual(shapeUncoveredRequired(parseRequiredMethods(contract), parseSignatureTables(contract)), [
      { constant: 'REQUIRED_A_METHODS', methods: ['two'] },
    ])
  })
})

describe('lib comparison', () => {
  it('names differing and missing packages', () => {
    const root = mkdtempSync(join(tmpdir(), 'dshwp-libs-'))
    try {
      for (const [side, body] of /** @type {const} */ ([['old', 'same'], ['new', 'same']])) {
        mkdirSync(join(root, side, 'node_modules', '@deepseek-ai', 'pkg-same', 'lib'), { recursive: true })
        writeFileSync(join(root, side, 'node_modules', '@deepseek-ai', 'pkg-same', 'lib', 'index.js'), body)
      }
      mkdirSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg-changed', 'lib'), { recursive: true })
      writeFileSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg-changed', 'lib', 'index.js'), 'old')
      mkdirSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg-changed', 'lib'), { recursive: true })
      writeFileSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg-changed', 'lib', 'index.js'), 'new')
      mkdirSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg-gone', 'lib'), { recursive: true })
      writeFileSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg-gone', 'lib', 'index.js'), 'gone')
      mkdirSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg-added', 'lib'), { recursive: true })
      writeFileSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg-added', 'lib', 'index.js'), 'added')
      const result = compareLibs(join(root, 'old'), join(root, 'new'))
      assert.equal(result.compared, 3)
      assert.deepEqual(result.differing, ['pkg-changed'])
      assert.deepEqual(result.missingInNew, ['pkg-gone'])
      assert.deepEqual(result.missingInOld, ['pkg-added'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses a package scope directory or empty root instead of reporting no differences', () => {
    const root = mkdtempSync(join(tmpdir(), 'dshwp-libs-empty-'))
    try {
      mkdirSync(join(root, 'scope', '@deepseek-ai', 'pkg', 'lib'), { recursive: true })
      mkdirSync(join(root, 'empty'), { recursive: true })
      assert.throws(() => compareLibs(join(root, 'scope'), join(root, 'empty')), /node_modules/u)
      assert.throws(() => compareLibs(join(root, 'scope', '@deepseek-ai'), join(root, 'scope', '@deepseek-ai')), /node_modules/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reports files in a stable path order', () => {
    const root = mkdtempSync(join(tmpdir(), 'dshwp-libs-order-'))
    try {
      mkdirSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg', 'lib'), { recursive: true })
      mkdirSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg', 'lib'), { recursive: true })
      writeFileSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg', 'lib', 'b.js'), '1')
      writeFileSync(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg', 'lib', 'a.js'), '1')
      writeFileSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg', 'lib', 'b.js'), '1')
      writeFileSync(join(root, 'new', 'node_modules', '@deepseek-ai', 'pkg', 'lib', 'a.js'), '1')
      assert.deepEqual(
        Object.keys(hashTree(join(root, 'old', 'node_modules', '@deepseek-ai', 'pkg', 'lib'))),
        ['a.js', 'b.js'],
      )
      const result = compareLibs(join(root, 'old'), join(root, 'new'))
      assert.equal(result.compared, 1)
      assert.deepEqual(result.differing, [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
