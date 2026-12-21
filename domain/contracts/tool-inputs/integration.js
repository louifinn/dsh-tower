// tower_merge / tower_rebase / tower_teardown / tower_diff input contracts.
// Pure TypeBox only; no I/O.
//
// #163/#277: no schema advertises or accepts `repoRoot`; since 3.0.0 the
// runtime resolves the calling session's cwd and refuses an undeclared
// `repoRoot` key. Alias fields stay accepted through the tool definitions'
// `aliases` maps but are no longer advertised.
import { Type } from './shared.js'

export const MergeInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1000,
      description: 'Optional timeout for the merge command in milliseconds, including pre-merge hooks (default 15 minutes).',
    }),
  ),
  record: Type.Optional(
    Type.Object(
      {
        reason: Type.String({
          minLength: 1,
          description:
            'Who resolved which review finding, at which commit, and why no clean review covers the tip. Written verbatim into the mission record and the activity log.',
        }),
        commits: Type.Optional(
          Type.Array(Type.String({ minLength: 4 }), {
            description:
              'Commits that already landed in the base and reproduce this branch (e.g. a cherry-pick). Every named commit is verified with git merge-base --is-ancestor before anything is recorded.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
  ),
  // #259 (ADR 0013): opt into a durable background job. Default false keeps
  // every existing synchronous byte; true returns an accepted handle and the
  // outcome arrives as one tower-jobs inbox notice. The job survives the
  // submitting turn interrupt; merge.timeoutMs plus the recorded mergeIntent
  // bound it.
  async: Type.Optional(
    Type.Boolean({
      description:
        'Run as a durable background job (default false returns the synchronous result). Accepted:true returns a running handle; the outcome arrives as one tower-jobs inbox notice. Survives turn interrupt; one merge job per repository, conflicts get job-active.',
    }),
  ),
}, { additionalProperties: false })

export const RebaseInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  externalTip: Type.Optional(
    Type.Boolean({
      description:
        'Read-only inspection: judge the branch by its real tip and report a disagreement with the recorded tip as externalTip (externalTip:false when they agree). Never rebases. Mutually exclusive with adoptTip, continue and abort.',
    }),
  ),
  adoptTip: Type.Optional(
    Type.Boolean({
      description:
        'Re-record the real branch tip as the reviewed/rebased tip in one state write and clear a rebase-conflict blocker, so the next call compares for real. Never touches git; status:"adopted". Mutually exclusive with externalTip, continue and abort.',
    }),
  ),
  continue: Type.Optional(
    Type.Boolean({
      description:
        'Finish a rebase whose conflict tower recorded: runs git rebase --continue with the editor suppressed (or adopts a branch already finished by hand), status:"continued"; a further conflict reports the conflict facts again. Mutually exclusive with externalTip, adoptTip and abort.',
    }),
  ),
  abort: Type.Optional(
    Type.Boolean({
      description:
        'Abandon a recorded rebase conflict: runs git rebase --abort, restores the pre-rebase tip and clears the conflict record and blocker, status:"aborted". Mutually exclusive with externalTip, adoptTip and continue.',
    }),
  ),
}, { additionalProperties: false })

export const TeardownInput = Type.Object({
  force: Type.Optional(Type.Boolean({ description: 'Remove worktrees that contain uncommitted changes (never a live agent).' })),
  exclude: Type.Optional(Type.Array(Type.String(), { description: 'Mission ids to keep.' })),
  orphans: Type.Optional(
    Type.Boolean({
      description:
        'Sweep git worktrees under the worktree root that no mission, sandbox or review record references (default false). State-referenced worktrees, the main checkout and paths outside the root are never touched; only clean checkouts are removed and stale registrations are pruned.',
    }),
  ),
  dry_run: Type.Optional(Type.Boolean({ description: 'Preview remove/keep decisions without changing disk or state.' })),
}, { additionalProperties: false })

export const DiffInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1024, description: 'Patch cap in bytes (default 65536).' })),
}, { additionalProperties: false })
