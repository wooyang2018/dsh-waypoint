/**
 * A mutable fake DOM, for suites whose subject builds its own nodes.
 *
 * `workspace-add.ts` constructs the workspace dialog and the folder browser with
 * `document.createElement` rather than React, so the bundle loader used by
 * `client-workspace-loading`/`discovery-panel` cannot reach it: `lib/client.js`
 * exposes only `apply` and `inject`, and the dialog is a DOM tree, not a
 * component. The established answer in this repository is a hand-written fake
 * `document` (`test/node/client-workspace-loading.test.ts`), but that one is a
 * fixed literal: it can say "an element was appended" and nothing more.
 *
 * This is the same idea extended into a small factory — nodes that keep their
 * children, attributes and listeners, and a `dispatch` that walks the tree the
 * way a browser's bubbling does. It is deliberately not jsdom: the repository
 * has no DOM dependency, and adding one to test 200 lines of `createElement`
 * would trade a readable 200-line double for an unreadable dependency. Nothing
 * here implements layout, CSS, or parsing.
 *
 * @module test/client/fake-dom
 */

/** One listener a node carries, with the phase it was registered for. */
interface Listener {
  readonly type: string
  readonly callback: (event: unknown) => void
  readonly capture: boolean
}

/** An event as a case hands it to {@link FakeNode.dispatch}. */
export interface FakeEvent {
  readonly type: string
  /** The node the gesture started at; defaults to the node dispatched on. */
  readonly target?: FakeNode
  readonly key?: string
  readonly [key: string]: unknown
}

/** The result of one dispatch, so a case can assert on default prevention. */
export interface DispatchResult {
  prevented: boolean
  stopped: boolean
  /** Every node the event reached, outermost last. */
  readonly path: readonly FakeNode[]
}

/**
 * One fake element.
 *
 * `children` is the source of truth for `append`/`remove`/`replaceChildren`, and
 * `parent` is maintained alongside it so a dispatch can walk upwards.
 */
export class FakeNode {
  readonly tagName: string
  readonly children: FakeNode[] = []
  parent: FakeNode | null = null
  readonly attributes = new Map<string, string>()
  readonly listeners: Listener[] = []
  /** Text content, as the browser's `textContent` setter would leave it. */
  textContent = ''
  /** `innerHTML`, kept verbatim so a case can assert on the icon markup. */
  innerHTML = ''
  /**
   * Inline style as the small CSSStyleDeclaration surface browser adapters use.
   * Existing cases still read `style.left`/`style.display` directly; the methods
   * share the same symbol-keyed backing fields so both views stay in sync.
   */
  /** Inline CSSStyleDeclaration such as `display` alongside the typed methods. */
  style: Record<string, string> & { cssText?: string } = (() => {
    const values = new Map<string, { value: string; priority: string }>()
    const api: Record<string, unknown> = {
      getPropertyValue: (name: string): string => values.get(name)?.value ?? '',
      getPropertyPriority: (name: string): string => values.get(name)?.priority ?? '',
      removeProperty: (name: string): string => {
        const previous = values.get(name)?.value ?? ''
        values.delete(name)
        Reflect.deleteProperty(api, name)
        return previous
      },
    }
    api.setProperty = (name: string, value: string, priority = ''): void => {
      values.set(name, { value, priority })
      Reflect.set(api, name, value)
    }
    return api as Record<string, string> & { cssText?: string }
  })()
  /** Input value; only `input` nodes use it. */
  value = ''
  disabled = false
  type = ''
  id = ''
  className = ''
  spellcheck = true
  autocomplete = ''
  placeholder = ''
  htmlFor = ''
  dataset: Record<string, string> = {}
  /** Whether this node has focus; set by {@link focus}, read by a case. */
  focused = false

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  /**
   * Record focus.
   *
   * The dialog calls `nameInput.focus()` when it opens, and the folder browser
   * relies on the browser's own focus ring; neither is observable here beyond
   * "the code reached this call", which is what a case asserts.
   */
  focus(): void { this.focused = true }

