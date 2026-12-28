/**
 * Merge a mirrored Session's remote models into the shared model catalog.
 *
 * Every model selector in the client — the native composer seat and any skin
 * that renders its own menu — reads the same per-Session directory:
 *
 * ```
 * ctx.remote.session.modelCatalog()          Host catalog (local providers only)
 *   → ModelCatalogDirectory.store
 *     → ModelDirectory.store.groups          read by every selector
 * ```
 *
 * A skin that replaces the native seat therefore ignores contributions made
 * through slot registration, because it never renders those slots. Injecting at
 * the directory instead reaches both renderers, and is the only seam that does.
 *
 * Two things have to move together: the offered `groups`, and the commit path.
 * The directory commits a pick by naming a row's `provider` — which is the
 * `remote:` alias this module minted, not an id the host could resolve — so a
 * remote row is decoded here and committed through `host/session/model`. That route
 * and the Host's own `sessionController.selectModel` converge on one operation
 * (`RemoteMirrorService.installSelection`), which decides whether the pick is only
 * recorded (a draft) or also forwarded (a materialized Session); this module's
 * remaining job is the alias and the label.
 *
 * Why the label needs care: the selector derives its trigger label by matching
 * `current` against the offered rows, so forwarding a pick without recording it in
 * the directory's `current` leaves the trigger reading "select a model" after the
 * remote accepted the choice.
 *
 * @module dsh-waypoint/model-catalog-merge
 */

import type { Context } from '@deepseek-ai/cordis'
import { RemoteUiError, type HostsApi } from './api.ts'
import { formatUiText, localizedError } from './errors.ts'
import type { Translate } from './locale.ts'
import type { MirrorTarget } from '../host-api/contract.ts'
import type { ModelCatalogResult, RemoteModel, SelectedModelResult } from '@dsh-waypoint/protocol'

/** Prefix that keeps remote provider ids out of the Host's provider namespace. */
export const REMOTE_PROVIDER_PREFIX = 'remote:'

/** One provider group as the selectors expect it. */
interface ProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly SelectorModel[]
}

/** One model as the selectors expect it. */
interface SelectorModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
    readonly defaultEffort?: string
  }
}

/**
 * The slice of a directory store this module reads and writes.
 *
 * `current` is what the selector matches a row against to decide its label, so a
 * pick has to be recorded here as well as forwarded to the remote. Leaving it
 * alone makes the trigger fall back to "select a model" even though the remote
 * accepted the choice.
 */
export interface DirectoryState {
  readonly current: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
  readonly groups: readonly ProviderGroup[]
  readonly failures: readonly { readonly id: string; readonly name: string; readonly message: string }[]
  readonly error: string | null
  readonly status: string
  /**
   * Whether `groups` owns `current`; the Host's projection field.
   *
   * Replaced here rather than carried along, so a rewritten `current` never
   * leaves the pair disagreeing. Optional because a caller may hand in a
   * snapshot that predates the field.
   */
  readonly routable?: boolean | null
}

/** The slice of a per-Session directory this module wraps. */
interface Directory {
  readonly store: {
    getSnapshot: () => DirectoryState
    set: (next: DirectoryState) => void
    subscribe: (listener: () => void) => () => void
  }
  select: (selection: { provider: string; model: string; reasoningEffort?: string }) => Promise<
    { readonly ok: true } | { readonly ok: false; readonly error?: { readonly code: string; readonly message: string } }
  >
  /**
   * Everything else the Host's directory object carries.
   *
   * The real object is a `ModelDirectory` class with `load()`, `dispose()` and
   * whatever DSH adds next — and this module hands callers a *replacement* object,
   * so every member it does not name disappears. That is not hypothetical: a
   * published build reached `TypeError: directory.load is not a function` and the
   * model menu never opened, because the one method the picker calls to populate
   * itself was the one the wrapper had dropped.
   *
   * So the wrapper is built by copying the original and overriding two members, and
   * this index signature is what keeps that honest in the type system: a caller may
   * reach any member, and the proxy must answer them all.
   */
  readonly [member: string]: unknown
}

/** The slice of the root resolver this module wraps. */
interface DirectoryResolver {
  directoryFor: (sessionId: string) => Directory
}

