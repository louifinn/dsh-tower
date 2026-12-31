// #418/#470 Host foreground wrapper shared by every tool/facade call.
// It holds the Tower-owned background serialization gate alongside the
// existing cleanup foreground section, so automatic scheduler ticks and
// roster-watchdog progress writes cannot commit beside a mutating foreground
// operation that is preparing or provisioning from a state revision.
// @ts-check
import { beginForeground, endForeground } from '../app/foreground-gate.js'
import { withForegroundCleanup } from './cleanup-runtime.js'

/**
 * @template T
 * @param {any} tower
 * @param {any} cleanupRuntime
 * @param {boolean} mutating
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
export async function withForegroundWork(tower, cleanupRuntime, mutating, operation) {
  if (!mutating) return withForegroundCleanup(tower, cleanupRuntime, operation)
  let held = false
  try {
    await beginForeground(tower)
    held = true
  } catch {
    held = false
  }
  try {
    return await withForegroundCleanup(tower, cleanupRuntime, operation)
  } finally {
    if (held) {
      try {
        endForeground(tower)
      } catch {
        // leaving foreground mode is advisory; the operation already settled
      }
    }
  }
}