  /** Blur; the other half of the `focus()` contract. */
  blur(): void { this.focused = false }

  /**
   * A fixed box, positioned by the node's own `style`.
   *
   * The destination menu is placed from this box, so a case that asserts on the
   * placement needs it to answer something deterministic rather than throw.
   */
  getBoundingClientRect(): { top: number; left: number; right: number; bottom: number; width: number; height: number } {
    const top = Number.parseFloat(String(this.style.top ?? '0')) || 0
    const left = Number.parseFloat(String(this.style.left ?? '0')) || 0
    return { top, left, right: left + 120, bottom: top + 24, width: 120, height: 24 }
  }

  /** Rendered size, read by the menu's placement; zero unless a case says otherwise. */
  get offsetWidth(): number { return 220 }

  /** Rendered height, read by the menu's placement. */
  get offsetHeight(): number { return 120 }

  /** `classList.add` for the two classes the dialog toggles. */
  classList = {
    add: (name: string): void => {
      const parts = this.className.split(/\s+/u).filter(Boolean)
      if (!parts.includes(name)) parts.push(name)
      this.className = parts.join(' ')
    },
    remove: (name: string): void => {
      this.className = this.className.split(/\s+/u).filter(part => part !== name).join(' ')
    },
    contains: (name: string): boolean => this.className.split(/\s+/u).includes(name),
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }

  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }

  /** Append one or more children, detaching each from its previous parent. */
  append(...nodes: FakeNode[]): void {
    for (const node of nodes) {
      if (node.parent !== null) node.parent.removeChild(node)
      node.parent = this
      this.children.push(node)
    }
  }

  /** Insert before another child; `null` reference appends. */
  insertBefore(node: FakeNode, reference: FakeNode | null): void {
    if (reference === null) { this.append(node); return }
    const index = this.children.indexOf(reference)
    if (index === -1) { this.append(node); return }
    if (node.parent !== null) node.parent.removeChild(node)
    node.parent = this
    this.children.splice(index, 0, node)
  }

  /** Detach one child. */
  removeChild(node: FakeNode): void {
    const index = this.children.indexOf(node)
    if (index === -1) return
    this.children.splice(index, 1)
    node.parent = null
  }

  /** Detach this node from its parent, as the dialog's `close()` does. */
  remove(): void { this.parent?.removeChild(this) }

  /** Replace every child; `list.replaceChildren()` is how the browser redraws. */
  replaceChildren(...nodes: FakeNode[]): void {
    for (const child of [...this.children]) child.parent = null
    this.children.length = 0
    for (const node of nodes) this.append(node)
  }

  /** Add one listener; the capture flag decides whether it fires first. */
  addEventListener(type: string, callback: (event: unknown) => void, capture = false): void {
    this.listeners.push({ type, callback, capture })
  }

  /** Remove one listener by identity. */
  removeEventListener(type: string, callback: (event: unknown) => void, capture = false): void {
    const index = this.listeners.findIndex(entry =>
      entry.type === type && entry.callback === callback && entry.capture === capture)
    if (index !== -1) this.listeners.splice(index, 1)
  }

  /** Every descendant matching a tag, depth first — a stand-in for `querySelectorAll`. */
  querySelectorAll(selector: string): FakeNode[] {
    const wanted = selector.toUpperCase()
    const found: FakeNode[] = []
    const walk = (node: FakeNode): void => {
      for (const child of node.children) {
        // Attribute predicates such as `[data-row-key]` are the other selector shape
        // the DOM adapters use; tag selectors keep their existing uppercase rules.
        const attribute = /^\[([^=\]]+)\]$/u.exec(selector)
        if (attribute !== null) {
          if (child.getAttribute(attribute[1] as string) !== null) found.push(child)
        } else if (/^[A-Za-z][\w-]*$/u.test(selector)) {
          if (child.tagName === wanted) found.push(child)
        } else {
          throw new Error(`fake-dom: unsupported selector ${selector}`)
        }
        walk(child)
      }
    }
    walk(this)
    return found
  }

  /** The first descendant matching a tag. */
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  /** Children of this node matching a predicate, recursively. */
  findAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const found: FakeNode[] = []
    const walk = (node: FakeNode): void => {
      for (const child of node.children) {
        if (predicate(child)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  /** Text of this node and its subtree, joined the way `textContent` reads. */
  get fullText(): string {
    const own = this.textContent
    return [own, ...this.children.map(child => child.fullText)].filter(Boolean).join(' ')
  }

  /**
   * Dispatch one event at this node, bubbling up through its ancestors.
   *
   * Capture listeners fire on the way down and bubble listeners on the way up,
   * which is what `workspace-add.ts` relies on for its outside-click guard: an
   * overlay listener registered with `capture: true` must see the event before
   * the button that was clicked runs.
   */
  dispatch(event: FakeEvent): DispatchResult {
    const target = event.target ?? this
    // Path from target up to the root, so capture can run in reverse.
    const ancestors: FakeNode[] = []
    for (let current: FakeNode | null = target; current !== null; current = current.parent) {
      ancestors.push(current)
    }
    const state = { prevented: false, stopped: false }
    const wrapped = {
      ...event,
      target,
      currentTarget: target,
      preventDefault() { state.prevented = true },
      stopPropagation() { state.stopped = true },
      stopImmediatePropagation() { state.stopped = true },
    }
    for (const node of [...ancestors].reverse()) {
      for (const listener of [...node.listeners]) {
        if (listener.type !== event.type || !listener.capture) continue
        listener.callback({ ...wrapped, currentTarget: node })
      }
    }
    for (const node of ancestors) {
      for (const listener of [...node.listeners]) {
        if (listener.type !== event.type || listener.capture) continue
        listener.callback({ ...wrapped, currentTarget: node })
      }
      if (state.stopped) break
    }
    return { ...state, path: ancestors }
  }
}

/** The `document`/`window` pair one dialog run installs. */
export interface FakeDom {
  readonly document: {
    body: FakeNode
    head: FakeNode
    createElement: (tag: string) => FakeNode
    getElementById: (id: string) => FakeNode | null
    addEventListener: (type: string, callback: (event: unknown) => void, capture?: boolean) => void
    removeEventListener: (type: string, callback: (event: unknown) => void, capture?: boolean) => void
    /** Dispatch at a node, or at the body when called with no target. */
    dispatch: (event: FakeEvent & { target?: FakeNode }) => DispatchResult
  }
  readonly window: {
    innerWidth: number
    innerHeight: number
    setTimeout: (callback: () => void, ms?: number) => number
    clearTimeout: (handle: number) => void
    addEventListener: (type: string, callback: (event: unknown) => void, capture?: boolean) => void
    removeEventListener: (type: string, callback: (event: unknown) => void, capture?: boolean) => void
    /** Dispatch at a node, or at the document body when no target is given. */
    dispatch: (event: FakeEvent & { target?: FakeNode }) => DispatchResult
    /** The listeners registered directly on the window, for teardown assertions. */
    readonly listeners: readonly Listener[]
  }
  /** The stylesheet node the dialog appended, if it appended one. */
  findStyle(): FakeNode | undefined
  /** Every overlay currently attached to the body, outermost first. */
  overlays(): FakeNode[]
}

/**
 * Install a fake `document`/`window` on `globalThis`.
 *
 * The returned object carries both globals and the two dispatch helpers; call
 * {@link uninstallFakeDom} with the original values a suite captured so a
 * failure cannot leak a fake instrument into the next file.
 *
 * @returns the fake globals.
 */
export function installFakeDom(): FakeDom {
  const body = new FakeNode('body')
  const head = new FakeNode('head')
  const byTag = body
  // `document` itself is an event target: the dialog registers a document-level
  // keydown so Escape works regardless of where focus sits.
  const documentListeners: Listener[] = []
  const windowListeners: Listener[] = []
  /** Promises the browser would resolve later; none of these cases needs one. */
  const timers = new Map<number, () => void>()
  let nextTimer = 1

  const doc = {
    body,
    head,
    createElement: (tag: string): FakeNode => new FakeNode(tag),
    // Both roots, because the dialog's stylesheet lives in `head` while every
    // control it looks up by id lives in `body`.
    getElementById: (id: string): FakeNode | null =>
      [...head.findAll(node => node.id === id), ...byTag.findAll(node => node.id === id)][0] ?? null,
    addEventListener: (type: string, callback: (event: unknown) => void, capture = false): void => {
      documentListeners.push({ type, callback, capture })
    },
    removeEventListener: (type: string, callback: (event: unknown) => void, capture = false): void => {
      const index = documentListeners.findIndex(entry =>
        entry.type === type && entry.callback === callback && entry.capture === capture)
      if (index !== -1) documentListeners.splice(index, 1)
    },
    dispatch: (event: FakeEvent & { target?: FakeNode }): DispatchResult => {
      const target = event.target ?? body
      const result = target.dispatch(event)
      for (const listener of [...documentListeners]) {
        if (listener.type !== event.type) continue
        listener.callback({ ...event, target, preventDefault() {}, stopPropagation() {} })
      }
      return result
    },
    /** The listener count, so a case can assert `close()` removed its handles. */
    listeners: documentListeners,
  }
  const win = {
    innerWidth: 1_280,
    innerHeight: 800,
    setTimeout: (callback: () => void): number => {
      const handle = nextTimer
      nextTimer += 1
      timers.set(handle, callback)
      return handle
    },
    clearTimeout: (handle: number): void => { timers.delete(handle) },
    addEventListener: (type: string, callback: (event: unknown) => void, capture = false): void => {
      windowListeners.push({ type, callback, capture })
    },
    removeEventListener: (type: string, callback: (event: unknown) => void, capture = false): void => {
      const index = windowListeners.findIndex(entry =>
        entry.type === type && entry.callback === callback && entry.capture === capture)
      if (index !== -1) windowListeners.splice(index, 1)
    },
    dispatch: (event: FakeEvent & { target?: FakeNode }): DispatchResult => {
      const target = event.target ?? body
      const result = target.dispatch(event)
      for (const listener of [...windowListeners]) {
        if (listener.type !== event.type) continue
        listener.callback({ ...event, target, preventDefault() {}, stopPropagation() {} })
      }
      return result
    },
    /** Pending timers by handle, for the input-filter case. */
    timers,
    /** The listener count, so a case can assert `close()` removed its handles. */
    listeners: windowListeners,
  }

  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  Object.defineProperty(globalThis, 'HTMLStyleElement', { value: FakeNode, configurable: true })
  Object.defineProperty(globalThis, 'Element', { value: FakeNode, configurable: true })
  Object.defineProperty(globalThis, 'Node', { value: FakeNode, configurable: true })

  return {
    document: doc as unknown as FakeDom['document'],
    window: win as unknown as FakeDom['window'],
    findStyle: () => head.findAll(node => node.tagName === 'STYLE' && node.id === 'dshwp-workspace-add-style')[0],
    overlays: () => body.children.filter(node => node.className.endsWith('-overlay')),
  }
}

/** Restore the globals a suite captured before {@link installFakeDom}. */
export function uninstallFakeDom(original: {
  readonly document?: unknown
  readonly window?: unknown
  readonly HTMLStyleElement?: unknown
  readonly Element?: unknown
  readonly Node?: unknown
}): void {
  for (const [name, value] of Object.entries(original)) {
    Object.defineProperty(globalThis, name, { value, configurable: true })
  }
}
