// Test-only compatibility for pre-#274/#277 fixtures.
//
// Existing tests call repo-scoped tools with a `repoRoot` argument and no
// session cwd in their mock exec. Since 3.0.0 (#277) `repoRoot` is not a tool
// input: a real call carrying it is refused as an undeclared key. This wrapper
// treats the legacy fixture argument as the session cwd (the only repository
// identity) and strips it before the real tool runs, so the fixture exercises
// the cwd-only contract. New identity-matrix and repoRoot-removal tests pass
// exec cwd explicitly and use the unwrapped tools.
export function wrapToolWithRepoRootCwd(tool) {
  if (!tool || typeof tool.execute !== 'function' || tool.__repoRootCwdWrapped === true) return tool
  const execute = tool.execute
  return {
    ...tool,
    __repoRootCwdWrapped: true,
    async execute(args, exec) {
      const legacy = args && typeof args === 'object' && Object.hasOwn(args, 'repoRoot')
      const repoRoot = legacy && typeof args.repoRoot === 'string' && args.repoRoot.trim().length > 0 ? args.repoRoot : null
      if (!legacy) return execute.call(this, args, exec)
      const rest = { ...args }
      delete rest.repoRoot
      if (repoRoot === null || !exec?.agent) return execute.call(this, rest, exec)
      const header = exec.agent.session?.header
      const nextHeader = { ...(header ?? {}), cwd: repoRoot }
      try {
        exec.agent.session = { ...(exec.agent.session ?? {}), header: nextHeader }
      } catch {
        // frozen fixture agent: fall back to a copy
      }
      const nextExec = exec.agent.session?.header?.cwd === repoRoot
        ? exec
        : {
            ...exec,
            agent: {
              ...exec.agent,
              session: { ...(exec.agent.session ?? {}), header: nextHeader },
            },
          }
      return execute.call(this, rest, nextExec)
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
