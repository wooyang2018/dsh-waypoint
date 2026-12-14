/**
 * Wire types for remote filesystem and directory APIs.
 *
 * Paths are absolute in the remote host's execution world, matching the
 * `workspaceFiles` contract. Binary payloads use base64 JSON because the
 * transport is ordinary HTTP envelopes rather than a binary framing layer.
 *
 * @module @dsh-waypoint/protocol/files
 */

/**
 * Largest byte window one `files/bytes` request may carry.
 *
 * Both ends read it: the agent truncates a larger window to this size, and the
 * local adapter pages a bigger read at exactly this size. A page larger than the
 * cap would come back short — which reads as a truncated file — so the two
 * numbers cannot be allowed to drift apart.
 */
export const AGENT_PAGE_BYTES = 5_000_000

/**
 * Most direct children one directory listing reports.
 *
 * Both ends read it, for the same reason {@link AGENT_PAGE_BYTES} lives here: the
 * agent caps its own listing at this number and reports `truncated`, and the local
 * adapter slices to the same number. Two literals that agreed today would not
 * agree after one was raised, and the failure that causes is a directory that
 * looks complete in one panel and short in the other with neither saying so —
 * `MAX_LISTED_ENTRIES` in the local plugin was exactly that second copy, and its
 * comment claimed the agent read the same value when the agent did not.
 */
export const MAX_LISTED_ENTRIES = 2_000

/**
 * Largest JSON body a POST route may carry unless it has its own ceiling.
 *
 * The agent checks a declared `content-length` against this value before it
 * reads, and also applies it to a chunked body as the bytes arrive. Both the
 * route default and the reader's default read this one constant: a limit only
 * enforced after buffering is not a memory bound, and two default literals
 * would let the route and its reader disagree about the request they accept.
 */
export const AGENT_REQUEST_BODY_BYTES = 256 * 1024

/**
 * Largest JSON body a `session/prompt` or `command/execute` POST may carry.
 *
 * Both routes can carry base64 attachment bytes inline, so both read this one
 * number: the agent refuses a larger body with `request/too-large`, and the local
 * plugin derives the largest file it will forward — `MAX_FORWARDED_FILE_BYTES` in
 * `packages/local-plugin/src/limits.ts` — from it through the 4/3 base64
 * expansion. The derivation is the point. A second literal for the same cap is a
 * second thing to raise, and a local copy reading as "9 MB" (a limit on the
 * payload) against the agent's "12 MiB" (a limit on the encoded body) gave a
 * reader no way to notice the two had been raised out of step; the symptom was a
 * file one path accepted and the other refused, reported as a wire size the user
 * could not connect to their own file.
 */
export const AGENT_PROMPT_BODY_BYTES = 12 * 1024 * 1024

/**
 * Largest attachment object one `attachments/read` response may carry, in bytes.
 *
 * The counterpart of {@link AGENT_PROMPT_BODY_BYTES} for the *other* direction. A
 * forwarded attachment is read back out of the host's content-addressed store so a
 * mirrored Session can render it, and that response is assembled in memory on both
 * sides: the agent base64-encodes the whole object into one `data` field, and the
 * local side decodes it into one `Buffer` before it can be published. So the peak
 * cost of one read is roughly 4/3 of the object twice over — in the agent process,
 * which is the same process serving every mirrored Session.
 *
 * This is deliberately not derived from the prompt cap. That number answers "how
 * much may a request carry", and a response has no such budget: a 200 MB video
 * attached on the host would be admitted by it and change nothing about how much
 * this side can survive. Written down instead of derived, because there is no
 * second quantity it has to stay consistent with — and the failure it prevents is
 * an out-of-memory kill of every Session, not a refusal of one file.
 */
export const MAX_ATTACHMENT_READ_BYTES = 32 * 1024 * 1024

/**
 * Largest terminal attach buffer, in bytes of buffered output.
 *
 * The agent trims one terminal's retained history to this size, and the local
 * adapter asks the host's terminal controller for the same `maxBufferedBytes`, so
 * the cap only holds if both ends mean the same number. Two literals here fail
 * quietly in both directions: a smaller local value drops screen output the agent
 * still holds, a larger one lets the local buffer grow past the ceiling the agent
 * enforces.
 */
export const AGENT_TERMINAL_BUFFER_BYTES = 512 * 1024