/** Whether a provider id names a model that only exists on a mirrored host. */
export function isRemoteProvider(provider: string): boolean {
  return provider.startsWith(REMOTE_PROVIDER_PREFIX)
}

/** Local id offered to the selector for one remote provider. */
export function remoteProviderId(providerId: string): string {
  return `${REMOTE_PROVIDER_PREFIX}${providerId}`
}

/**
 * Build the provider groups a mirrored host contributes.
 *
 * One provider per remote catalog group, not one per host: a selection is a
 * `provider/model` pair the remote resolves itself, so the provider id it
 * receives has to be the id its own catalog reports. The local face of that id
 * is namespaced instead, and {@link decodeRemoteProvider} recovers the pair.
 *
 * The group name is qualified because the selector renders `name` verbatim and a
 * remote provider is usually named after the same vendor as a local one — two
 * unlabelled "DeepSeek" sections give no way to tell which list a mirrored
 * Session can actually run.
 * @param catalog - the catalog the remote reported.
 * @returns groups ready to append to a directory's `groups`.
 */
export function remoteGroups(catalog: ModelCatalogResult): ProviderGroup[] {
  const groups: ProviderGroup[] = []
  for (const group of catalog.groups) {
    const models = group.models.map(toSelectorModel)
    if (models.length === 0) continue
    groups.push({
      id: remoteProviderId(group.id),
      name: remoteGroupName(group.name),
      models,
    })
  }
  return groups
}

/**
 * Qualify a remote provider name so it reads as remote, not as another vendor row.
 *
 * The selector renders this string verbatim, and several renderers ignore
 * styling hooks, so the distinction has to live in the text itself. `Remote` is
 * a fixed marker rather than a translated word: the provider name came from the
 * remote's own catalog and is not localized here either, and mixing a translated
 * marker with an untranslated name reads worse than a plain one.
 *
 * **This is a deliberate product decision, not an unfinished translation.** The
 * product owner has decided to keep the English `Remote · ` prefix as a brand
 * identifier, so a zh user seeing `Remote · DeepSeek` is the intended result
 * rather than a leaked string. Do not "fix" it by adding a `zh` entry for the
 * marker: the mixed sentence was reviewed and rejected. The pinned expectation
 * in `test/client/model-catalog-merge.test.ts` (`'Remote · DeepSeek'`) is the
 * regression protection for this decision, and it is why changing the marker is
 * a product change that has to move that assertion with it.
 *
 * The host name is deliberately omitted: it lengthens every row and the mirror a
 * Session belongs to is already the Session's own context, so the marker alone
 * carries the information a pick depends on.
 * @param groupName - provider name as the remote catalog reported it.
 * @returns the label to show for that remote provider.
 */
export function remoteGroupName(groupName: string): string {
  return `Remote · ${groupName}`
}

/**
 * Recover the remote provider id from a namespaced local one.
 * @param local - a provider id as offered to the selector.
 * @returns the provider id the remote catalog reported.
 */
export function decodeRemoteProvider(local: string): string {
  return local.slice(REMOTE_PROVIDER_PREFIX.length)
}

/** Project a remotely reported model into the selector's model shape. */
function toSelectorModel(model: RemoteModel): SelectorModel {
  const reasoning = model.reasoning === undefined
    ? undefined
    : {
      efforts: model.reasoning.efforts.map(effort => ({
        id: effort.id,
        name: effort.name,
        ...effort.description === undefined ? {} : { description: effort.description },
      })),
      ...model.reasoning.defaultEffort === undefined ? {} : { defaultEffort: model.reasoning.defaultEffort },
    }
  return {
    id: model.id,
    name: model.name,
    ...model.description === undefined ? {} : { description: model.description },
    ...reasoning === undefined ? {} : { reasoning },
  }
}

/**
 * Build the snapshot a mirrored Session should offer.
 *
 * With `remoteOnly`, the Host's own providers are withheld so the menu lists
 * exactly what the remote can run: a mirrored Session sends its prompt to the
 * remote Host, and picking a local model there only costs a rejected round trip
 * or a silent fallback to the remote default. Without it the remote groups are
 * simply appended, which is what an ordinary Session and a host with no catalog
 * still need.
 *
 * A recorded selection whose provider is no longer offered is kept in `current`:
 * the selector matches `current` against `groups` to label its trigger, and
 * dropping it would blank the label. It renders as the session's last choice
 * until the user picks a listed model.
 * @param state - the directory snapshot to extend.
 * @param groups - remote groups to contribute.
 * @param remoteOnly - whether to withhold the Host's own providers.
 * @returns the snapshot to publish.
 */
