/**
 * Correct the native workspace-delete description for mirrored workspaces.
 *
 * DSH owns the delete modal and its copy. Two facts about that, both verified against
 * the shipped package rather than assumed:
 *
 * 1. The sentence is the locale value `delete.desc` in
 *    `@deepseek-ai/dsh-client-ui-workspace`, and it is **not** in a file a plugin can
 *    override — that package's `locale/*.json` carries only `{"meta":…}`.
 * 2. `locale.register()` cannot replace it either. In
 *    `@deepseek-ai/dsh-client-locale/src/client/index.ts` the method throws
 *    ``locale namespace "<ns>" already has locale "<locale>"`` when the namespace
 *    already holds that locale, and its disposer only removes entries it registered
 *    itself. So there is no supported way to substitute the string.
 *
 * That leaves one mechanism: correct the rendered text while the modal is open. This
 * module is a rewriting of that mechanism, and what changed is how little of DSH it
 * assumes — see `DSH_COPY` for the exact assumptions and `adapting-to-dsh-releases.md`
 * for the checklist that keeps them honest across an upgrade.
 *
 * @module dsh-waypoint/client/workspace-delete-copy
 */

import type { HostsApi } from './api.ts'

/**
 * Every fragment of DSH's copy this module recognises, in one place.
 *
 * Deliberately **not** whole sentences. Matching the entire `delete.desc` value would
 * break the feature on a change to any punctuation anywhere in the paragraph — the
 * period, the quotation marks DSH wraps `{name}` in, or a rewording of the first
 * clause — none of which affects the claim being corrected. Each entry below is the
 * smallest span that is specific to "sessions go to Ungrouped": the sentence a
 * mirrored workspace must not keep.
 *
 * `zh` is the value from DSH's own `locales.ts`, not a translation of the English: an
 * approximation would silently stop matching.
 */
export const DSH_COPY = {
  /**
   * `delete.desc` → "… Its sessions will appear under Ungrouped."
   *
   * The claim includes the leading "Its sessions" because the replacement is a whole
   * sentence: matching only "will appear under Ungrouped" left that subject in place
   * and produced "Its sessions Its sessions will be archived…". The span recorded here
   * and the text substituted for it must describe the same grammatical unit — that is
   * the rule this table exists to make visible.
   */
  en: {
    /** What the modal says for a local workspace. */
    claim: 'Its sessions will appear under Ungrouped.',
    /** The replacement, one whole sentence for one whole sentence. */
    replacement: 'Its sessions will be archived locally; re-add the workspace to restore them.',
  },
  /** `delete.desc` → "…其会话将显示在“未分组”下。" */
  zh: {
    claim: '其会话将显示在“未分组”下。',
    replacement: '其会话会在本地归档；重新添加工作区后可恢复。',
  },
} as const

/** Which locale's copy a rendered string carries. */
export type DshLocale = keyof typeof DSH_COPY

/**
 * The locale a piece of modal text is written in.
 *
 * Both dictionaries are consulted rather than one being inferred from the other: a
 * user may have switched language after the modal opened, and the rendered node is the
 * only authority on which language is on screen.
 *
 * @param text - one rendered sentence.
 * @returns the locale whose claim appears in it, or undefined.
 */
export function localeOf(text: string): DshLocale | undefined {
  if (text.includes(DSH_COPY.zh.claim)) return 'zh'
  if (text.includes(DSH_COPY.en.claim)) return 'en'
  return undefined
}

/**
 * Rewrite the Ungrouped claim, when the sentence names a mirrored workspace.
 *
 * The name test is what keeps this from touching a local workspace's modal: DSH wraps
 * the name in typographic quotes (`` “{name}” `` / `“{name}”`), and only a title the
 * mirror knows about means the sessions are archived rather than ungrouped.
 *
 * @param text - one rendered sentence.
 * @param titles - titles of the mirrored workspaces.
 * @returns the corrected sentence, or undefined when it should be left alone.
 */
