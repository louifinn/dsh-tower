// Spawn-time repository identity helpers (#274).
//
// The parent's canonical common dir is recorded on the roster row as the
// expected identity for its worker/reviewer. Child-side tool dispatch compares
// the child's resolved cwd common dir with that recorded value before any tool
// handler executes; a mismatched child is refused with repo-invalid.
import path from 'node:path'

/** Canonical common dir of the parent repository, with a resolved fallback. */
export async function canonicalCommonDir(tower) {
  const canonical = tower?.deps?.ownership?.canonicalPath
  if (typeof canonical !== 'function') return path.resolve(tower.commonDir)
  try {
    return await canonical(tower.commonDir)
  } catch {
    return path.resolve(tower.commonDir)
  }
}
