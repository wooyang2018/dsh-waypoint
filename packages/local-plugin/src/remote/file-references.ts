/**
 * Remote-backed `@` file-reference menu for mirrored Sessions.
 *
 * The browser's `@` source calls `ctx.remote.fileReferences.list(agent, query)`,
 * which the Typert Gateway resolves against the Host's `fileReferences` service —
 * the implementation named `remoteList`. That method forwards to the composed
 * provider — `dsh-file-reference-local` on the Web surface — and that provider
 * walks the *local* directory tree with `node:fs`. A mirrored Session's committed
 * directory is the **remote** absolute path (the mirror replays the remote's own
 * `working-directory/change`), so the local walk either finds nothing or, where
 * the same spelling happens to exist here, lists this machine's files under a
 * path that only means something on the other host.
 *
 * This adapter answers the query from the host that owns the Session, which runs
 * the same provider against its own tree. Nothing about the menu is
 * re-implemented here: ordering, ignore files, the entry budget and the result
 * cap stay the remote provider's, which is the point of forwarding rather than
 * translating (see `docs/internals/protocol.md`).
 *
 * WHY AN INSTANCE PATCH IS ENOUGH (and a client-side proxy is not): the Gateway
 * resolves a Remote method per call — `Reflect.get(callReceiver, implementation)`
 * in `prepareInvocation` — and the receiver is the service instance. The name to
 * patch is therefore the *implementation*, not the wire name: `fileReferences/list`
 * is `@Remote('list') remoteList(…)`, so the Gateway reads `remoteList` off the
 * instance. Patching `list` instead would leave the browser's path stock: the base
 * class's `remoteList` does call `this.list`, but only after the Gateway has
 * already resolved and invoked an unpatched `remoteList`. `remote/files.ts`
 * documents the same mechanism.
 *
 * WHY A FAILURE IS REFUSED RATHER THAN ANSWERED EMPTY, AND WHY IT NO LONGER
 * DELEGATES: a menu is an assertion about what exists. An empty list would mean
 * "this project has no files", which is a false statement about the remote
 * workspace and one the user is likely to act on. Delegating to the local list
 * was the earlier answer, and it was wrong for the same reason plus one more: it
 * is not merely a different wrong list, it is a list of paths that exist *here*
 * under a remote Session, so the user picks one and the prompt either forwards a
 * path the host cannot resolve or reads this machine's bytes. A host that cannot
 * answer now says so, with the two shapes worded apart: a composition with no
 * provider (which will never serve this menu) and a host whose read failed.
 * An empty answer is still an empty list, because "this project has no files" is
 * a fact the remote can legitimately report.
 *
 * @module dsh-waypoint/remote/file-references
 */

import type { Context } from '@deepseek-ai/cordis'
import type { RemoteFileReferenceCandidate } from '@dsh-waypoint/protocol'
import type { RemoteHostsService } from '../service.ts'
import type { SessionRoutingPort } from '../mirror/contracts.ts'
import { LocalError } from '../errors.ts'
import { installReplacements } from './install.ts'
import { FILE_REFERENCE_METHOD_SIGNATURES, REQUIRED_FILE_REFERENCE_METHODS } from './patch-contract.ts'

/**
 * The slice of the Host's `fileReferences` service this adapter replaces.
 *
 * Declared structurally, like every other adapter in this directory: this is an
 * instance patch, so the plugin compiles without the owning package's nominal
 * types and the check in `patch-contract.ts` is what keeps the name honest.
 *
 * The method is `remoteList`, the name the Typert Gateway resolves
 * `fileReferences/list` to — not the `list` the base class forwards to. See the
 * module comment for why patching `list` would not reach the browser.
 *
 * The return type is the wire candidate rather than `unknown` because the two are
 * field-for-field the same shape — `{ path, kind }` — which is what the design
 * assumes: no candidate is mapped on the way back, so the remote's spelling and
 * classification survive untouched.
 */
interface FileReferencesLike {
  remoteList(agent: unknown, query: string, signal: AbortSignal): Promise<readonly RemoteFileReferenceCandidate[]>
}

/**
 * Install the remote reference adapter over the host's `fileReferences` service.
 *
 * @param ctx - Host context owning the service.
 * @param mirrors - mirror registry, which decides whether a Session is remote and
 *   names the remote Session a query is addressed to.
 * @param hosts - host registry, which supplies connected agent clients and their
 *   capability sets.
 * @returns a restorer that puts the method back; safe to call twice.
 */