export function withRemoteGroups(
  state: DirectoryState,
  groups: readonly ProviderGroup[],
  remoteOnly = false,
): DirectoryState {
  const local = state.groups.filter(group => !isRemoteProvider(group.id))
  const base = remoteOnly ? [] : local
  if (groups.length === 0) return { ...state, groups: base }
  return { ...state, groups: [...base, ...groups] }
}

/**
 * Keep a selection only when the offered groups can still resolve it.
 *
 * A mirrored Session's stored selection usually names a local provider, which a
 * remote-only list no longer offers; keeping it would leave the trigger matching
 * nothing and rendering as if no model were chosen.
 * @param current - the selection the directory currently holds.
 * @param groups - the groups about to be offered.
 * @returns the selection when it is still listable, otherwise null.
 */
function pickStillOffered(
  current: DirectoryState['current'],
  groups: readonly ProviderGroup[],
): DirectoryState['current'] {
  if (current === null) return null
  const offered = groups.some(group =>
    group.id === current.provider && group.models.some(model => model.id === current.model))
  return offered ? current : null
}

/**
 * The remote's own default selection, expressed as a local listable id.
 * @param groups - the contributed groups.
 * @param catalog - the catalog they came from.
 * @returns the default selection, or null when it is not among the groups.
 */
function remoteDefault(
  groups: readonly ProviderGroup[],
  catalog: ModelCatalogResult,
): DirectoryState['current'] {
  const provider = remoteProviderId(catalog.default.provider)
  const group = groups.find(item => item.id === provider)
  if (group === undefined) return null
  if (!group.models.some(model => model.id === catalog.default.model)) return null
  return { provider, model: catalog.default.model }
}

/**
 * The first listed selection, used when no catalog default is routable.
 *
 * An agent that predates the default-routability check reports its deployment
 * default verbatim, which can name a provider its own catalog no longer lists —
 * a provider overlay that mints a different UUID per machine leaves the default
 * pointing at the other machine's route. Every earlier candidate is then null and
 * the merge keeps the Host's local selection: a provider no offered group owns,
 * which the Host's directory re-asserts on every refresh, so the seat can never
 * settle on a model. Naming the first row instead keeps `current` inside
 * `groups`.
 *
 * @param groups - the groups about to be offered.
 * @returns the first selection they list, or null when they list none.
 */
function firstListed(groups: readonly ProviderGroup[]): DirectoryState['current'] {
  const group = groups[0]
  const model = group?.models[0]
  if (group === undefined || model === undefined) return null
  return { provider: group.id, model: model.id }
}

/**
 * The first row that serves `model`, under whatever route carries it.
 *
 * This is the model-preserving tier of the default: an agent that predates the
 * default-routability check reports its deployment default verbatim, and a
 * profile moved between machines keeps the model but not the provider UUID. The
 * model is what the user chose, so a listed route serving it beats the first row
 * of the list.
 *
 * @param groups - the groups about to be offered.
 * @param model - the model id to keep.
 * @returns that model under the first route serving it, or null.
 */
function firstOffering(groups: readonly ProviderGroup[], model: string): DirectoryState['current'] {
  for (const group of groups) {
    if (group.models.some(item => item.id === model)) return { provider: group.id, model }
  }
  return null
}

/**
 * Whether the offered groups own a selection.
 *
 * The Host's projection sets `routable` in the same write as `current`, because
 * the two are one fact: "this is what runs" and "the list contains it". A merge
 * that replaces `current` and leaves the stale flag behind writes a snapshot that
 * contradicts itself, which is only invisible while no renderer reads the flag —
 * a version boundary, not a contract.
 *
 * @param current - the selection the snapshot carries.
 * @param groups - the groups it offers.
 * @returns whether one of them serves `current`; null when nothing is selected.
 */
function routableOf(
  current: DirectoryState['current'],
  groups: readonly ProviderGroup[],
): boolean | null {
  if (current === null) return null
  return groups.some(group =>
    group.id === current.provider && group.models.some(model => model.id === current.model))
}

