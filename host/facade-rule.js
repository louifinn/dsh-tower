// rule.set: the tower-only, human-gated operating-rule edit (ADR 0026/0027).
//
// M324 owns the profile model-pool schema and the volatile config plumbing.
// This module wires the facade gate now: tower role only, only when
// spawn.agentCanEditRule is explicitly true, text-only input, optional human
// approval (default required), a stable human.answer event for an approved
// answer, Host settings persistence, and a Tower activity audit record.
// @ts-check
import { createHash } from 'node:crypto'
import { TowerToolError } from '../domain/errors.js'
import { RULE_TEXT_MAX_CHARS } from '../domain/routing/model-pool.js'
import { runtimeConfig } from './config.js'
import { recordQuestionAnswer } from './human-answer-events.js'
import { assertNotCancelled, isCancelled } from './tool-deadline.js'

export const RULE_QUESTION_ID = 'tower-rule-set'
export const RULE_APPROVE = 'Update rule'
export const RULE_REJECT = 'Keep current rule'

/** @param {string} text */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * @param {any} answer
 * @returns {{ approved: boolean, reason: string | null }}
 */
function interpretAnswer(answer) {
  const list = Array.isArray(answer?.answers) ? answer.answers : Array.isArray(answer) ? answer : []
  const exact = list.find((item) => item?.id === RULE_QUESTION_ID)
  const choice = exact ?? (list.length === 1 && list[0]?.id === undefined ? list[0] : undefined)
  if (choice === undefined) return { approved: false, reason: 'unanswered' }
  const selected = Array.isArray(choice.selected) ? choice.selected : []
  if (selected.length === 1 && selected[0] === RULE_APPROVE && !choice.custom) return { approved: true, reason: null }
  return { approved: false, reason: 'declined' }
}

/**
 * Execute one rule.set call after the facade dispatcher has checked the tower
 * role and the strict `{ text }` input. Returns an action payload; approval
 * refusals are thrown as TowerToolError and normalized to ok:false by the
 * dispatcher.
 * @param {any} ctx
 * @param {{ exec: any, tower: any, actor: any, input: { text: string } }} options
 */
