/**
 * Directory-flow slot occupants for workspace creation.
 *
 * DSH declares three "directory flow" holes — the sidebar header "+", the
 * conversation empty-state picker, and every `workspace.picker` instance — as
 * `single`/`root` slots owned by `@deepseek-ai/dsh-client-ui-workspace`. While a
 * hole has no occupant the trigger is not even rendered, and the owner receives
 * the whole conversation through `DirectoryFlowOwnerProps`: `open`/`busy` in,
 * exactly one of `onPicked`/`onCancel`/`onError` out.
 *
 * This module fills all three with the plugin's own create-workspace dialog, so
 * the entry point no longer depends on matching a translated DOM label. A local
 * folder goes back to DSH through `onPicked` (the owner creates the workspace,
 * exactly as its native flow would); a remote host and directory are this
 * plugin's own flow: create on the host, wait for the local mirror row, open a
 * blank Session, then close through `onCancel`.
 *
 * Registration is the supported path: the pinned DSH release declares all three
 * holes, and an occupant is what makes the trigger render at all. The one failure
 * with a fallback is a composition where another plugin already holds the rank —
 * the trigger is on screen and was not drawn by us, so `workspace-add.ts`'s click
 * listener takes that surface.
 *
 * @module dsh-waypoint/client/workspace-flow
 */

import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useRef } from 'react'
import type {
  DirectoryFlowOwnerProps,
  DirectoryFlowSlotName,
} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { HostsApi } from './api.ts'
import type { Translate } from './locale.ts'
import { openCreateDialog, type CreateDialogFlow, type CreateDialogHandle } from './workspace-add.ts'

/** The three holes one flow package's client half registers its component into. */
export const DIRECTORY_FLOW_SLOTS = [
  'sidebar.workspaces.directoryFlow',
  'conversation.hero.workspace.directoryFlow',
  'workspace.picker.directoryFlow',
] as const satisfies readonly DirectoryFlowSlotName[]

/**
 * Shadowing rank for these `single` slots.
 *
 * The registry sorts a cell by priority **ascending** and renders the lowest
 * live entry, so outranking a stock occupant registered at the default `0`
 * means registering *below* it, not above it. Any different number already
 * coexists (only an exact duplicate throws); `-100` leaves a deliberate gap so
 * a future plugin can claim a rank between the two without colliding with
 * either side.
 */
const DIRECTORY_FLOW_PRIORITY = -100

/** Everything a mounted occupant needs; fixed for the install's lifetime. */
interface FlowContext {
  readonly ctx: Context
  readonly api: HostsApi
  readonly t: Translate
}

/**
 * Build the occupant component for one installation.
 *
 * The owner object is rebuilt on every owner render, so the callbacks read it
 * through a ref: taking `owner` as an effect dependency would reopen the dialog
 * on every parent render.
 *
 * @param flow - context, API and translate function shared by the dialog.
 * @returns a component that renders nothing itself (the dialog is a DOM modal).
 */
function createDirectoryFlowComponent(flow: FlowContext): (owner: DirectoryFlowOwnerProps) => null {
  return function WorkspaceDirectoryFlow(owner: DirectoryFlowOwnerProps): null {
    const ownerRef = useRef(owner)
    const handleRef = useRef<CreateDialogHandle | null>(null)
    useEffect(() => {
      ownerRef.current = owner
    })
    useEffect(() => {
      if (!owner.open) return undefined
      const conversation: CreateDialogFlow = {
        // A local folder is the owner's to create: report the pick and let DSH
        // adopt it, so the resulting workspace is indistinguishable from one
        // created through the native flow.
        onLocalPick: path => { ownerRef.current.onPicked(path) },
        // A remote workspace this plugin created is already fully handled; the
        // contract still needs exactly one terminal report, and cancelling is
        // how the owner closes its surface.
        onRemoteSettled: () => { ownerRef.current.onCancel() },
        onFailure: message => { ownerRef.current.onError(message) },
        onDismiss: () => { ownerRef.current.onCancel() },
      }
      const handle = openCreateDialog(flow, conversation)
      handleRef.current = handle
      // A flow can open while the owner is already adopting.
      handle.setBusy(ownerRef.current.busy)
      return () => {
        if (handleRef.current === handle) handleRef.current = null
        // Dismissal and outcomes report through the owner; this cleanup only
        // runs when the flow withdrew or the occupant unloaded, so it must not
        // report a second outcome.
        handle.close()
      }
    }, [owner.open])
    useEffect(() => {
      handleRef.current?.setBusy(owner.busy)
    }, [owner.busy])
    return null
  }
}

/** What one install owns, so the fallback listener can defer to it. */
export interface DirectoryFlowInstallation {
  /** Whether this module currently occupies `name`. */
  occupies(name: DirectoryFlowSlotName): boolean
  /** Remove every occupant this call registered (idempotent). */
  dispose(): void
}

/**
 * Register this plugin's create-workspace dialog in DSH's three flow holes.
 *
 * Each registration is awaited through `slots.inject`, so the plugin may load
 * before or after the workspace UI declares the holes. A hole that fails to
 * register stays out of `occupies()`, which is what keeps the click fallback
 * active for exactly that surface.
 *
 * @param ctx - plugin context with the slot registry and logger.
 * @param api - host API used by the dialog.
 * @param t - plugin copy.
 * @returns the installation's occupancy probe and disposer.
 */
export function installWorkspaceDirectoryFlow(
  ctx: Context,
  api: HostsApi,
  t: Translate,
): DirectoryFlowInstallation {
  // Registration itself never touches the DOM — the component only renders the
  // modal once a surface mounts it — so this stays callable in a plain Node
  // process (which is what makes the registration testable).
  const flow: FlowContext = { ctx, api, t }
  const occupied = new Set<DirectoryFlowSlotName>()
  const disposers: (() => void)[] = []
  for (const name of DIRECTORY_FLOW_SLOTS) {
    disposers.push(ctx.slots.inject(name, () => {
      try {
        const dispose = ctx.slots.register(
          { name, priority: DIRECTORY_FLOW_PRIORITY },
          createDirectoryFlowComponent(flow),
        )
        occupied.add(name)
        return () => {
          occupied.delete(name)
          dispose()
        }
      } catch (failure) {
        occupied.delete(name)
        // The slot path is the supported one — the pinned release declares all
        // three holes — so a failure here is a composition finding, not a version to
        // support. What still has a real fallback is a trigger drawn by *another*
        // occupant: it is on screen, and the click listener in `workspace-add.ts`
        // serves it. An empty hole means no trigger exists to serve.
        const takenBy = ctx.slots.entries(name).length
        ctx.logger.warn(
          takenBy > 0
            ? 'dsh-waypoint: directory-flow slot %s is held by another plugin at rank %d, so the click fallback '
              + 'serves that surface: %s'
            : 'dsh-waypoint: directory-flow slot %s could not be registered and is empty, so only the click '
              + 'fallback can serve it: %s',
          name,
          DIRECTORY_FLOW_PRIORITY,
          String(failure),
        )
        return () => {}
      }
    }))
  }
  return {
    occupies: name => occupied.has(name),
    dispose: () => {
      for (const dispose of disposers.splice(0)) dispose()
    },
  }
}
