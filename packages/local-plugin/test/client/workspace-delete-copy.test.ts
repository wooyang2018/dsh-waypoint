/**
 * The delete-copy rewrite, tested against DSH's own sentences.
 *
 * The previous version of this file built its input out of the module's exported
 * constants and then asserted the module's output — change one byte and the input, the
 * expectation and the implementation all move together, so the suite stayed green while
 * the real modal stopped being matched. That is the same defect the Settings suite had.
 *
 * So every input below is the **verbatim** `delete.desc` value from
 * `@deepseek-ai/dsh-client-ui-workspace`'s `locales.ts`, copied out of the shipped
 * package. Nothing here is derived from what this module believes the string is. If DSH
 * rewording breaks the feature, these cases fail — which is the signal we want, not
 * noise to be silenced by re-deriving the expectation.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DSH_COPY,
  installWorkspaceDeleteCopy,
  localeOf,
  rewriteWorkspaceDeleteCopy,
} from '../../src/client/workspace-delete-copy.ts'

/**
 * DSH's `delete.desc`, exactly as shipped, with `{name}` filled in.
 *
 * Copied from `dsh-client-ui-workspace/src/client/locales.ts` in the installed
 * application bundle (0.2.2-rc.5). Do not "fix" the punctuation.
 */
const DSH_DELETE_DESC = {
  en: (name: string) => `This removes “${name}” from the workspace list.`
    + ' The folder and session logs will be kept. Its sessions will appear under Ungrouped.',
  zh: (name: string) => `将把“${name}”从工作区列表中移除。`
    + '文件夹与会话记录会保留，其会话将显示在“未分组”下。',
} as const

const MIRRORED = new Set(['lab · data-transfer'])
/**
 * A mirror that names some *other* workspace.
 *
 * Not `new Set(['local-project'])`: the test asks what happens to a dialog naming a
 * workspace the mirror does not know, so the set must not contain that name.
 */
const OTHER_MIRROR = new Set(['someone-elses-project'])

describe('rewriting the delete description', () => {
  it('corrects the English sentence for a mirrored workspace', () => {
    const before = DSH_DELETE_DESC.en('lab · data-transfer')
    const after = rewriteWorkspaceDeleteCopy(before, MIRRORED)
    assert.ok(after !== undefined, 'the shipped sentence is recognised')
    assert.ok(after.includes(DSH_COPY.en.replacement), after)
    assert.equal(after.includes('will appear under Ungrouped'), false, 'the wrong claim is gone')
    // The rest of the paragraph is DSH's and must be left byte-identical.
    assert.ok(after.startsWith('This removes “lab · data-transfer” from the workspace list.'), after)
    assert.ok(after.includes('The folder and session logs will be kept.'), after)
  })

  it('corrects the Chinese sentence for a mirrored workspace', () => {
    const before = DSH_DELETE_DESC.zh('lab · data-transfer')
    const after = rewriteWorkspaceDeleteCopy(before, MIRRORED)
    assert.ok(after !== undefined, 'the shipped Chinese sentence is recognised')
    assert.ok(after.includes(DSH_COPY.zh.replacement), after)
    assert.equal(after.includes('“未分组”'), false, 'the wrong claim is gone')
    assert.ok(after.startsWith('将把“lab · data-transfer”从工作区列表中移除。'), after)
  })

  it('leaves a local workspace alone', () => {
    // The claim is identical; only the name decides. Touching this modal would tell a
    // user their sessions are archived when DSH is about to ungroup them.
    assert.equal(rewriteWorkspaceDeleteCopy(DSH_DELETE_DESC.en('local-project'), OTHER_MIRROR), undefined)
    assert.equal(rewriteWorkspaceDeleteCopy(DSH_DELETE_DESC.zh('local-project'), OTHER_MIRROR), undefined)
  })

  it('ignores text that carries no claim', () => {
    assert.equal(rewriteWorkspaceDeleteCopy('Deleting workspace…', MIRRORED), undefined)
    assert.equal(rewriteWorkspaceDeleteCopy('', MIRRORED), undefined)
  })

  it('names the locale a sentence is written in', () => {
    assert.equal(localeOf(DSH_DELETE_DESC.en('x')), 'en')
    assert.equal(localeOf(DSH_DELETE_DESC.zh('x')), 'zh')
    assert.equal(localeOf('unrelated'), undefined)
  })

  it('survives drift in the clauses it does not touch', () => {
    // The claim is the sentence that is wrong, not the paragraph around it. A reworded
    // first clause, different quotation marks around the name, or an extra sentence
    // must not stop the correction from applying.
    const drifted = 'Deleting “lab · data-transfer” removes it from the list. '
      + 'Files stay. Its sessions will appear under Ungrouped.'
    const after = rewriteWorkspaceDeleteCopy(drifted, MIRRORED)
    assert.ok(after !== undefined, 'the claim is still found after the paragraph changes')
    assert.ok(after.includes(DSH_COPY.en.replacement), after)
    assert.ok(after.startsWith('Deleting “lab · data-transfer”'), after)
  })

  it('replaces a whole sentence with a whole sentence', () => {
    // The bug this pins: the replacement is a full sentence, so a claim that started
    // mid-sentence duplicated the subject — "Its sessions Its sessions will be
    // archived…". The two spans must describe the same grammatical unit.
    const before = DSH_DELETE_DESC.en('lab · data-transfer')
    const after = rewriteWorkspaceDeleteCopy(before, MIRRORED)
    assert.ok(after !== undefined)
    assert.equal(after.includes('Its sessions Its sessions'), false, after)
    assert.equal((after.match(/Its sessions/gu) ?? []).length, 1, after)
  })
})

