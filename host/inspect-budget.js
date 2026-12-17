// #349: shared cooperative budget for bounded read views (diff/doctor).
//
// A budget is a monotonic deadline over one read call. `signal` aborts the Git
// children and filesystem waits that accept it; cooperative loops consult
// `expired` before starting the next costly probe, and name what they skipped.
// The deadline is never a reason to fabricate data: a view that exhausts it
// returns its partial facts with explicit degraded / budgetExceeded markers.
// A real timer aborts in-flight work; deterministic tests may advance an
// injected `now` clock instead.
export const DOCTOR_BUDGET_MS = 10_000

/**
 * @param {{ budgetMs?: number, now?: () => number, signal?: AbortSignal | null, timer?: boolean }} [options]
 */
export function createInspectBudget(options = {}) {
  const raw = Number(options.budgetMs)
  const budgetMs = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DOCTOR_BUDGET_MS
  const now = typeof options.now === 'function' ? options.now : Date.now
  const startedAt = now()
  const controller = new AbortController()
  let exceeded = false
  let phase = null
  /** @type {string[]} */
  const skipped = []
  let timer = null
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new Error('inspect budget elapsed'))
  }
  if (options.timer !== false && now === Date.now) {
    timer = setTimeout(abort, budgetMs)
    timer?.unref?.()
  }
  if (options.signal && typeof options.signal.addEventListener === 'function') {
    if (options.signal.aborted) abort()
    else options.signal.addEventListener('abort', abort, { once: true })
  }
  const elapsed = () => Math.max(0, now() - startedAt)
  const remaining = () => Math.max(0, budgetMs - elapsed())
  return {
    budgetMs,
    startedAt,
    signal: controller.signal,
    get expired() {
      return exceeded || elapsed() >= budgetMs || controller.signal.aborted
    },
    get phase() {
      return phase
    },
    get skipped() {
      return [...skipped]
    },
    elapsed,
    remaining,
    /** Record that `where` ran out of budget; the first phase is kept as the cause. */
    markExceeded(where) {
      if (!exceeded) {
        exceeded = true
        phase = String(where ?? 'unknown')
      }
      abort()
    },
    /** Record one named check/unit the budget prevented. */
    skip(where) {
      skipped.push(String(where))
      this.markExceeded(where)
    },
    dispose() {
      if (timer !== null) clearTimeout(timer)
      if (options.signal && typeof options.signal.removeEventListener === 'function') {
        options.signal.removeEventListener('abort', abort)
      }
    },
  }
}

/**
 * Top-level explicit markers for a degraded doctor result. Only returned when
 * the budget was actually exceeded, so a normal report keeps its exact shape.
 * @param {ReturnType<typeof createInspectBudget>} budget
 */
export function budgetDegradeFields(budget) {
  return {
    truncated: true,
    degraded: true,
    budgetExceeded: true,
    degradedReason: `doctor budget ${budget.budgetMs}ms exhausted during ${budget.phase ?? 'doctor'}`,
    budgetMs: budget.budgetMs,
    elapsedMs: budget.elapsed(),
    skippedChecks: budget.skipped,
  }
}

/**
 * The warn row for an orphan-worktree inventory stopped by the doctor budget,
 * or null when the inventory completed normally. Kept here so the large
 * doctor-acceptance module stays inside its size ceiling.
 * @param {any} inventory
 * @param {any} error
 * @param {any} budget
 * @param {string} action
 */
export function orphanBudgetRow(inventory, error, budget, action) {
  if (budget && error && budget.expired) {
    budget.skip('worktrees-orphans')
    return {
      id: 'worktrees-orphans',
      status: 'warn',
      detail: 'not checked: the doctor budget expired while listing registered worktrees; this partial report is not a clean pass',
      action,
    }
  }
  if (inventory?.truncated === true) {
    budget?.skip('worktrees-orphans')
    return {
      id: 'worktrees-orphans',
      status: 'warn',
      detail: `doctor budget expired while inventorying registered worktrees (${inventory.decisions.length} classified before stopping); this partial inventory is not a clean pass and nothing was removed`,
      action,
    }
  }
  return null
}

/**
 * The explicit warn-only row a degraded doctor appends so a reader of `checks`
 * alone can see that the report is partial and which work did not run.
 * @param {ReturnType<typeof createInspectBudget>} budget
 */
export function budgetDegradeRow(budget) {
  const skipped = budget.skipped
  const names = skipped.length > 0 ? `; skipped: ${skipped.slice(0, 12).join(', ')}${skipped.length > 12 ? `, +${skipped.length - 12} more` : ''}` : ''
  return {
    id: 'budget',
    status: 'warn',
    detail: `doctor exceeded its ${budget.budgetMs}ms read budget during ${budget.phase ?? 'doctor'} after ${budget.elapsed()}ms; this report is partial${names}`,
    action: 'inspect the checks that ran; retry after the repository is quieter or pass a larger budget through the embedder; a partial doctor report is never a clean bill of health',
  }
}
