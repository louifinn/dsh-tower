// Process-local repository identity observations for spawned children (#274).
//
// The durable expectation lives on the roster row (`expectedCommonDir`). These
// bounded maps let the child-side assertion name the parent repository even when
// a mismatched child cwd resolves to a foreign repository that does not carry
// the parent's state. Host/tower.js records direct recordSpawn calls too.
const CHILD_EXPECTATIONS = new Map()
const SESSION_REPOS = new Map()

/** Test hook: clear process-local identity observations between fixtures. */
export function __testResetRepoIdentity() {
  CHILD_EXPECTATIONS.clear()
  SESSION_REPOS.clear()
}

/** Record the expected parent common dir for a spawned child. */
export function rememberChildRepo(agentId, expectedCommonDir) {
  if (agentId === undefined || agentId === null) return
  if (typeof expectedCommonDir !== 'string' || expectedCommonDir.trim().length === 0) return
  CHILD_EXPECTATIONS.set(String(agentId), expectedCommonDir)
}

/** Record a confirmed main-session identity for later child lineage checks. */
export function rememberSessionRepo(agentId, identity) {
  if (agentId === undefined || agentId === null) return
  CHILD_EXPECTATIONS.delete(String(agentId))
  SESSION_REPOS.set(String(agentId), {
    commonDir: identity.commonDir,
    mainRoot: identity.mainRoot ?? identity.root,
  })
}

/** Expected common dir recorded for a spawned child, or null. */
export function globalChildExpectation(agentId) {
  if (agentId === undefined || agentId === null) return null
  const raw = CHILD_EXPECTATIONS.get(String(agentId))
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null
}

/** Main-session identity observed in this process, or null. */
export function sessionRepoExpectation(agentId) {
  if (agentId === undefined || agentId === null) return null
  return SESSION_REPOS.get(String(agentId)) ?? null
}