export function installRemoteFileReferences(
  ctx: Context,
  mirrors: SessionRoutingPort & {
    /**
     * Optional so a composition that mounts this adapter without the mirror
     * registry still gets a working menu — merely without the provenance a later
     * prompt needs to forward a path outside every mirrored root.
     */
    readonly noteMintedRemotePath?: (path: string, hostId: string) => void
  },
  hosts: RemoteHostsService,
): () => void {
  const service = ctx.get('fileReferences') as unknown as FileReferencesLike | undefined
  if (service === undefined) return () => {}

  const originalList = service.remoteList.bind(service)

  /**
   * Answer from the remote provider, or hand the call to the stock method.
   *
   * Three shapes delegate, and each has a reason:
   *
   * - no Session id — a caller that did not pass an Agent, whose query the local
   *   provider answers from its own idea of a default directory;
   * - not a mirror — an ordinary local Session, whose files really are here;
   * - a blank mirror — its remote Session does not exist yet, and opening a menu
   *   must not create one (`remote/catalog.ts` makes the same call).
   *
   * A mirror whose host does not advertise `file.references` is refused instead:
   * answering from this machine would list local files under a remote path, which
   * is the divergence this classification exists to remove. A host with no health
   * document lands on the same refusal, because `supportsAgent` answers false for
   * it — guessing there would list one machine's tree under a path another
   * produced.
   */
  const remoteList = async (
    agent: unknown,
    query: string,
    signal: AbortSignal,
  ): Promise<readonly RemoteFileReferenceCandidate[]> => {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return await originalList(agent, query, signal)
    const mirror = mirrors.mirrorFor(sessionId)
    if (mirror === undefined || mirror.remoteSessionId === '') return await originalList(agent, query, signal)
    if (!hosts.supportsAgent(mirror.hostId, 'file.references')) {
      throw new LocalError(
        'agent/unavailable',
        `the remote agent on ${mirror.hostId} does not advertise file.references; reinstall it`,
        { retryable: false, ui: { key: 'error.agentOutdated' } },
      )
    }
    try {
      // The query travels exactly as the composer holds it. `answer.candidates`
      // is returned unmapped: the path spelling is the remote's, and that is what
      // makes the selected reference resolvable on the host that produced it.
      const answer = await hosts.agentFor(mirror.hostId).fileReferences({
        sessionId: mirror.remoteSessionId,
        query,
      }, signal)
      // Record where each candidate came from. A menu offer may sit outside the
      // mirrored workspace — that is the case the menu exists for — and a prompt
      // that mentions it has to be forwarded as text. Nothing else can tell such
      // a path from a mistyped local one: both are absent from this disk and spelled
      // the same. `MirrorService#isRemoteReference` asks this record.
      for (const candidate of answer.candidates) {
        // Optional: `mirrors` is a structural port, and a composition that mounts
        // this adapter without the mirror registry still gets a working menu —
        // merely without the provenance a later prompt needs to forward a path
        // outside every mirrored root.
        mirrors.noteMintedRemotePath?.(candidate.path, mirror.hostId)
      }
      return answer.candidates
    } catch (error) {
      // A failed remote read is not the same fact as an empty project, and folding
      // the two together is what made this menu lie: the fallback below listed
      // *this machine's* files under a remote Session, so a host that could not be
      // asked looked exactly like a project with no files in it. The user then
      // attributed a path to the remote that only exists here.
      //
      // Two shapes are separable at this point, and the third is not a failure at
      // all:
      //
      // - a host that composes no provider answers `request/invalid` — nothing
      //   will ever make that host serve a menu, so it is the same class as a
      //   missing capability and gets the same named refusal;
      // - any other failure means the host advertised `file.references` and the
      //   call still failed (`supportsAgent` above already filtered the rest), so
      //   it is reported as the host's fault rather than swallowed;
      // - an empty answer is not an error and never reaches here: it is returned
      //   as the empty list it is, so "this project has no files" stays sayable.
      ctx.logger.warn(
        'dsh-waypoint: remote file references unavailable on %s: %s',
        mirror.hostId,
        String(error),
      )
      if (isMissingProvider(error)) {
        throw new LocalError(
          'agent/unavailable',
          `the remote agent on ${mirror.hostId} serves no file references; reinstall it`,
          { retryable: false, ui: { key: 'error.agentOutdated' } },
        )
      }
      throw new LocalError(
        'agent/error',
        `the remote file menu on ${mirror.hostId} could not be read: ${String(error)}`,
        { retryable: false, ui: { key: 'error.directoryUnreadable' } },
      )
    }
  }

  return installReplacements(
    service as unknown as object,
    { remoteList },
    FILE_REFERENCE_METHOD_SIGNATURES,
    REQUIRED_FILE_REFERENCE_METHODS,
    { allowAsyncOverSync: ['remoteList'] },
  )
}

/**
 * Whether a failed remote file-reference read means "this host composes none".
 *
 * The agent answers that shape with `request/invalid` and a fixed sentence rather
 * than with an empty list, and the two facts need different words on the page: a
 * host with no provider will never serve this menu, while a host that failed did
 * have one. Matching on the message is unpleasant, but the code alone cannot
 * separate them — `request/invalid` is also what a malformed query produces — and
 * the sentence is authored by our own agent in `remote-agent/src/file-references.ts`,
 * so it is a constant this repository controls rather than a third party's prose.
 *
 * @param error - whatever the client threw.
 * @returns whether the host said it composes no file-reference provider.
 */
function isMissingProvider(error: unknown): boolean {
  const record = error as { code?: unknown; message?: unknown } | undefined
  if (record?.code !== 'request/invalid') return false
  return typeof record.message === 'string' && /composes no file-reference provider/u.test(record.message)
}

/**
 * Read the Session id the Gateway passed as its `agent` argument.
 *
 * The wire names this parameter `agent` and the lookup resolves it to an Agent,
 * but only the id matters here: what decides whether to forward is the mirror
 * record, not the local façade's identity. A mirrored Agent's `id` is its local
 * Session id (`RemoteMirrorAgent` is constructed from the runtime's Session).
 */
function sessionIdOf(agent: unknown): string | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined
  const id = (agent as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}
