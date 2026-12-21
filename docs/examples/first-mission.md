# Example: first mission, end to end

Assume a repository at `D:\work\demo` with a clean `main` branch and one file `README.md`. Start the session in that directory: since 3.0.0 the session cwd is the only repository identity and there is no `repoRoot` input. DSH must be `0.3.0-rc.2+` with `ctx.ptcRuntime`.

Every model-facing step below is one `tower_script({ code: "..." })` call (the code is shown as JavaScript; DSH tool JSON carries it in `code`). Methods are async, take one strict camelCase object, and return structured reads or `{ ok, output, fields, detached? }` actions.

```js
// 1. Enter Tower mode with the human command, then initialize and plan.
// /tower on
inspect(await tower.repo.init({})) // initializes only the cwd; no repoRoot selector
inspect(await tower.mission.plan({
  missions: [{ title: "Add greeting", scope: ["src/**"], tasks: ["write src/greet.txt", "commit the change"], kind: "build" }],
}))
// plan returns revision + missions; the new mission id is M1.
```

Spawn the worker:

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
```

The call returns after recording the activation; it does not wait. Later settlement arrives as an automatic inbox notice, or read `await tower.agent.roster({})` / `await tower.agent.get({ agent: "<name>", tail: 10 })` without polling. Inside its own `tower_script` calls the worker creates `src/greet.txt`, commits on the mission branch, calls `tower.mission.update({ missionId: "M1", taskDone: "write src/greet.txt" })` and `taskDone: "commit the change"`, then `tower.mission.complete({ missionId: "M1", report: "<full handoff>", checks: [...] })`. Completion defaults to a durable async job (`{ ok: true, detached: true, fields: { jobId } }`); `async: false` gives the synchronous result.

This example follows the strict workflow: set the review policy to `required` (`review.mode: required` in profile or repository config, or the one tri-state control on the Plugins page) before the review step; the default is `optional`. Spawn the reviewer:

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "reviewer" }))
```

The read-only reviewer's `tower_script` exposes only its role-allowed methods. It inspects the diff, then submits one structured verdict:

```js
inspect(await tower.mission.diff({ missionId: "M1" }))
inspect(await tower.review.submit({
  missionId: "M1", status: "clean", merge: "merge", findings: [], checks: ["diff reviewed"],
  decision: "single in-scope file; content correct",
}))
```

Gate, merge and clean up as the tower:

```js
inspect(await tower.mission.preflight({ missionId: "M1" })) // expect ok: true when every gate is green
const accepted = await tower.mission.merge({ missionId: "M1" }) // default async: { ok:true, detached:true, fields:{ jobId } }
inspect(await tower.job.get({ jobId: accepted.fields.jobId })) // bounded record; settlement also arrives as a notice
inspect(await tower.repo.teardown({}))
```

A synchronous merge result is available with `tower.mission.merge({ missionId: "M1", async: false })`; typical completed output carries `{ ok: true, mergedCommit, baseTip, branchTip, parents }`. If the merge hook is slow, add `timeoutMs: 1800000`; if a merge commit landed but the call failed, re-run the call and it records the existing commit instead of merging again. The removed `tower_wait` has no replacement: end the turn and let the automatic job/event notice wake you.

```text
/tower off
```
