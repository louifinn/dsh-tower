# Execution workflow: Matt Pocock skills × Tower

This repository uses two workflows together. They are not alternatives: the **Matt Pocock skills** own thinking, planning, review discipline and retros; **Tower** owns delivery — isolated worktrees, scope fences, review gates, merges and durable mission state. **GitHub Issues** is the single source of truth for what is planned, in progress, blocked and shipped.

## Who owns what

| Stage | Owner | Artifact |
|---|---|---|
| Intake | Matt Pocock `/triage` for raw external reports; milestones + `P*`/`area/*` labels for self-authored findings | issue with owner-facing state |
| Plan | `/to-spec` → `/to-tickets` (or an existing issue whose acceptance criteria are already ticket-shaped) | spec issue, tickets with native `blocked_by` edges |
| Execute | `/implement-spec` subagents for one-session waves; **Tower missions** for parallel or long-lived work | integration branch + PRs, or mission worktrees + merge gate |
| Build each unit | `/tdd` inside the ticket/mission | failing test first, then green |
| Verify | gates + required CI checks + `/code-review` (Standards + Spec) | green PR with two-axis review |
| Land | protected `main`, four-line PR body, `verified-by:`/`commit:` closure | merged PR, closed issues |
| Release | `release:prepublish` gate, `release:check` tag guard, CHANGELOG, COMPATIBILITY; publish only when planned | tag-only or published release |
| Learn | `/retro`; mechanical findings become checks, judgement becomes standards | CONTRIBUTING/AGENTS/scanner updates |

## The flow

1. **Intake.** Raw external bug reports and feature requests go through `/triage` (they are not ours). Findings we file ourselves (audits, retros) skip triage and get a priority, an area and a milestone; they are already acceptance-criteria-shaped.
2. **Plan.** Multi-session work goes `/to-spec` → `/to-tickets`. Tickets are tracer bullets with native blocking edges; the frontier is whatever has no open blockers. Small work may skip the spec when the issue already states acceptance criteria (e.g. a patch ticket).
3. **Choose the orchestrator.**
   - **One-session wave (≤3 tickets, mostly independent):** `/implement-spec`-style: an integration branch, one implementer subagent per ticket in its own worktree, merger merges to the integration branch, one PR to `main`.
   - **Parallel or long-lived wave (architecture epics, >3 tickets, review needed):** **Tower**. `tower.repo.init` → `tower.mission.plan` with one mission per ticket, `scope` = the ticket's write fence, `deps` = the ticket's blocking edges → `tower.agent.spawn` a worker per mission → optional reviewer (`tower-reviewer`) → `tower.mission.merge` (gate checks scope, branch freshness, review, tasks) → `tower.repo.teardown`. Tower's persistent state makes the wave resumable after a restart.
   - Never run both orchestrators over the same files at once.
4. **Build.** Each unit starts with `/tdd`: one failing test, then the implementation, then the next slice. Commit messages carry `Refs #n`; the completing commit uses `Fixes #n`. Workers do not merge; they hand off a branch.
5. **Verify before landing.** Run `npm test` (`npm run test:shards` on a constrained Windows host, or when several agents share the machine: the same files in sequential batches of 25, bounded so untouched files do not go red under load; CI still runs `npm test` inside `npm run check`), `npm run test:property`, `npm run support:check`, `npm run docs:check`, all nine `docs:check:generated*` checks (`docs:check:generated` for the error reference, then `:tools`, `:config`, `:events`, `:blockers`, `:types`, `:components`, `:locale`, `:shapes`), `npm run pack:check`, `npm run architecture:check`, `npm run types:coverage`, `npm run types:strict:check`, `npm run types:check` (all three tsconfigs: `tsconfig.json`, `tsconfig.strict.json`, `tsconfig.types.json` via `types:check:declarations`), `npm run domain:check`. Bundle changes also run `npm run smoke:mount`. CI must be green on all four required checks (`mount`, `test (24.9)`, `test (25)`, `test (24.9, windows)`); the two-step branch-protection cutover is complete, so those are the only required contexts. Then `/code-review` runs both axes on the diff (Standards against CONTRIBUTING/architecture docs, Spec against the ticket); every finding is fixed in the same PR or explicitly deferred with a reason.
6. **Land.** PR body follows the four-line contract (failure mode → change → test that fails without it → blast radius). `main` is protected: PR + required checks, admins included, no force-push. A closure comment carries `verified-by: <test file>` and `commit: <sha>`; `npm run audit:issues` flags closures whose evidence is missing.
7. **Release.** The release claim is mechanical: `npm run release:check` prints the describe/previous-tag facts and, on a tag push, fails closed unless the tag is an annotated `v<version>` object in HEAD's history, the tree is clean, the version moved past the previous tag, the CHANGELOG carries a non-empty section for that version, and the support manifest agrees with its restatements. On a tag push the canonical workflow force-fetches the pushed tag ref before the check, because `actions/checkout` otherwise fetches the tag's commit into `refs/tags/<tag>` (`fetch-tags: false`) and the annotated object is lost; `npm run workflow:check` requires that restore step. The prepublish gate (`npm run release:prepublish`, wired through `prepublishOnly`) runs the same claim plus the support manifest, the generated-docs checks and `pack:check` before `npm publish`; it is read-only and offline. Releases are either **tag-only** (version + changelog + compatibility row + annotated tag; no npm publish, no GitHub Release) or **published** (adds the human `npm publish --tag latest` with 2FA, `dist-tags` verification, then the GitHub Release). The mode is recorded in the milestone/plan.
8. **Learn.** After a release (or a wave that went sideways) run `/retro`: mechanical mistakes become deterministic checks (scripts, CI jobs, preflight), judgement calls become written standards. Periodically run `/improve-codebase-architecture` for deepening opportunities and `/domain-modeling` to keep the vocabulary and ADRs (2.3.0) honest.

