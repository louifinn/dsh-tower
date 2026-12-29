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
export const PLAN_ATTEMPT_EVIDENCE_REFS_MAX = 16
export const PLAN_ATTEMPT_QUARANTINE_MAX = 100
