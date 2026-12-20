# Example: first mission, end to end

Assume a repository at `D:\work\demo` with a clean `main` branch and one file `README.md`. Start the session in that directory: since 3.0.0 the session cwd is the only repository identity and there is no `repoRoot` argument.

```
/tower on
tower_init
```

`s` is a placeholder for tool JSON arguments; DSH accepts the object form:

```json
{"missions":[{"title":"Add greeting","scope":["src/**"],"tasks":["write src/greet.txt","commit the change"],"kind":"build"}]}
```

`tower_plan` returns `M1`. Spawn the worker:

```json
{"missionId":"M1","role":"worker"}
```

Wait for the worker's final report (delivered to this session) or check `tower_inspect` with `view: "roster"`. The worker
creates `src/greet.txt`, commits on `tower/m1-add-greeting`, marks both tasks done, and calls
`tower_complete`.

This example follows the strict workflow: set the review policy to `required` (`review.mode:required`
in the profile or repository config, or the one tri-state control on the Plugins page) before the
review step; the default is `optional`. Spawn the reviewer:

```json
{"missionId":"M1","role":"reviewer"}
```

The read-only reviewer inspects `tower_inspect` with `view: "diff"`, then calls `tower_review` with:

```json
{"missionId":"M1","status":"clean","merge":"merge","findings":"none","decision":"single in-scope file; content correct"}
```

Gate and merge:

```json
{"missionId":"M1"}
```

Call `tower_inspect` with `view: "preflight"` with the same arguments; expect `ok: true`. Then `tower_merge`, and finally
`tower_teardown` with `{}`.

```
/tower off
```

Typical expected output after merge:

```json
{"ok":true,"mergedCommit":"<sha>","baseTip":"<old>","branchTip":"<sha>","parents":["<old>","<sha>"]}
```

If the merge hook is slow, add `"timeoutMs": 1800000` to `tower_merge`; if a merge commit landed but the
call failed, re-run `tower_merge` and it records the existing commit instead of merging again.
