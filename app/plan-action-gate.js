// Process-local action gate for one repository (#263, R424 F326-3).
//
// Scheduled side effects are executed while holding this gate; plan/scheduler
// mutations in the same Host process acquire it too. That makes revalidation
// plus the runtime call atomic with respect to a concurrent hot edit, human
// revise, plan creation, legacy mission update or scheduler pause: an edit
// either commits before the claim (the action is superseded with no side
// effect) or starts after the side effect finishes. The durable state lock is
// still taken inside each operation for cross-process CAS/idempotency.
// @ts-check

/** @type {Map<string, Promise<void>>} */
const tails = new Map()

/** @param {any} tower */
function gateKey(tower) {
  const root = tower && typeof tower.root === 'string' && tower.root.length > 0 ? tower.root : null
  return root ?? tower
}

/**
 * Run `task` in FIFO order for the repository gate. A rejected task never
 * poisons later waiters.
 * @template T
 * @param {any} tower
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export async function withPlanActionGate(tower, task) {
  const key = gateKey(tower)
  const previous = tails.get(key) ?? Promise.resolve()
  /** @type {() => void} */
  let release = () => {}
  const slot = new Promise((resolve) => { release = () => resolve(undefined) })
  const turn = previous.catch(() => {}).then(() => slot)
  tails.set(key, turn)
  await previous.catch(() => {})
  try {
    return await task()
  } finally {
    release()
    if (tails.get(key) === turn) tails.delete(key)
  }
}
