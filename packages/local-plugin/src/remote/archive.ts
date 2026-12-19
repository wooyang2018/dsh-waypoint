/**
 * Keep a mirrored Session's archive state in step with its remote Session.
 *
 * The sidebar archives a Session through the Host's `workspaceRegistry`, which
 * knows nothing about mirroring. Left alone, archiving a mirror only hid the
 * local projection: the remote Session stayed alive and listed, so the next
 * `sync()` re-mirrored it and the archived row came back after a restart.
 *
 * WHY BOTH DIRECTIONS ARE INSTALLED TOGETHER: DSH's `ArchivedSessionGate`
 * rejects every model step of an archived Session until it is unarchived, so a
 * remote archived by a plugin that cannot restore it would leave a mirror that
 * looks fine and fails on the first prompt. The two calls are therefore
 * installed as a pair, and the mirror service only forwards to a host whose
 * agent advertises both capabilities.
 *
 * WHY UNARCHIVE ALSO REMOUNTS THE MIRROR: the local Session carries no persisted
 * log — `#ensureMirrorOnce` seeds it in memory from the remote snapshot — so the
 * façade Agent this plugin registers is the only thing DSH can resolve for it.
 * Archiving detaches that façade (`#stopRuntime`), and nothing else puts it back
 * before the user's next click.
 *
 * WHY THIS LAYER IS ENOUGH: the sidebar's archive button resolves
 * `uiWorkspace.archiveSession` → the Host registry's own method, and this
 * module replaces that method on the live service instance — the same
 * interposition `remote/files.ts` documents for `workspaceFiles`. There is
 * deliberately no browser-side proxy for the same reason that module gives: a
 * client adapter could not see the resolution the native surface performs.
 *
 * @module dsh-waypoint/remote/archive
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import { LocalError } from '../errors.ts'
import type { ArchivePort, SessionRoutingPort } from '../mirror/contracts.ts'
import { checkPatchContract, checkReplacementShape, checkStockShape, REQUIRED_WORKSPACE_REGISTRY_METHODS, WORKSPACE_REGISTRY_METHOD_SIGNATURES, type PatchContractReport, type ReplacementShapeMismatch } from './patch-contract.ts'
import { checkReplacementSurface } from './install.ts'

interface ArchiveOptions {
  readonly stopActivity?: boolean
}

interface WorkspaceRegistryLike {
  archiveSession(sessionId: SessionId, options?: ArchiveOptions): Promise<void>
  unarchiveSession(sessionId: SessionId): Promise<void>
}

/**
 * Check whether the Host's registry still exposes both archive methods.
 *
 * A rename would leave the replacement silently inert and bring the original
 * bug back (a local-only archive that resurrects on restart), so the result is
 * reported rather than assumed. It never throws: archive is not as critical as
 * file routing, and a Host this module cannot patch must keep working.
 * @param registry - the live workspace registry about to be patched.
 * @returns whether both methods are present and callable.
 */
export function checkArchiveContract(registry: object): PatchContractReport {
  const report = checkPatchContract(registry, REQUIRED_WORKSPACE_REGISTRY_METHODS)
  if (!report.active) return report
  // Names are not enough: both stock methods are synchronous, and a release that
  // made either async would leave the sidebar's `try`/`catch` holding nothing.
  // `checkStockShape` answers that half, and the empty mismatch list is what lets the
  // installer go on to assert its own replacement shape below.
  const moved = checkStockShape(registry, WORKSPACE_REGISTRY_METHOD_SIGNATURES)
  if (moved.length === 0) return report
  return {
    active: false,
    missing: moved.map(item => ({ method: item.method, reason: 'shape' as const })),
  }
}

/**
 * Whether the archive replacements keep the stock callable shape.
 *
 * Both stock methods are **synchronous** and the replacements are `async`, because
 * answering them needs a round trip. That difference is deliberate and it is also
 * the exact hazard `checkReplacementShape` exists to report: a caller that relied on
 * a synchronous `try`/`catch` around `archiveSession` now holds a rejection nothing
 * awaits, and DSH's fail-loud bootstrap ends the process on an unhandled one. The
 * asymmetry is allowed here only because the sidebar awaits both — which
 * `patch-contract.test.ts` pins — and saying so is what keeps a future caller from
 * assuming otherwise.
 *
 * @param registry the live workspace registry about to be patched.
 * @returns the declarations whose shape differs from the stock method's.
 */