export function rewriteWorkspaceDeleteCopy(text: string, titles: ReadonlySet<string>): string | undefined {
  const locale = localeOf(text)
  if (locale === undefined) return undefined
  const copy = DSH_COPY[locale]
  const named = [...titles].some(title => title !== ''
    && (text.includes(`“${title}”`) || text.includes(`"${title}"`)))
  if (!named) return undefined
  return text.replace(copy.claim, copy.replacement)
}

/** A dialog element plus the text nodes that carry the claim. */
interface ClaimSites {
  /** The sentence's text node(s), so only those are rewritten. */
  readonly nodes: readonly Text[]
}

/**
 * Find the claim inside one dialog.
 *
 * A text walker rather than `dialog.textContent`: rewriting must touch the smallest
 * node that carries the sentence, because React will not re-render it and replacing a
 * parent's text would drop its siblings.
 *
 * @param dialog - an open dialog element.
 * @returns the nodes whose own text carries a claim.
 */
function claimSites(dialog: Element): ClaimSites | undefined {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const value = node.nodeValue
    if (value === null) continue
    if (localeOf(value) !== undefined) nodes.push(node as Text)
  }
  return nodes.length === 0 ? undefined : { nodes }
}

/**
 * Observe DSH's workspace-delete modal and correct the mirrored-workspace copy.
 *
 * The observer is the mechanism, not the assumption: it reacts to nodes rather than to
 * a React render, so it survives DSH re-rendering the modal. What it does assume is
 * narrow and listed in `DSH_COPY` — the two claim fragments and the quoted name.
 *
 * @param api - the subset the title lookup needs.
 * @returns a disposer suitable for `ctx.effect`.
 */
export function installWorkspaceDeleteCopy(api: Pick<HostsApi, 'state'>): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }
  let titles = new Set<string>()
  let refresh: Promise<void> | undefined
  let scheduled = false
  let disposed = false
  /** Dialogs already inspected before the titles were known; one retry each. */
  const awaitedTitles = new WeakSet<Element>()

  const refreshTitles = (): Promise<void> => {
    if (refresh !== undefined) return refresh
    refresh = api.state()
      .then(state => { titles = new Set(state.mirroredWorkspaces.map(workspace => workspace.title)) })
      // Keep the previous titles; a later focus retries. An empty set here would be
      // read as "no workspace is mirrored" and leave the wrong copy on screen.
      .catch(() => {})
      .finally(() => { refresh = undefined })
    return refresh
  }

  const scan = (): void => {
    scheduled = false
    if (disposed) return
    for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
      const sites = claimSites(dialog)
      if (sites === undefined) continue
      const full = dialog.textContent ?? ''
      if (rewriteWorkspaceDeleteCopy(full, titles) === undefined) {
        // Either this names a local workspace — leave it — or the titles have not
        // arrived yet, in which case one refresh and one rescan is enough.
        if (!awaitedTitles.has(dialog)) {
          awaitedTitles.add(dialog)
          void refreshTitles().then(() => { if (!disposed) schedule() })
        }
        continue
      }
      for (const node of sites.nodes) {
        const value = node.nodeValue
        if (value === null) continue
        const locale = localeOf(value)
        if (locale === undefined) continue
        node.nodeValue = value.replace(DSH_COPY[locale].claim, DSH_COPY[locale].replacement)
      }
    }
  }

  const schedule = (): void => {
    if (scheduled || disposed) return
    scheduled = true
    window.setTimeout(scan, 0)
  }

  const observer = new MutationObserver(records => {
    // `characterData` matters because React reuses the text node: a language switch
    // rewrites its value and no node is added.
    if (records.some(record => record.type === 'characterData'
      || record.type === 'childList' && record.addedNodes.length > 0)) schedule()
  })
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  const onFocus = (): void => { void refreshTitles().then(schedule) }
  window.addEventListener('focus', onFocus)
  void refreshTitles().then(schedule)
  return () => {
    disposed = true
    observer.disconnect()
    window.removeEventListener('focus', onFocus)
  }
}
