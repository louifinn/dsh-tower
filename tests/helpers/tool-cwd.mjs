// Test-only compatibility for pre-#274 fixtures.
//
// Existing tests call repo-scoped tools with an explicit repoRoot but no session
// cwd in their mock exec. The 3.0 contract requires a session cwd, so these
// fixtures mirror a real caller by placing the mock session at that repoRoot.
// New identity-matrix tests pass exec cwd explicitly and do not use this helper.
export function wrapToolWithRepoRootCwd(tool) {
  if (!tool || typeof tool.execute !== 'function' || tool.__repoRootCwdWrapped === true) return tool
  const execute = tool.execute
  return {
    ...tool,
    __repoRootCwdWrapped: true,
    async execute(args, exec) {
      if (!exec?.agent || typeof args?.repoRoot !== 'string' || args.repoRoot.trim().length === 0) {
        return execute.call(this, args, exec)
      }
      const header = exec.agent.session?.header
      const nextHeader = { ...(header ?? {}), cwd: args.repoRoot }
      try {
        exec.agent.session = { ...(exec.agent.session ?? {}), header: nextHeader }
      } catch {
        // frozen fixture agent: fall back to a copy
      }
      const nextExec = exec.agent.session?.header?.cwd === args.repoRoot
        ? exec
        : {
            ...exec,
            agent: {
              ...exec.agent,
              session: { ...(exec.agent.session ?? {}), header: nextHeader },
            },
          }
      return execute.call(this, args, nextExec)
    },
  }
}

export function withRepoRootCwd(tools) {
  if (!(tools instanceof Map)) return tools
  for (const [name, tool] of [...tools]) {
    tools.set(name, wrapToolWithRepoRootCwd(tool))
  }
  return tools
}