export function archiveShapeMismatches(
  registry: object,
): readonly ReplacementShapeMismatch[] {
  return checkReplacementShape(registry, {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
  })
}

/**
 * Install the archive interposer over the Host's workspace registry.
 *
 * @param ctx - host context carrying `workspaceRegistry`.
 * @param mirrors - the mirror service that resolves a local Session's remote.
 * @returns a restorer that puts each method back the way it was found. Calling
 * it twice is safe and idempotent: the second call is a no-op.
 */
export function installRemoteSessionArchive(ctx: Context, mirrors: ArchivePort & SessionRoutingPort): () => void {
  const registry = ctx.get('workspaceRegistry') as unknown as WorkspaceRegistryLike | undefined
  if (registry === undefined) return () => {}
  if (!checkArchiveContract(registry).active) return () => {}

  const originalArchive = registry.archiveSession.bind(registry)
  const originalUnarchive = registry.unarchiveSession.bind(registry)

  const replacementArchive = async (sessionId: SessionId, options?: ArchiveOptions): Promise<void> => {
    const id = String(sessionId)
    // The plugin's own cleanup archives (a removed workspace, a pruned subagent,
    // a test-hidden mirror) must never reach the remote: no option on this call
    // can express that, so the mirror service marks them instead. They are also the
    // one case with no user to refuse, so they stay local and silent.
    if (!mirrors.isLocalOnlyArchive(id)) {
      const target = mirrors.mirrorFor(id)
      if (target !== undefined) {
        const support = mirrors.archiveSupport(target.hostId)
        if (support === 'unsupported') {
          // An agent that cannot restore an archive also cannot have created one
          // through this plugin. Archiving locally here would hide the row from
          // this machine while the conversation stayed live on the host — the
          // divergence this ordering exists to remove — so it is refused with the
          // reason named.
          throw new LocalError(
            'mirror/unsupported',
            `the remote host cannot archive or restore a Session, so "${id}" was not archived`,
            {
              retryable: false,
              ui: { key: 'error.remoteArchiveUnsupported' },
              details: { localSessionId: id, hostId: target.hostId },
            },
          )
        }
        // `not-connected` deliberately falls through to the forward instead of
        // being refused here. A disconnected host is a state the user fixes by
        // reconnecting, and the refusal that reaches them has to say so — the one
        // below carries `error.remoteArchiveFailed` ("check the remote connection
        // and retry") and the mirror queues the matching notice. Refusing it here
        // as `mirror/unsupported` told them to update an agent that was fine, and
        // queued nothing at all, so the row simply did not move.
        // Remote first, deliberately — the opposite of the Host's own
        // archive-then-stop order, and the reason is that the two halves are not
        // independent. Hiding the local row is what makes the mirror unable to
        // retry or be seen at all, so doing it first turns a failed remote archive
        // into a conversation that looks archived here and stays live and running
        // there. Letting the remote decide means a failure leaves the row visible,
        // which is simply the truth.
        //
        // `archiveRemoteFor` never throws: it reports its own failure and answers
        // `failed`, so the refusal below is the one place a caller learns of it.
        //
        // Anything but `failed` continues to the local archive, which is what makes
        // this correct for a pending blank: there is no remote Session to forward to
        // and nothing went wrong, so hiding the draft here is the user's whole
        // request. Treating its answer as a remote failure was the defect — the row
        // did not move and the notice told them to check a connection that was fine.
        const archived = await mirrors.archiveRemoteFor(id)
        if (archived.kind === 'failed') {
          // Nothing was archived anywhere. Refuse rather than return successfully:
          // the sidebar would otherwise leave the row in place with no explanation,
          // and this action's whole result is that row. The notice the mirror
          // service already queued is what a person can read.
          throw new LocalError(
            'agent/error',
            `the remote Session for "${id}" could not be archived, so it was not archived here either`,
            {
              retryable: true,
              ui: { key: 'error.remoteArchiveFailed' },
              details: { localSessionId: id },
            },
          )
        }
      }
    }
    await originalArchive(sessionId, options)
  }

  const replacementUnarchive = async (sessionId: SessionId): Promise<void> => {
    const id = String(sessionId)
    if (mirrors.isLocalOnlyUnarchive(id)) {
      await originalUnarchive(sessionId)
      return
    }
    const target = mirrors.mirrorFor(id)
    if (target === undefined || target.remoteSessionId === '') {
      await originalUnarchive(sessionId)
      return
    }
    const support = mirrors.archiveSupport(target.hostId)
    if (support === 'unsupported') {
      // A local restore would make the row look usable while the remote
      // Session stayed archived and its gate kept rejecting every model step.
      throw new LocalError(
        'mirror/unsupported',
        `the remote host cannot archive or restore a Session, so "${id}" was not restored`,
        {
          retryable: false,
          ui: { key: 'error.remoteArchiveUnsupported' },
          details: { localSessionId: id, hostId: target.hostId },
        },
      )
    }
    if (support === 'not-connected') {
      // Fail closed, and say which failure it is. A host that is merely down can
      // still be holding the archive, so restoring locally would produce a row that
      // opens and then silently rejects every prompt — the restored-but-dead mirror
      // this module's header forbids. The old boolean answered `false` here for a
      // disconnect as well, and that path unarchived locally: the divergence,
      // reached by the one case that had nothing to do with capabilities.
      throw new LocalError(
        'host/not-connected',
        `the remote Session for "${id}" could not be restored: its host is not connected, so it stays archived here`,
        { retryable: true, ui: { key: 'error.remoteUnarchiveFailed' }, details: { localSessionId: id, hostId: target.hostId } },
      )
    }
    try {
      await mirrors.unarchiveRemoteFor(id)
    } catch (error) {
      // Fail closed: a local Session whose remote is still archived would be
      // restored into a state where every prompt is silently rejected.
      throw new LocalError(
        'agent/unavailable',
        `the remote Session could not be restored, so it stays archived: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true, ui: { key: 'error.remoteUnarchiveFailed' } },
      )
    }
    await originalUnarchive(sessionId)
    // Restoring the archive flag is not enough to make the Session usable again:
    // archiving detached this mirror's façade (`archiveRemoteFor` →
    // `#stopRuntime`) and a mirrored Session has no persisted log to resume from,
    // so DSH's own `agents.resume()` fails with `SessionPersistenceNotFoundError`
    // and the first open answers `resume failed … (gateway/internal)` until some
    // later sync pass happens to rebuild the mirror. Put the Agent back before
    // this action resolves; the sync pass and the open heartbeat remain the
    // backstop when the host is unreachable right now.
    try {
      await mirrors.remountMirror(id)
    } catch (error) {
      // remountMirror already reports its own failures; the local restore stands
      // either way, so an unarchive never fails because a remount did.
      ctx.logger.warn('dsh-waypoint: could not remount %s after unarchive: %s', id, String(error))
    }
  }

  const replacements = { archiveSession: replacementArchive, unarchiveSession: replacementUnarchive }
  if (!checkReplacementSurface(
    registry as unknown as object,
    replacements,
    WORKSPACE_REGISTRY_METHOD_SIGNATURES,
    REQUIRED_WORKSPACE_REGISTRY_METHODS,
    { allowAsyncOverSync: ['archiveSession', 'unarchiveSession'] },
  ).active) return () => {}

  registry.archiveSession = replacementArchive
  registry.unarchiveSession = replacementUnarchive

  const installed: Record<string, unknown> = {
    archiveSession: registry.archiveSession,
    unarchiveSession: registry.unarchiveSession,
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    const target = registry as unknown as Record<string, unknown>
    // Restore by assignment, not `delete`. Both methods are known here, so
    // putting the original back also repairs the case where the Host supplies
    // them as own properties; `remote/files.ts` deletes only because a
    // prototype method cannot be rebuilt from a bound copy the same way.
    for (const [name, replacement] of Object.entries(installed)) {
      // Only undo our own replacement: a second installer (or a later DSH
      // adapter) may have taken the slot since, and clobbering that would turn
      // a clean shutdown into another plugin's broken state.
      if (target[name] !== replacement) continue
      target[name] = name === 'archiveSession' ? originalArchive : originalUnarchive
    }
  }
}
