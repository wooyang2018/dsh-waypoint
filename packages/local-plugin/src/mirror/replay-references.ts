/**
 * Translation of same-artifact sequence references embedded in replayed event
 * payloads.
 *
 * DSH's session format treats a small, explicitly audited set of `data` fields
 * as references into the same log. They cannot be remapped generically: turn
 * numbers, token counts and tool arguments are ordinary numbers that must stay
 * untouched. This module is the single table of those audited fields for the
 * pinned DSH session format; `remapRemoteEvent` and `toSeedEvent` both call it.
 *
 * @module dsh-waypoint/mirror/replay-references
 */

import type { RemoteSessionEvent } from '@dsh-waypoint/protocol'

type SequenceMap = ReadonlyMap<number, number>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mappedReference(value: unknown, remoteToLocal: SequenceMap): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? remoteToLocal.get(value) : undefined
}

function mappedReferences(value: unknown, remoteToLocal: SequenceMap): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const mapped: number[] = []
  for (const item of value) {
    const seq = mappedReference(item, remoteToLocal)
    if (seq !== undefined) mapped.push(seq)
  }
  return mapped
}

/** Result of translating one event payload for the local log. */
export interface RemappedEventData {
  readonly data: unknown
  /** False when required references vanished and the event must be omitted. */
  readonly representable: boolean
}

type DataReferenceHandler = (
  type: string,
  data: Record<string, unknown>,
  remoteToLocal: SequenceMap,
) => RemappedEventData

function remapTitle(
  type: string,
  data: Record<string, unknown>,
  remoteToLocal: SequenceMap,
): RemappedEventData {
  const messageSeqs = mappedReferences(data.messageSeqs, remoteToLocal)
  if (messageSeqs === undefined) return { data, representable: true }
  const userTitle = type === 'session/title' && isRecord(data.source) && data.source.kind === 'user'
  return {
    data: { ...data, messageSeqs },
    representable: userTitle || messageSeqs.length > 0,
  }
}

function remapCompactionShadow(
  _type: string,
  data: Record<string, unknown>,
  remoteToLocal: SequenceMap,
): RemappedEventData {
  const shadowedSeqs = mappedReferences(data.shadowedSeqs, remoteToLocal)
  if (shadowedSeqs === undefined) return { data, representable: true }
  const first = shadowedSeqs.at(0)
  const last = shadowedSeqs.at(-1)
  if (first === undefined || last === undefined) return { data, representable: false }
  const range = isRecord(data.shadowedRange) ? data.shadowedRange : undefined
  return {
    data: {
      ...data,
      ...range === undefined ? {} : { shadowedRange: { ...range, start: first, end: last } },
      shadowedSeqs,
    },
    representable: true,
  }
}

function remapImageOffload(
  _type: string,
  data: Record<string, unknown>,
  remoteToLocal: SequenceMap,
): RemappedEventData {
  if (!Array.isArray(data.targets)) return { data, representable: true }
  const targets: unknown[] = []
  for (const target of data.targets) {
    if (!isRecord(target)) continue
    const seq = mappedReference(target.seq, remoteToLocal)
    if (seq === undefined) continue
    targets.push({ ...target, seq })
  }
  if (targets.length === 0) return { data, representable: false }
  return { data: { ...data, targets }, representable: true }
}

function remapCommandDone(
  _type: string,
  data: Record<string, unknown>,
  remoteToLocal: SequenceMap,
): RemappedEventData {
  if (typeof data.sourceEventSeq !== 'number') return { data, representable: true }
  const mapped = remoteToLocal.get(data.sourceEventSeq)
  const rest = { ...data }
  delete rest.sourceEventSeq
  return {
    data: mapped === undefined ? rest : { ...rest, sourceEventSeq: mapped },
    representable: true,
  }
}

/**
 * Strip references to the remote request header from a developer message.
 *
 * The remote agent already performs this reduction on the wire, but the local
 * replay repeats it defensively: a snapshot from an older agent or a persisted
 * remote log can still carry `headerSeq` and tool-addition/removal blocks whose
 * header this mirror deliberately does not recreate.
 */
function stripDeveloperHeader(
  _type: string,
  data: Record<string, unknown>,
  _remoteToLocal: SequenceMap,
): RemappedEventData {
  if (!Object.hasOwn(data, 'headerSeq') && !isRecord(data.message)) return { data, representable: true }
  const copy = { ...data }
  delete copy.headerSeq
  const message = copy.message
  if (!isRecord(message) || !Array.isArray(message.content)) return { data: copy, representable: true }
  copy.message = {
    ...message,
    content: message.content.filter(block =>
      !(isRecord(block) && (block.type === 'tool-addition' || block.type === 'tool-removal'))),
  }
  return { data: copy, representable: true }
}

/**
 * Audited payload fields the pinned DSH format validator follows into `data`.
 * Envelope fields (`surfaceOp`, `sourceEventSeqs`) stay beside this table in
 * `events.ts`; together they are the complete local replay contract.
 */
const DATA_REFERENCE_HANDLERS: Readonly<Record<string, DataReferenceHandler>> = {
  'session/title': remapTitle,
  'session/title-llm-request': remapTitle,
  'compaction/summary': remapCompactionShadow,
  'compaction/prune': remapCompactionShadow,
  'image/offload': remapImageOffload,
  'command/done': remapCommandDone,
  'developer/message': stripDeveloperHeader,
}

/** Event types whose payload carries audited same-log or remote-header references. */
export const REFERENCE_BEARING_EVENT_TYPES: ReadonlySet<string> = new Set(Object.keys(DATA_REFERENCE_HANDLERS))

/**
 * Translate the audited sequence references in one event payload.
 *
 * @param type - event type whose payload is being translated.
 * @param data - payload about to be written into the local log.
 * @param remoteToLocal - remote-to-local seq map for this Session.
 * @returns translated payload and whether it can be represented locally at all.
 */
export function remapEventData(
  type: string,
  data: unknown,
  remoteToLocal: SequenceMap,
): RemappedEventData {
  if (!isRecord(data)) return { data, representable: true }
  const handler = DATA_REFERENCE_HANDLERS[type]
  return handler === undefined ? { data, representable: true } : handler(type, data, remoteToLocal)
}

/** Whether a replay would leave a payload DSH cannot accept. */
export function isUnrepresentableEvent(event: RemoteSessionEvent, remoteToLocal: SequenceMap): boolean {
  return !remapEventData(event.type, event.data, remoteToLocal).representable
}