## Decision table

| Situation | Flow |
|---|---|
| Raw external issue | `/triage` → then plan |
| Design question you cannot settle on paper | `/grill-with-docs`, detour through `/prototype` if it needs a runnable answer |
| Multi-session feature | `/to-spec` → `/to-tickets` → `/implement-spec` |
| Small fix with acceptance criteria | ticket → `/implement` (+ `/tdd`) |
| Architecture epic / parallel missions | Tower plan → missions → review gate → merge |
| Something broken, cause unknown | `/diagnosing-bugs` (tight red loop first) |
| Repeated mistakes | `/retro` → checks/standards |
| Release | release plan: tag-only or publish |

## Invariants

- One ticket per PR series; a branch never touches two tickets.
- Tracked blocking edges, not prose: work only the frontier.
- Tower missions: `scope` is the write fence, a mission that outgrows it is re-scoped, not silently widened; the workspace lock keeps one Tower session per repository.
- Human-only gates: npm publish/2FA, branch-protection changes, anything behind a third-party credential. Stop and hand over rather than inventing a credential path.
- Context hygiene: keep planning in one window until tickets exist; start each implementation unit from the ticket, not from the previous unit's context.

## Agent call shapes and Windows shell traps

A cache of the current tool contracts and this machine's shells, one line per trap: symptom → working form. Prune an entry when its trap stops existing; add a new one in the same change that works around it. Reached from `AGENTS.md` through its `docs/agents/workflow.md` pointer.

### Tower tools

All Tower actions run through the sole `tower_script` tool using strict camelCase `tower.<resource>.<verb>({ ... })` methods. Legacy snake_case names, `op` selectors and the old direct tools are not accepted.

