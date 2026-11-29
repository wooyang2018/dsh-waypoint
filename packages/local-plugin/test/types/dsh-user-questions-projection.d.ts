/**
 * Types for `@deepseek-ai/dsh-user-questions/src/projection.ts`.
 *
 * The dependency's `exports` map lists `./src/*` — which is how the fold is
 * reachable at all — but no built `./projection` subpath, so importing it hands our
 * program the dependency's **source**. That source references an optional peer this
 * workspace does not install (`@deepseek-ai/dsh-tool-executor-ptc/types`) and an
 * event variant newer than the pinned DSH release, and those errors would land in
 * our own typecheck.
 *
 * This file supplies the types only; the runtime import is unchanged. If a future
 * DSH release exports `./projection`, delete this file, the `paths` entry in
 * `tsconfig.test.json` and the comment beside the import in
 * `test/node/mirror-question-anchor.test.ts`.
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { UserQuestionProjectionView } from '@deepseek-ai/dsh-user-questions/types'

/** Fold a Session log into the question rows the anchor seeds a mirrored turn from. */
export declare function foldUserQuestions(events: readonly SessionEvent[]): UserQuestionProjectionView