/**
 * What one path is, on the wire.
 *
 * Not exported: it names one union three exported shapes already spell out, and
 * promoting it would add a symbol to the protocol surface for no consumer's
 * benefit.
 */
type RemotePathKind = 'file' | 'directory' | 'other'

/** Current metadata for one remote file. */
export interface RemoteFileStat {
  readonly absolutePath: string
  readonly version: string
  /** Byte size. Present for a regular file only: no size is defined for a directory here. */
  readonly bytes?: number
  /**
   * What the path is.
   *
   * Optional on purpose. A stat from an agent that predates this field stays
   * readable, and an absent value means "not reported" rather than "file" — the
   * local adapter supplies that reading, so an agent without it reproduces the
   * behaviour it had before this field existed instead of failing validation.
   */
  readonly type?: RemotePathKind
}

/** One line window of a remote text file. */
export interface RemoteFileText extends RemoteFileStat {
  readonly offset: number
  readonly lines: number
  readonly text: string
  readonly eof: boolean
}

/** One byte window of a remote file, base64-encoded on the wire. */
export interface RemoteFileBytes extends RemoteFileStat {
  readonly offset: number
  readonly data: string
  readonly eof: boolean
}

/** One direct child of a remote directory. */
export interface RemoteFileEntry {
  readonly name: string
  readonly type: RemotePathKind
  readonly size?: number
}

/** One remote directory listing. */
export interface RemoteFileListing {
  readonly path: string
  readonly entries: readonly RemoteFileEntry[]
  readonly truncated: boolean
}

/** One remote directory in the workspace-creation picker. */
export interface RemoteDirectoryEntry {
  readonly name: string
  readonly path: string
}

/** Child directories for the workspace-creation picker. */
export interface RemoteDirectoryListing {
  readonly path: string
  readonly parent: string
  readonly entries: readonly RemoteDirectoryEntry[]
  readonly truncated: boolean
}

/** One file/directory invalidation frame. */
export type RemoteFileWatchFrame = {
  readonly kind: 'ready'
} | {
  readonly kind: 'change'
  readonly change: {
    readonly absolutePath: string
    readonly version: string
  } | {
    readonly absolutePath: string
    readonly absent: true
  }
}

/**
 * One workspace-wide search by entry name or workspace-relative path.
 *
 * The shape mirrors the Host's `WorkspaceFileSearchRequest` so a local Session
 * and a mirrored one answer the same browser panel identically. Matching rules
 * are the Host's: a query without `/` is a case-insensitive substring of an
 * entry name anywhere below the root, a query with `/` is one of a
 * workspace-relative path. An exclusion without `/` names an entry at any
 * depth; one with `/` names an exact workspace-relative path.
 */
export interface RemoteFileSearchRequest {
  /**
   * Absolute directory on the remote host to search under.
   *
   * The Host adapter resolves the mirrored workspace to this path, so the agent
   * never has to guess a root from a Session identity it does not hold. It is
   * required rather than defaulted: an omitted root would silently search
   * something the caller did not name.
   */
  readonly path: string
  /** Non-empty query, already trimmed by the caller. */
  readonly query: string
  /** Workspace-relative paths or bare names to leave out. */
  readonly excludedPaths?: readonly string[]
  /** Whether names beginning with `.` participate. */
  readonly includeHidden?: boolean
  /** Whether ignore files (`.gitignore`, `.ignore`) narrow the walk. */
  readonly respectGitignore?: boolean
}

/** What one search hit resolves to. */
export type RemoteFileSearchEntryType = RemotePathKind

/** One entry a workspace search found. */
export interface RemoteFileSearchMatch {
  /** `/`-joined path relative to the workspace root; never empty. */
  readonly path: string
  readonly type: RemoteFileSearchEntryType
}

/**
 * Outcome of one workspace search.
 *
 * The two flags are independent on purpose: `truncated` means matches were cut
 * at the result cap, `incomplete` means the walk stopped at its entry budget or
 * hit an unreadable subtree, so the absence of a match is not proof of absence.
 * A caller that collapses them tells the user "no results" when the truth is
 * "we did not finish looking".
 */
export interface RemoteFileSearchResult {
  /** Matching entries plus the directories inferred as their ancestors. */
  readonly matches: readonly RemoteFileSearchMatch[]
  readonly truncated: boolean
  readonly incomplete: boolean
}
