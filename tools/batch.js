// tower_batch: finite evidence batches.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { BatchInput } from '../domain/contracts/tool-inputs/index.js'
import { BATCH_ACTION } from '../domain/vocabulary.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, summarizeBatch: any, verifyBatchReceiptFiles: any }} deps
 */
export function registerBatchTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, summarizeBatch, verifyBatchReceiptFiles } = deps
  define(ctx, {
    name: 'tower_batch',
    description:
      'Manage finite evidence batches: create freezes missionIds/requiredChecks/receiptPaths, status summarizes members, close verifies every required check and receipt hash, abandon retires a stale open batch. Membership and exclusions are immutable after create; close/abandon never remove missions.',
    parameters: BatchInput,
    // #349: status is a read-only summary; only create/close/abandon mutate.
    board: (args) => args.action !== BATCH_ACTION.status,
    // #259/F297-1: status is a pure read; create/close/abandon still reconcile.
    readOnly: (args) => args.action === BATCH_ACTION.status,
    output: output(SCHEMAS.batch),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      if (args.action === BATCH_ACTION.status) {
        const state = await tower.load()
        const batch = args.batchId
          ? (state.batches ?? []).find((entry) => entry.id === args.batchId)
          : null
        if (args.batchId && !batch) throw new TowerToolError('invalid-argument', `unknown batch "${args.batchId}"`)
        return {
          ok: true,
          action: BATCH_ACTION.status,
          batches: (state.batches ?? []).map((entry) => summarizeBatch(state, entry)),
          ...(batch ? { batch: summarizeBatch(state, batch) } : {}),
          ...(args.batchId ? { summary: summarizeBatch(state, batch) } : {}),
        }
      }
      requireTowerActor(actor, args.action === BATCH_ACTION.create ? 'create a batch' : args.action === BATCH_ACTION.abandon ? 'abandon a batch' : 'close a batch')
      if (args.action === BATCH_ACTION.create) {
        const batch = await tower.createBatch(args, actor.name)
        return { ok: true, action: BATCH_ACTION.create, batch, batches: (await tower.batchStatus()).batches }
      }
      if (typeof args.batchId !== 'string' || args.batchId.trim().length === 0) {
        throw new TowerToolError('invalid-argument', `tower_batch ${args.action} requires batchId`)
      }
      const batchId = args.batchId.trim()
      if (args.action === BATCH_ACTION.abandon) {
        const result = await tower.abandonBatch(batchId, actor.name, /** @type {any} */ (args.reason))
        return { ok: true, action: BATCH_ACTION.abandon, batch: result.batch, blockers: [] }
      }
      const closeState = await tower.load()
      const closeBatch = (closeState.batches ?? []).find((entry) => entry.id === batchId)
      if (closeBatch) {
        const receiptProblems = await verifyBatchReceiptFiles(tower.root, closeBatch, args)
        if (receiptProblems.length > 0) {
          return { ok: false, action: BATCH_ACTION.close, batch: closeBatch, blockers: receiptProblems, checks: [] }
        }
      }
      const result = await tower.closeBatch(batchId, {
        checks: args.checks,
        treeTip: args.treeTip,
        receiptHashes: args.receiptHashes,
      }, actor.name)
      return {
        ok: result.ok,
        action: BATCH_ACTION.close,
        batch: result.batch,
        blockers: (result.blockers ?? []).map((blocker) => ({
          code: blocker.code ?? 'batch-invalid',
          detail: blocker.detail ?? blocker.message ?? String(blocker),
          ...(blocker.cleanup ? { cleanup: blocker.cleanup } : {}),
          ...(blocker.timeout ? { timeout: true } : {}),
        })),
        checks: result.checks ?? [],
      }
    },
  })
}
