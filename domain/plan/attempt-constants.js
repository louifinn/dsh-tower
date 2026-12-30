// Shared vocabulary for the authoritative plan attempt ledger (#445-#448).
// Kept in its own pure module so the attempt record validator, the ownership
// authority and the fence/terminal arbitration module can share one contract
// without a module cycle. Constants are re-exported from attempts.js.
// @ts-check
import { PLAN_SNAPSHOT_NODE_KEYS } from './revisions.js'

export const PLAN_ATTEMPT_LEDGER_FIELD = 'attemptLog'
export const PLAN_ATTEMPT_SEQ_FIELD = 'attemptSeq'
export const PLAN_ATTEMPT_VALUE_MAX = 400
export const PLAN_ATTEMPT_CODE_MAX = 120
export const PLAN_ATTEMPT_ID_MAX = 260
export const PLAN_ATTEMPT_TOKEN_MAX = 200
export const PLAN_ATTEMPT_METADATA_DEFAULT_LIMIT = 20
export const PLAN_ATTEMPT_METADATA_MAX_LIMIT = 100
export const PLAN_ATTEMPT_ROLES = Object.freeze(['worker', 'reviewer'])
export const PLAN_ATTEMPT_OWNERS = Object.freeze(['scheduler', 'manual'])
// #448/#449: active -> fenced (permanent authority revocation) or active -> terminal.
// A fenced attempt is never terminal and never returns to active; #449 confirmed-stop
// evidence may be appended to it, and only that evidence makes replacement eligible.
export const PLAN_ATTEMPT_STATES = Object.freeze(['active', 'fenced', 'terminal'])
export const PLAN_ATTEMPT_OUTCOMES = Object.freeze(['unknown', 'completed', 'failed', 'interrupted', 'cancelled'])
export const PLAN_ATTEMPT_TERMINAL_OUTCOMES = Object.freeze(['completed', 'failed', 'interrupted', 'cancelled'])
export const PLAN_ATTEMPT_DISPATCH_OUTCOMES = Object.freeze(['unknown', 'accepted', 'failed'])
export const PLAN_ATTEMPT_RUNTIME_REF_KEYS = Object.freeze([
  'operationalAttemptId', 'rosterName', 'agentId', 'sessionId', 'turnId', 'requestToken',
])
export const PLAN_ATTEMPT_OWNERSHIP_ACTIONS = Object.freeze(['acquire', 'transfer', 'release'])
// #450: explicit operator choices appended to ownershipHistory of a held manual
// attempt (terminal failed/interrupted/cancelled or fenced-and-confirmed-stopped).
// They release manual ownership to the system scheduler and are the only
// ownership actions allowed after a terminal failure or on a confirmed fence.
export const PLAN_ATTEMPT_OWNERSHIP_CHOICES = Object.freeze(['return-for-retry', 'release-without-retry', 'release-ownership'])
// #451 F370-1: explicit tower-operator recovery action that cancels a scheduler
// claim PROVEN never to have requested a Host launch. It is terminal history
// (`cancelled`), keeps the scheduler owner, and is not a #450 manual release.
export const PLAN_ATTEMPT_UNLAUNCHED_ACTION = 'cancel-unlaunched'
export const PLAN_ATTEMPT_UNLAUNCHED_PROOFS = Object.freeze(['no-operational-attempt', 'operational-attempt-without-reservation'])
export const PLAN_ATTEMPT_OWNERSHIP_ACTION_KINDS = Object.freeze([...PLAN_ATTEMPT_OWNERSHIP_ACTIONS, ...PLAN_ATTEMPT_OWNERSHIP_CHOICES, PLAN_ATTEMPT_UNLAUNCHED_ACTION])
export const PLAN_ATTEMPT_SNAPSHOT_KEYS = Object.freeze(['planRevision', 'role', 'review', ...PLAN_SNAPSHOT_NODE_KEYS].sort())
// #448: durable cancellation request intent recorded with the fence. The Host
// outcome is recorded later and never proves the execution stopped.
export const PLAN_ATTEMPT_CANCELLATION_HOST_OUTCOMES = Object.freeze(['pending', 'requested', 'error', 'timeout', 'unknown'])
// #448: bounded quarantine kinds for rejected late/conflicting/non-owning
// submissions. Quarantine records carry identifiers, digests and bounded
// operator metadata only; never raw prompts, reports, output or transcripts.
export const PLAN_ATTEMPT_QUARANTINE_KINDS = Object.freeze([
  'late-completion', 'late-failure', 'late-interruption', 'late-cancellation',
  'late-review-verdict', 'late-evidence', 'late-acceptance', 'late-merge',
  'conflicting-terminal', 'stale-or-non-owning',
])
/**
 * Historical value of the pre-#453 terminal-receipt evidence-reference cap.
 * #453 removed the count cap: accepted evidence refs are retained complete and
 * never silently dropped. The export remains only for compatibility with
 * callers that interpreted the old numeric bound.
 */
export const PLAN_ATTEMPT_EVIDENCE_REFS_MAX = 16
/**
 * Historical value of the pre-#453 quarantine cap. #453 removed it completely:
 * quarantine history is append-only and retained for the whole cycle/archive
 * regardless of record count. Exported only so existing imports keep working.
 */
export const PLAN_ATTEMPT_QUARANTINE_MAX = 100