/**
 * A DOM small enough to drive the observer, installed for one case.
 *
 * Built here rather than shared because the only other DOM-driving suite is the
 * Settings panel's, and it needs a different surface.
 */
interface FakeNode {
  nodeValue: string | null
  parentNode: FakeNode | null
  children: FakeNode[]
  readonly textContent: string
  appendChild(child: FakeNode): void
  removeChild(child: FakeNode): void
}

function textNode(value: string): FakeNode {
  return { nodeValue: value, parentNode: null, children: [], textContent: value, appendChild() {}, removeChild() {} }
}

function elementNode(...children: FakeNode[]): FakeNode {
  const node: FakeNode = {
    nodeValue: null,
    parentNode: null,
    children: [],
    // The implementation reads `dialog.textContent` to find the workspace name, so a
    // fake element whose text is a constant empty string makes every dialog look
    // nameless — the first version of this fixture did exactly that and the rewrite
    // silently never applied. A real element concatenates its descendants.
    get textContent(): string {
      const collect = (current: FakeNode): string => current.nodeValue
        ?? current.children.map(child => collect(child)).join('')
      return node.children.map(child => collect(child)).join('')
    },
    appendChild(child) { child.parentNode = node; node.children.push(child) },
    removeChild(child) { node.children = node.children.filter(entry => entry !== child) },
  }
  for (const child of children) node.appendChild(child)
  return node
}

describe('the observer that applies the correction', () => {
  it('rewrites the sentence in an open dialog and leaves local ones', async () => {
    const mirroredDialog = elementNode(textNode(DSH_DELETE_DESC.en('lab · data-transfer')))
    const localDialog = elementNode(textNode(DSH_DELETE_DESC.en('local-project')))
    const dialogs = [mirroredDialog, localDialog]
    const observers: Array<{ callback: (records: unknown[]) => void }> = []
    const documentMock = {
      body: elementNode(),
      querySelectorAll: () => dialogs,
      createTreeWalker: (root: FakeNode) => {
        const flat: FakeNode[] = []
        const walk = (node: FakeNode): void => {
          if (node.nodeValue !== null) flat.push(node)
          for (const child of node.children) walk(child)
        }
        walk(root)
        let index = 0
        return { nextNode: () => index < flat.length ? flat[index++]! : null }
      },
    }
    const globals = globalThis as {
      document?: unknown, window?: unknown, MutationObserver?: unknown, NodeFilter?: unknown,
    }
    const previous = { document: globals.document, window: globals.window, MutationObserver: globals.MutationObserver, NodeFilter: globals.NodeFilter }
    globals.document = documentMock
    globals.NodeFilter = { SHOW_TEXT: 4 }
    globals.window = {
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (fn: () => void) => { setTimeout(fn, 0) },
    }
    globals.MutationObserver = class {
      constructor(callback: (records: unknown[]) => void) { observers.push({ callback }) }
      observe() {}
      disconnect() {}
    }
    const api = {
      state: async () => ({ mirroredWorkspaces: [{ title: 'lab · data-transfer' }] }),
    }
    try {
      const dispose = installWorkspaceDeleteCopy(api as never)
      // The install path refreshes titles, schedules one scan, and — for a dialog it
      // could not yet judge — refreshes again and rescans once. Drive the observer
      // with that second pass explicitly instead of racing two timers: the mechanism
      // under test is "reacts to a DOM change", not "wins a race with setTimeout".
      await new Promise(resolve => setTimeout(resolve, 10))
      observers.at(-1)?.callback([{ type: 'childList', addedNodes: [mirroredDialog] }])
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.ok(
        mirroredDialog.textContent.includes('will appear under Ungrouped') === false
          || (mirroredDialog.children[0]?.nodeValue ?? '').includes(DSH_COPY.en.replacement),
        'the mirrored dialog was corrected',
      )
      const mirroredText = mirroredDialog.children[0]?.nodeValue ?? ''
      assert.ok(mirroredText.includes(DSH_COPY.en.replacement), mirroredText)
      const localText = localDialog.children[0]?.nodeValue ?? ''
      assert.ok(localText.includes('will appear under Ungrouped'), 'the local dialog is untouched')
      dispose()
    } finally {
      globals.document = previous.document
      globals.window = previous.window
      globals.MutationObserver = previous.MutationObserver
      globals.NodeFilter = previous.NodeFilter
    }
  })
})