/**
 * Whether two group lists would render the same sections.
 *
 * Compared by value, not identity: `withRemoteGroups` always builds a fresh
 * array, so an identity check would report a change on every pass and the store
 * subscription would re-enter the merge forever.
 * @param left - one group list.
 * @param right - the other.
 * @returns whether they offer the same sections.
 */
function sameGroups(left: readonly ProviderGroup[], right: readonly ProviderGroup[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return false
    if (a.id !== b.id || a.name !== b.name || a.models.length !== b.models.length) return false
    for (let model = 0; model < a.models.length; model += 1) {
      if (a.models[model]?.id !== b.models[model]?.id) return false
    }
  }
  return true
}

/**
 * Install the catalog merge for every mirrored Session.
 *
 * Wraps the root resolver once: each `directoryFor` call is memoized by the
 * resolver itself, so wrapping the returned directory is idempotent per Session
 * and the wrapper survives for the Session's lifetime.
 * @param ctx - client context carrying `modelDirectories` and the session scope.
 * @param api - host API used for the remote catalog and the mirror bridge.
 * @param t - translator for this plugin's namespace, used to turn a refused pick
 *   into the sentence the selector's own toast renders.
 */
export function installModelCatalogMerge(ctx: Context, api: HostsApi, t: Translate): void {
  ctx.inject(['modelDirectories'], scope => {
    const resolver = (scope as unknown as { modelDirectories?: DirectoryResolver }).modelDirectories
    if (resolver === undefined || typeof resolver.directoryFor !== 'function') return
    const original = resolver.directoryFor.bind(resolver)
    const wrapped = new WeakMap<object, Directory>()
    /**
     * Host that contributed a Session's rows, which a pick must be sent to.
     *
     * Keyed by the Session id, not by the directory object: `merge()` runs
     * against the wrapper while `select()` closes over the original, so an
     * object key set on one side is never visible from the other.
     */
    const hostOf = new Map<string, string>()
    /**
     * The remote pick made for a Session.
     *
     * A Host refresh rebuilds `current` from the local projection, which knows
     * nothing about a remote provider, so the pick would be dropped from the
     * trigger. Re-applying it here keeps the label stable across refreshes; the
     * remote is the authority for what actually runs, and this only mirrors it.
     * Keyed by Session id so the commit path and the merge path agree.
     */
    const remoteCurrent = new Map<string, DirectoryState['current']>()
    /**
     * The newest merge started for a Session.
     *
     * Refreshes are fired without awaiting, so two catalog reads can be in flight
     * at once. Only the merge that started last may publish: a slow read that
     * answers after a newer one would otherwise write its older groups over the
     * newer answer, and nothing guarantees a later refresh to correct it.
     */
    const mergeGeneration = new Map<string, number>()

    const merge = (sessionId: string, directory: Directory): void => {
      const id = String(sessionId)
      const generation = (mergeGeneration.get(id) ?? 0) + 1
      mergeGeneration.set(id, generation)
      void (async () => {
        let target: MirrorTarget | null
        try {
          target = await api.sessionMirror(id)
        } catch {
          // The mirror lookup itself failed; the Session's own list is unknown,
          // so leave the snapshot alone rather than emptying it on a transient
          // error.
          return
        }
        if (target === null) return
        let catalog: ModelCatalogResult | null
        let catalogError: unknown
        try {
          catalog = await api.modelCatalog(target.hostId)
        } catch (failure) {
          // A mirrored Session never falls back to the Host's providers: a local
          // model cannot run there, so offering one would hide the failure behind
          // a choice that silently degrades.
          catalog = null
          catalogError = failure
        }
        const groups = catalog === null ? [] : remoteGroups(catalog)
        const unconfirmed = target.selectionUnconfirmed === true
        if (unconfirmed) remoteCurrent.delete(id)
        const remembered = remoteCurrent.get(id) ?? null
        // Remember which host this Session's rows came from, so a pick can be
        // installed through the right mirror.
        hostOf.set(id, target.hostId)
        const current = directory.store.getSnapshot()
        // A mirrored Session lists exactly what the remote can run. Empty is a
        // truthful answer when the host is unreachable or advertises nothing;
        // the Host's providers are never substituted in.
        const next = withRemoteGroups(current, groups, true)
        // The Session's stored selection comes from the Host's own projection, so
        // a mirrored Session starts out pointing at a local provider — one the
        // remote cannot route. Prefer, in order: the model the user picked here,
        // then a selection the remote catalog still offers, then the remote's own
        // default. Without this the trigger advertises a model that cannot run.
        // A remembered pick is only kept while the remote still offers it: the
        // catalog can drop a model between renders, and a trigger advertising
        // one the host cannot route is a menu that lies. When the catalog has no
        // opinion (null), the memory is the best available answer.
        // Candidates, most specific first. Each is named so the comment above can
        // be read against one line instead of seven `??` operators; `null` means
        // "this source has no opinion", which is also how the chain skipped it.
        const candidates = unconfirmed ? [] : [
          pickStillOffered(remembered, groups),
          catalog === null ? remembered : null,
          pickStillOffered(next.current, groups),
          catalog === null ? null : remoteDefault(groups, catalog),
          // Nothing the catalog named is listable — its default can point at a
          // route the remote no longer defines. Before settling for the first
          // row, keep the *model* the caller asked for when some listed route
          // serves it: a profile written on another machine keeps its model but
          // not the per-machine provider UUID. An empty list stays empty.
          catalog === null ? null : firstOffering(groups, catalog.default.model),
          next.current === null ? null : firstOffering(groups, next.current.model),
          firstListed(groups),
        ]
        const intended = candidates.find(candidate => candidate !== null) ?? null
        // A Session that can be offered nothing must not keep advertising a
        // `current` no group owns: the snapshot would carry `current: <a local
        // provider>` beside `groups: []` and `routable: false`, and every consumer
        // compares the advertised default against the groups. A *remembered* remote
        // pick is the exception above, and it arrives through `intended`.
        const withChoice = unconfirmed
          ? { ...next, current: null }
          : intended !== null && intended !== next.current
          ? { ...next, current: intended }
          : intended === null && next.groups.length === 0 && next.current !== null
            ? { ...next, current: null }
            : next
        // Compare against what the store holds *now*, not against what this
        // function produced last time. The Host rewrites the snapshot whenever a
        // local model is picked, dropping the remote groups; a cached "already
        // applied" flag would then skip the re-application and the remote section
        // would stay missing for the rest of the Session.
        // `routable` travels with `current` — the Host writes them as one fact,
        // so rewriting one without the other leaves a self-contradictory
        // snapshot. Compare all three before deciding nothing changed.
        const settled: DirectoryState = {
          ...withChoice,
          routable: routableOf(withChoice.current, withChoice.groups),
          error: unconfirmed
            ? t('error.subagentModelUnconfirmed')
            : catalog === null
            ? localizedError(t, catalogError, t('error.agentUnavailable'))
            : withChoice.error,
        }
        // A newer merge has started since this one read its catalog, so this
        // answer is already stale. Checked immediately before the write: the
        // read-modify-write above is synchronous, so no other writer can land
        // between this test and `store.set`.
        if (mergeGeneration.get(id) !== generation) return
        if (
          sameGroups(settled.groups, current.groups)
          && settled.current === current.current
          && settled.routable === current.routable
          && settled.error === current.error
        ) return
        directory.store.set(settled)
      })()
    }

    resolver.directoryFor = (sessionId: string): Directory => {
      const directory = original(sessionId)
      // The commit path and the merge must key their bookkeeping identically;
      // `merge` normalizes to a string, so this does too.
      const id = String(sessionId)
      const cached = wrapped.get(directory)
      if (cached !== undefined) {
        merge(sessionId, cached)
        return cached
      }
      // Commit path: a remote row names the `remote:` alias this module minted, so
      // it is decoded and sent through `host/session/model` — the same operation the
      // Host's own `selectModel` reaches, which decides record-versus-forward.
      const select = directory.select.bind(directory)
      // Start from the Host's own object so every member this module does not replace
      // keeps working — `load()` above all. Building a literal with two keys silently
      // disconnected the picker from its loader, and the symptom was an empty menu
      // rather than an error anyone could trace back to this file.
      //
      // Class members live on the prototype, so `Object.entries` would find only the
      // instance fields and miss `load()` — the very method this fixes. Walking the
      // prototype chain is what enumerates them. Methods are bound on the way across:
      // a plain copy would run `proxy.load()` with `this === proxy`, a bare object with
      // no internal state, and throw somewhere far less legible than the missing
      // method did.
      const base: Record<string, unknown> = {}
      for (let proto: object | null = directory; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
        for (const member of Object.getOwnPropertyNames(proto)) {
          if (member === 'constructor' || member in base) continue
          const value = (directory as unknown as Record<string, unknown>)[member]
          base[member] = typeof value === 'function' ? value.bind(directory) : value
        }
      }
      const proxy: Directory = {
        ...base,
        store: directory.store,
        select: async selection => {
          if (!isRemoteProvider(selection.provider)) {
            // A mirrored Session has no local route: the prompt runs on the
            // remote Host. Refuse rather than hand the Host a provider it cannot
            // resolve, which would only surface later as a failed send.
            if (hostOf.has(id)) return { ok: false }
            return select(selection)
          }
          if (hostOf.get(id) === undefined) {
            // Until the catalog contributed rows there is nothing to address; a
            // pick here would install a selection the remote cannot route.
            return { ok: false }
          }
          // A merge that started before this pick must not publish the old
          // projection after the pick settles. The receipt and the uncertainty
          // below are newer facts than any catalog read already in flight.
          mergeGeneration.set(id, (mergeGeneration.get(id) ?? 0) + 1)
          let receipt: SelectedModelResult
          try {
            receipt = await api.setSessionModel({
              localSessionId: id,
              // The remote resolves `provider/model` against its own catalog, so it
              // must receive the id its catalog reported, not the local alias.
              provider: decodeRemoteProvider(selection.provider),
              model: selection.model,
              ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
            })
          } catch (error) {
            // The host refused the pick, so nothing was recorded anywhere: the
            // trigger never left the model it was showing, and the store is
            // untouched. What the caller still needs is something to show, and the
            // host's own sentence cannot be rendered (it is written in whatever
            // language that host runs in), so the stable key carries the wording.
            const text = error instanceof RemoteUiError && error.ui !== undefined
              ? formatUiText(t, error.ui)
              : t('error.modelSelectionFailed')
            if (error instanceof RemoteUiError && error.code === 'subagent/model-unconfirmed') {
              remoteCurrent.delete(id)
              const snapshot = directory.store.getSnapshot()
              directory.store.set({ ...snapshot, current: null, routable: null, error: text })
            }
            return {
              ok: false,
              error: { code: 'mirror/model-selection-failed', message: text },
            }
          }
          // Record the pick in the same shape a local selection takes. The
          // selector derives its trigger label by matching `current` against the
          // offered rows, so forwarding the choice without recording it leaves the
          // trigger reading "select a model" after a successful pick.
          // The host normalizes the choice (for example, dropping an effort the
          // model does not offer). Display that answer, never an echo of the
          // unnormalized request. The same receipt contract serves top-level and
          // mirrored-child picks.
          const decided: NonNullable<DirectoryState['current']> = {
            provider: remoteProviderId(receipt.selected.provider),
            model: receipt.selected.model,
            ...receipt.selected.reasoningEffort === undefined ? {} : { reasoningEffort: receipt.selected.reasoningEffort },
          }
          if (receipt.selected.reasoningEffort === undefined) {
            remoteCurrent.set(id, { provider: decided.provider, model: decided.model })
          } else remoteCurrent.set(id, decided)
          const snapshot = directory.store.getSnapshot()
          // A pick always names a listed row, so the flag is `true` by
          // construction — recomputed against the snapshot anyway, so the pair
          // cannot drift if a refresh raced this commit.
          directory.store.set({
            ...snapshot,
            current: decided,
            routable: routableOf(decided, snapshot.groups),
            error: null,
          })
          // Success means the host has already recorded the choice: the pick was
          // forwarded by the same operation that stored it, not deferred to a
          // prompt. The replayed `model/selection` then confirms it.
          return { ok: true }
        },
      }
      wrapped.set(directory, proxy)
      // Re-apply whenever the directory recomputes from the Host catalog, which
      // is what a refresh or a Host reconnect triggers.
      directory.store.subscribe(() => { merge(sessionId, proxy) })
      merge(sessionId, proxy)
      return proxy
    }
  })
}