export async function runRuleSet(ctx, { exec, tower, actor, input }) {
  const live = runtimeConfig()
  const spawn = live?.spawn ?? {}
  if (spawn.agentCanEditRule !== true) {
    throw new TowerToolError(
      'not-authorized',
      'rule.set refused: spawn.agentCanEditRule is not enabled in this profile; only the profile operator can allow the tower to edit the operating rule',
    )
  }
  const text = typeof input.text === 'string' ? input.text : ''
  if (text.length > RULE_TEXT_MAX_CHARS) throw new TowerToolError('invalid-argument', `rule.set text must be at most ${RULE_TEXT_MAX_CHARS} characters`)
  const rule = spawn.rule && typeof spawn.rule === 'object' ? spawn.rule : {}
  const requireApproval = rule.requireApproval !== false
  const previousText = typeof rule.text === 'string' ? rule.text : ''
  const previousHash = sha256(previousText)
  const textHash = sha256(text)
  const at = Date.now()
  let approval = { required: requireApproval, approved: !requireApproval }

  if (requireApproval) {
    const questions = typeof ctx?.get === 'function' ? ctx.get('userQuestions') : undefined
    if (!questions || typeof questions.ask !== 'function') {
      throw new TowerToolError(
        'approval-unavailable',
        'rule.set needs human approval through the DSH userQuestions service, which this profile does not expose; no config was changed and the rule is never auto-approved',
      )
    }
    let answer
    try {
      answer = await questions.ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [
          {
            id: RULE_QUESTION_ID,
            header: 'Tower operating rule',
            question: 'Update the enabled Tower operating-rule text?',
            detail: `The tower asked to replace the operating-rule text (${previousHash.slice(0, 12)} -> ${textHash.slice(0, 12)}). Only text changes; enabled state and permissions are not editable here.`,
            options: [
              { id: RULE_APPROVE, label: RULE_APPROVE, description: 'Persist the new operating-rule text in this profile.' },
              { id: RULE_REJECT, label: RULE_REJECT, description: 'Change nothing; the current rule stays.' },
            ],
          },
        ],
      })
    } catch (error) {
      const code = error?.cause?.code ?? error?.code
      if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || error?.name === 'AbortError' || code === 'ABORT_ERR' || code === 'ASK_TIMED_OUT') {
        throw new TowerToolError('approval-declined', 'rule.set was not approved: the human cancelled or did not answer the rule dialog; no config was changed')
      }
      if (error instanceof TowerToolError) throw error
      throw new TowerToolError('approval-unavailable', `rule.set approval could not be collected: ${String(error?.message ?? error)}; no config was changed`, { cause: error })
    }
    if (exec?.signal?.aborted === true) {
      throw new TowerToolError('approval-declined', 'rule.set was not approved: the turn was aborted before the human answered; no config was changed')
    }
    const decision = interpretAnswer(answer)
    if (!decision.approved) {
      throw new TowerToolError('approval-declined', `rule.set was not approved (${decision.reason}); no config was changed`)
    }
    approval = { required: true, approved: true }
    // ADR 0025/0026: the approved real human answer is recorded with a stable
    // per-occurrence id derived from turn/agent/question/answer/binding.
    await recordQuestionAnswer(ctx, tower, exec, {
      questionId: RULE_QUESTION_ID,
      answer: RULE_APPROVE,
      binding: `rule\u0000${previousHash}\u0000${textHash}`,
      at,
    })
  }

  const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
  if (!settings || typeof settings.mutate !== 'function' || typeof settings.describe !== 'function') {
    throw new TowerToolError(
      'tool-internal',
      'rule.set needs the Host settings service (ctx.settings.describe/mutate) to persist spawn.rule.text; no config was changed',
    )
  }
  // No-approval edits are still cancellable: refuse an already-aborted turn
  // before any Host settings read.
  if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'rule.set', phase: 'settings' })
  let descriptors
  try {
    descriptors = await settings.describe()
  } catch (error) {
    throw new TowerToolError('tool-internal', `rule.set could not read Host settings descriptors: ${String(error?.message ?? error)}; no config was changed`, { cause: error })
  }
  const descriptor = (Array.isArray(descriptors) ? descriptors : []).find((row) => row && (row.ns === 'tower-host' || row.id === 'tower-host'))
  if (!descriptor) {
    throw new TowerToolError('tool-internal', 'rule.set could not find the tower-host settings entry in this profile; no config was changed')
  }
  // The await above may have raced a turn/VM abort; never start the settings
  // mutation after cancellation was observed.
  if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'rule.set', phase: 'settings' })
  try {
    await settings.mutate('tower-host', [{ op: 'set', path: ['spawn', 'rule', 'text'], value: text }], descriptor.revision)
  } catch (error) {
    throw new TowerToolError('tool-internal', `rule.set could not persist spawn.rule.text through Host settings: ${String(error?.message ?? error)}; no rule was changed`, { cause: error })
  }

  const audit = {
    at,
    actor: actor?.name ?? 'tower',
    source: 'tower_script rule.set',
    previousHash,
    textHash,
    previousChars: previousText.length,
    chars: text.length,
    approval: approval.required ? 'approved' : 'not-required',
    approvalRequired: approval.required,
  }
  let auditRecorded = false
  try {
    // Tower's own append-only activity is the audit ledger. Hashes and lengths
    // identify old/new text without copying potentially sensitive prose into
    // every log reader; actor/source/time/approval are structured fields too.
    await tower.appendActivity({
      at,
      type: 'rule',
      text: `rule.set by ${audit.actor} (${audit.source}): ${previousHash.slice(0, 12)} -> ${textHash.slice(0, 12)} (${audit.approval})`,
      audit: {
        actor: audit.actor,
        source: audit.source,
        previousHash,
        textHash,
        previousChars: audit.previousChars,
        chars: audit.chars,
        at,
        approval: audit.approval,
        approvalRequired: audit.approvalRequired,
      },
    })
    auditRecorded = true
  } catch {
    // The settings write is the authoritative change; a missing activity
    // record is reported in the result but never rolls back the config.
  }
  return {
    message: `rule.set stored the new operating-rule text (${textHash.slice(0, 12)}; approval ${audit.approval}).`,
    text,
    previousHash,
    textHash,
    approval: { required: approval.required, approved: true },
    actor: audit.actor,
    source: audit.source,
    at,
    audit: { ...audit, recorded: auditRecorded },
  }
}
