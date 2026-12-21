// Human-answer automatic events for the real synchronous question paths
// (ADR 0025, #357): artifact acceptance, ownership takeover and authorized
// git-init. Pure identity derivation lives here so a retry of the same
// answered question in the same turn maps to the same stable answer id; the
// durable event/notice commit stays in app/auto-events.js.
// @ts-check
import { createHash } from 'node:crypto'
import { flushPendingAutomaticWakes } from './auto-event-wake.js'

/** Turn identities seen in this process. A signal object is one tool turn. */
const signalScopes = new WeakMap()
let nextSignalScope = 0

/** @param {any} exec */
function turnScope(exec) {
  const explicit = exec?.turnId ?? exec?.turn?.id ?? exec?.turn
  if (typeof explicit === 'string' || typeof explicit === 'number') return `turn:${String(explicit)}`
  // Facade handlers see a composite cancellation signal (Host turn OR VM
  // controller/timeout). `turnSignal` carries the stable Host turn identity so
  // retries in one turn dedupe even though cancellation has two sources.
  const signal = Object.hasOwn(exec ?? {}, 'turnSignal') ? exec.turnSignal : exec?.signal
  if (signal !== null && (typeof signal === 'object' || typeof signal === 'function')) {
    let id = signalScopes.get(signal)
    if (id === undefined) {
      nextSignalScope += 1
      id = nextSignalScope
      signalScopes.set(signal, id)
    }
    return `signal:${id}`
  }
  // Direct/embedder calls without a Host turn signal: still deterministic for
  // the same asking agent and question context.
  return `static:${String(exec?.agent?.id ?? '')}`
}

/**
 * Stable id for one answered-question occurrence. Depends on the asking turn,
 * asking agent, question id, bounded answer value and the caller's question
 * binding (for example mission+tip); never on state revision or wall clock.
 * Retrying the same interaction reuses the id and dedupes; a new turn or a
 * different answer produces a new id.
 * @param {any} exec
 * @param {{ questionId: string, answer: string, binding?: string }} input
 * @returns {string}
 */
export function questionAnswerId(exec, input) {
  const material = JSON.stringify([
    turnScope(exec),
    String(exec?.agent?.id ?? ''),
    String(input?.questionId ?? ''),
    String(input?.answer ?? ''),
    String(input?.binding ?? ''),
  ])
  return `ans-${createHash('sha256').update(material).digest('hex').slice(0, 32)}`
}

/**
 * Record a real human answer for the asking agent, then drain its one
 * best-effort wake after the event/notice transaction has released the lock.
 * The wake is the standard idle→followup / busy→steer attempt; an absent,
 * cold or unavailable agents service is notice-only. Returned outcome is
 * `{ event, notice, created }`; a duplicate stable answer id returns the
 * original row with `created:false` and makes no second attempt.
 * @param {any} ctx Cordis context (optional agents registry for the wake)
 * @param {any} tower Tower instance that asked the question
 * @param {any} exec tool execution carrying the asking agent and turn signal
 * @param {{ questionId: string, answer: string, binding?: string, missionId?: string | null, at?: number, disposed?: boolean }} input
 */
export async function recordQuestionAnswer(ctx, tower, exec, input) {
  const questionerAgentId = exec?.agent?.id === undefined || exec?.agent?.id === null ? '' : String(exec.agent.id)
  const questionId = String(input?.questionId ?? '')
  const answer = String(input?.answer ?? '')
  const answerId = questionAnswerId(exec, { questionId, answer, binding: String(input?.binding ?? '') })
  const outcome = await tower.recordHumanAnswer(
    {
      questionerAgentId,
      questionId,
      answer,
      answerId,
      missionId: typeof input?.missionId === 'string' ? input.missionId : null,
    },
    Number.isFinite(input?.at) ? { now: input.at } : {},
  )
  if (outcome.created) {
    await flushPendingAutomaticWakes(ctx, tower, { disposed: input?.disposed === true })
  }
  return outcome
}