- Spawned child gets only the automatic role briefing (or `prompt`/`briefing` is refused as undeclared) → pass the task text in `instructions`: `tower.agent.spawn({ missionId: "M1", instructions: "Read #313 and implement it." })` inside `tower_script`.
- A reviewer is spawned as a worker → set `role: "reviewer"` explicitly (the default is `"worker"`): `tower.agent.spawn({ missionId: "M1", role: "reviewer", instructions: "Review the branch for X." })`; the mission must be `completed`.
- Bulk mission updates are strict nested camelCase: `tower.mission.updateMany({ missions: [{ missionId: "M1", status: "paused", pauseCause: "user", note: "why" }, { missionId: "M2", taskAdd: ["..."] }] })`. Each item requires `missionId`; `id`, snake_case keys, unknown keys and single-mission-only controls are refused before translation. Use `tower.mission.update({ missionId: "M1", ... })` for one mission.
- `taskAdd` is refused for length → pass 1–20 non-empty strings: `tower.mission.update({ missionId: "M1", taskAdd: ["Write the section", "Run the docs checks"] })`; completed, merged or abandoned missions cannot take new tasks.
- Automatic events replace waits in 3.0.0 (ADR 0025): there is no wait/poll method. `tower.mission.complete`, `tower.mission.merge`, `tower.verify.run` and `tower.test.run` default to durable async jobs and return `{ ok: true, detached: true, fields: { jobId } }`; pass `async: false` for the synchronous result, then read job state with `tower.job.list({})` / `tower.job.get({ jobId })` and the durable inbox notice.
- `tower.finding.report` requires non-empty `type` (`bug`/`improve`/`vuln`/`idea`), `title`, `summary`, `details` and `suggestedFix`: `tower.finding.report({ type: "bug", title: "…", summary: "…", details: "…", suggestedFix: "…" })`. Read/filter with `tower.finding.list({...})`; update with `tower.finding.update({ id, status, note, fixCommit, resolvedBy })`.
- The facade derives the actor from the session. Never pass `actor`, `role` overrides or legacy `op`/`action` keys; the generated bindings already omit tower-only methods from worker/reviewer/survey roles.
- A worker cannot fold review notes. From the tower session use `tower.mission.foldNotes({ missionId: "M1" })`; bulk forms and workers are refused.
- `tower.repo.teardown` rejects `missionIds` and has no per-mission argument → it acts on eligible terminal worktrees; keep some with the `exclude` array: preview `tower.repo.teardown({ dryRun: true, exclude: ["M1", "M2"] })`, then `tower.repo.teardown({ exclude: ["M1", "M2"] })`; `force: true` covers dirty worktrees (live agents are always kept).
- `tower.repo.teardown` keeps a checkout carrying an unrecorded `node_modules` junction → only the junction recorded by `spawn.nodeModules: "link"` is unlinked automatically; remove a hand-made link first with `cmd /c rmdir "<worktree>\node_modules"` (the link, not its target), then rerun teardown.
- Scope widen flags are tower-only and single-mission: `tower.mission.update({ missionId: "M1", scope: ["docs/**"], widen: { mode: "defer-conflicts", keepStatus: true } })`.
- Positional top-level `reason` is undeclared → use `note`: `tower.mission.update({ missionId: "M1", status: "abandoned", note: "why" })`.
- A merge-gate check is needed → `tower.mission.preflight({ missionId: "M1" })` inside `tower_script`.
- `tower.review.submit` findings are structured objects, never prose or bare strings → pass `findings: []` for a clean verdict, or `findings: [{ severity: "p2", file: "docs/agents/workflow.md", line: 42, requirement: "..." }]`; a later round copies an open `id` with `status: "fixed"` and a `note`.

### Windows shells and `gh`

- `npm run <script> -- --flag` breaks on Windows PowerShell: after `--`, PowerShell drops the separator; npm then consumes `--flag` as its own config, so the script receives bare positional values or nothing and exits with a usage error (for example `npm run perf:gate -- --report report.json` exits 2). CI bash hides the failure. → call the script directly with `node scripts/<tool>.mjs --flag`: `node scripts/perf-gate.mjs --report report.json`, `node scripts/bench-tools.mjs --json perf-report.json`, or for flags forwarded to `node --test` use the script's own separator, `node scripts/test-shards.mjs -- --test-concurrency=1`. Direct `node scripts/...` works in PowerShell, cmd and bash. Keep the npm form only in an explicitly bash/CI-only note that states this PowerShell caveat and gives the direct-node alternative; `node scripts/check-docs.mjs` rejects any unqualified current example.

- `node -e '...'` in PowerShell mangles quotes, regex, `#` or non-ASCII and may exit 1 with no message → write the script with a file-writing tool to `.git/<name>.mjs` in the main checkout, or to `"$env:TEMP\<name>.mjs"` in a linked worktree (where `.git` is a file), and run `node <path>`; keep anything with quotes, regex, `#` or non-ASCII out of `node -e`.

- A bash heredoc (`<<'EOF'`) fails in PowerShell → write the multi-line text to `.git/<name>.md` in the main checkout, or `"$env:TEMP\<name>.md"` in a linked worktree, and pass the path, or use PowerShell's `@' ... '@` here-string.

- `gh issue close <n> --body-file <file>` is refused (the flag does not exist on `close`) → post the file as a comment, then close: `gh issue comment <n> --body-file <path>` then `gh issue close <n> --reason completed` (for the body file, `.git/<name>.md` works in the main checkout and `"$env:TEMP\<name>.md"` in a linked worktree); a short closing comment can use `gh issue close <n> --comment "..." --reason completed`.

- `gh pr view --json title,state` prints raw JSON in PowerShell, and an unquoted or multi-line `--jq` breaks → add a quoted single-line jq or parse the JSON: `gh pr view 123 --json title,state --jq '{title, state}'` or `(gh pr view 123 --json title,state | ConvertFrom-Json).title`; for checks use `gh pr checks 123 --jq '.[0].name'` (single line, quoted).
