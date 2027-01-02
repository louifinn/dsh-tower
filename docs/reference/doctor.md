# Doctor

`tower.repo.doctor({})` inside `tower_script` is read-only. It never takes the state lock, writes state, or changes Git.
It returns:

<!-- tower-surface-sample: sample activity-log counters from a doctor run, not surface measurements -->
```json
{
  "ok": true,
  "checks": [
    { "id": "git", "status": "pass", "detail": "git version 2.55.0" },
    { "id": "surface", "status": "pass", "detail": "config keys: 83 · sections: 24 · tools: 3 (baseline 2026-11-12)" },
    { "id": "state", "status": "pass", "detail": ".../state.json revision 7" },
    { "id": "workspace-identity", "status": "pass", "detail": "session cwd D:/repo matches state repoRoot D:/repo and commonDir D:/repo/.git" },
    { "id": "state-schema", "status": "pass", "detail": "schemaVersion 5 is current" },
    { "id": "activity-log", "status": "pass", "detail": "activity.jsonl 1024 B live + 2 rotated segment(s) 8192 B (cap 4194304 B, retention 5)" },
    { "id": "host-version", "status": "pass", "detail": "0.2.2-rc.5: 0.2.2-rc.5 verified on 2026-11-22. Source: 0.2.2-rc.5 from the package.json at D:/app/dsh/node_modules/@deepseek-ai/dsh named by DSH_INSTALL_DIR." },
    { "id": "ralph-stance", "status": "pass", "detail": "no live Ralph loop in this repository" },
    { "id": "foreign-capabilities", "status": "pass", "detail": "no non-Tower capability is available; 4 known types checked" },
    { "id": "case-mode", "status": "pass", "detail": "caseInsensitive: true; scope matching uses case-insensitive comparison" }
  ],
  "surface": {
    "configKeys": 70,
    "sections": 20,
    "tools": 3,
    "baselineDate": "2026-11-12",
    "line": "config keys: 83 · sections: 24 · tools: 3"
  },
  "stateLock": {
    "held": true,
    "pid": 4242,
    "startedAt": 1761280000000,
    "at": 1761280120000,
    "alive": true,
    "ageMs": 121000,
    "heartbeatAgeMs": 1000,
    "staleAfterMs": 3000,
    "stale": false
  },
  "gitLock": {
    "held": true,
    "pid": 4242,
    "phase": "merge",
    "heldMs": 92000
  },
  "ownership": {
    "owner": "session-abc",
    "caller": null,
    "sameOwner": false,
    "ownerMode": "off",
    "modeStoreStatus": "ok",
    "modeStoreFile": "D:/home/tower-mode/modes.json",
    "modeStoreError": null,
    "ownerLock": false,
    "foreignLock": false,
    "liveRoster": [],
    "unreadMessages": 0,
    "orphanLock": false,
    "blockers": [],
    "takeoverAvailable": true
  },
  "stateSchema": {
    "currentVersion": 5,
    "supportedVersion": 5,
    "migrations": [],
    "status": "current"
  },
  "archive": {
    "missions": 3,
    "archivedMissions": 12,
    "stateBytes": 48211,
    "archiveBytes": 190244,
    "years": [2026],
    "files": 2,
    "unreadable": [],
    "policy": { "enabled": true, "afterDays": 30, "maxMissions": 100 }
  },
  "environmentContract": {
    "platform": "win32",
    "gitVersion": "git version 2.55.0",
    "repoRoot": "D:/repo",
    "commonDir": "D:/repo/.git",
    "stateDir": "D:/repo/.git/dsh-tower",
    "caseInsensitive": true,
    "comparisonMode": "case-insensitive",
    "hostVersion": "0.2.2-rc.3",
    "hostVersionSource": "DSH_INSTALL_DIR",
    "hostVersionSourceDetail": "0.2.2-rc.3 from the package.json at D:/app/dsh/node_modules/@deepseek-ai/dsh named by DSH_INSTALL_DIR",
    "hostVersionAuthoritative": true,
    "hostVersionProbes": [
      { "source": "env:DSH_VERSION", "target": null, "status": "skipped", "reason": "DSH_VERSION is unset; treated as absent", "authoritative": true },
      { "source": "DSH_INSTALL_DIR", "target": "D:/app/dsh/node_modules/@deepseek-ai/dsh", "status": "hit", "reason": "D:/app/dsh/node_modules/@deepseek-ai/dsh/package.json declares 0.2.2-rc.3", "authoritative": true },
      { "source": "DSH_INSTALL_DIR(parent)", "target": "D:/app/dsh/node_modules/@deepseek-ai", "status": "miss", "reason": "the parent of DSH_INSTALL_DIR; no readable package.json at D:/app/dsh/node_modules/@deepseek-ai/package.json (ENOENT)", "authoritative": true }
    ],
    "hostAsar": null,
    "hostCompatibility": "verified",
    "ralphLoop": {
      "scopedRounds": 0,
      "liveScopedRounds": 0,
      "processRuns": 0,
      "detail": null
    }
  }
}
```

The `environmentContract.hostVersionProbes` array in this example is an excerpt: it shows the install-dir
probes but omits, for example, the other two version-variable probes. `probes` records one entry for every
attempt actually made, including unset variables and readable candidates a higher-precedence source displaced.

### When config resolution fails

Doctor is the one diagnostic that stays reachable when the configuration cannot be resolved: an unknown
key, an invalid value, or an unreadable/corrupt repository config. Every other tool opens the Tower
first, so config resolution runs before the handler and the call fails closed. For the facade method `tower.repo.doctor({})` only,
`config-invalid`/`config-unknown-key` from that open path is not rethrown: the call continues with an
anonymous actor, the handler opens the repository without the layer that failed, and it returns a
degraded report instead:

```json
{
  "ok": false,
  "configError": "[tower:config-unknown-key] Tower config has unknown key(s) ...",
  "checks": [
    {
      "id": "config",
      "status": "fail",
      "detail": "[tower:config-unknown-key] Tower config has unknown key(s) ...",
      "action": "repair the config named in the detail (profile config or <git-common-dir>/dsh-tower/config.json), then re-run tower.repo.doctor({}) inside tower_script"
    },
    { "id": "state", "status": "pass", "detail": ".../state.json revision 7" }
  ]
}
```

`configError` carries the resolution error verbatim, and the `config` check is replaced (never
duplicated) with a `fail` whose `detail` is the same error and whose `action` names the repair. The rest
of the report is still computed without the failed layer: the profile config when it still resolves,
otherwise the code defaults. The call is read-only: it never writes, never
migrates, and does not normalise `<git-common-dir>/dsh-tower/config.json`. The doctor row also skips the
lazy workspace-lock hook, which would resolve the config it just reported and could acquire a lock; a
read-only diagnostic must not write.

The exception is opt-in per authorization-matrix row (`configDiagnostic: true`, set only on the public
`tower.repo.doctor` facade method). `tower.repo.status` / `tower.repo.gate`, `tower.mission.plan`, every writer and every other read-only method still fail
closed with `[tower:config-invalid]`/`[tower:config-unknown-key]`, so a broken config is never reported
as a healthy repository.

`surface` (and the `surface` check) reports the concept budget in the same format
as the generated references: `config keys: N · sections: N · tools: N`, plus the
committed baseline date from `scripts/surface-baseline.json`. The counts are live:
the config schema and every tool the build ships — `define()`-registered tools,
the `tower_mode` tool the Host entry registers directly (#118),
and the capability tools whose optional component row may be off (#121) —
independent of the operational switches. The `tools` count is therefore the full
ADR 0026 build surface (3 today: `tower_script`, direct `tower_mode`, optional `tower_reload`; 2 default), even though the shipped profile mounts 2 because the
five subsystem rows ship off; the `components` check names the mounted subset and every
disabled row.

`subsystems` lists the five default-off rows (`tower-batch`, `tower-import`,
`tower-leases`, `tower-tests`, `tower-hmr`) as `{id, enabled, tool, enable}`; each
row's tool stays in the 23 all-on surface. The `components` check detail names each
row as off, not deleted, with its enable step. A `deprecated-tool-names` check scans
`mode.denyTools` for the ten legacy names that #163 merged or removed (`tower_control`, `tower_adopt`,
`tower_findings`, `tower_import_legacy`, `tower_legacy_map`, `tower_status`,
`tower_roster`, `tower_diff`, `tower_preflight`, `tower_doctor`). For each legacy entry it
reports the offending config index and the callable 3.0 replacement instead of silently ignoring
it or repeating the retired config value as advice: `mode.denyTools[<index>] -> tower_mode` for the
mode control, or the exact `tower_script` facade call such as `tower.repo.status({})`,
`tower.repo.doctor({})`, `tower.repo.adopt({})`, `tower.agent.roster({})`,
`tower.finding.list({})`, `tower.mission.diff({ missionId: "M1" })`,
`tower.mission.preflight({ missionId: "M1" })`,
`tower.import.snapshot({ sourcePath: "/path/to/legacy-state.json" })` or
`tower.import.map({ oldId: "M1", newMissionId: "M2" })` for the remaining legacy entries. The
detail and action both name the callable replacement, and the removed entry denies nothing.
`npm run surface:check` is what fails when a count grew without an
ADR, a matching deletion or a recorded measurement correction. See
[surface-budget.md](surface-budget.md) for the classification table.

`tool-masks` reports ADR 0016's scoped exposure masks read-only. A `pass` names how many live agents
carry a mask and what the last derivation subtracted (or says that no Tower tool is registered in this
composition). It warns instead when a preset agent's mask subtracted nothing or threw, when a preset
`restrict()` failed to install (the first install or a later `tools/change` refresh of the rc.2 deny
mask), or when a preset allow-list dropped a declared name that the host actually offers — that
detail names the preset and the dropped names. Dropping a retired unknown name
such as `skill`, which no 0.3.x provider offers, does not turn the row into a warning. On 0.3.0-rc.2
the row passes with the declared native tools visible because the preset mask is inverted to a deny
list and extended on `tools/change` when undeclared fs tools such as `apply_patch` or `read_image`
register later; see [tools.md](tools.md#per-agent-exposure-masks-03x-adr-0016).

`stateSchema` describes the file **on disk**, not the in-memory document: `currentVersion` is the
`schemaVersion` doctor read, `supportedVersion` is the build's `SCHEMA_VERSION`, and `migrations` is
the ordered v→v path a write would apply (`[]` when current). `status` is one of `current`,
`migratable`, `newer`, `unmigratable`, `invalid`. Doctor never migrates, so a `migratable` file stays
byte-identical and the `state-schema` check is a `warn` (the next locked write applies the migration
and keeps a `state.json.v<N>.bak` backup). A file written by a newer plugin reports `newer` and a
`fail`: this build refuses to downgrade it. A state-load failure is reported as a failed check rather
than thrown so doctor remains useful on a broken repository.

`base` (the `base` check, #249) reports the recorded base anchor separately from the base branch. When
`state.base` still resolves as a local branch the row is a `pass` naming the commit. When the branch is
gone but the recorded `state.baseCommit` (or tag/origin ref) still resolves, the row is a `warn` that
names the missing `refs/heads/<base>`, the surviving anchor commit and the runnable remedy:
`git branch <base> <commit>` followed by `tower.repo.init({ base: "<base>", reanchor: true })` inside `tower_script`. It never
fails a repository that can still merge on the anchor: a deleted release branch is not a dead
repository. When neither anchor resolves no `base` row is added, because the merge/provision gate
already stops with the same recreate steps — doctor does not duplicate that failure.

`stateLock` (and the `state-lock` check) reports the held lock's age (`ageMs`, from the record's
`since`) and heartbeat freshness (`heartbeatAgeMs`, from its last `at`) against the stale window
(`staleAfterMs = 3 × 1000 ms`). A live PID is not proof of a live writer: a holder that stopped
heartbeating is reported as `stale: true`, but a live-but-silent holder is **never reclaimed
automatically**. Only a lock whose PID is provably dead is reclaimed, atomically, by the next
mutation. Recovering a live-but-silent lock requires the operator to confirm the process is gone and
run `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` inside `tower_script`; that moves the
lock record to a backup instead of deleting it. This makes a recycled PID diagnosable without
reading `state.lock` by hand. A lock file that exists but cannot be parsed (a torn write) is reported
as `unreadable: true` with `path` and the reader `error`; the `state-lock` check is a `warn` (never a
pass) and names the same force recovery, which renames the unreadable bytes to a unique numeric
`.recovered-<timestamp><tick>` backup instead of deleting them.

`commitLock` (and the `commit-lock` check) reports the short-lived state-commit mutex
`state.commit.lock`: `{held, unreadable, path, error, bytes, mtime, mtimeMs, pid, token, at, alive,
ageMs, heartbeatAgeMs, staleAfterMs, stale}`. This mutex fences one serialise→rename→read-back
window, so a record that outlives its process is a leftover fence and every later state write fails
with `state-commit-busy`. A dead holder is reclaimed atomically by the next mutation; a
live-but-silent holder is never reclaimed automatically. Since #459 a zero-byte or truncated record
(bytes that are not a JSON lock object at all) is reaped automatically by the next state mutation —
including the first write through `tower.repo.init` — once Tower can prove the previous writer is gone: the
mutation holds a fresh state-lock record carrying its own token and PID on disk (lock order makes a
commit holder also hold the state lock), no PID recoverable from the torn bytes names a live
process, and the record's wall-clock mtime is at least the 5000 ms torn grace old and predates that
state-lock acquisition. The bad bytes are renamed to a unique numeric `.recovered-<timestamp><tick>`
backup (never deleted) and one operator-visible `type:"lock-recovered"` activity row records
`lockPath`, `backup`, `bytes`, `mtime`, `pid` and the proof. The row is made durable with the move as a pending
intent beside the backup: if appending it fails, the mutation fails closed with `state-io-failed`
(`details.reason:"commit-lock-recovery-audit-pending"`, naming the backup and the pending intent) and the next
state mutation appends the pending row before it may commit anything. A live holder, a parseable record without
a provable PID, a fresh torn record and any record created after this session took the state lock
are never auto-reclaimed. After confirming the writer is gone (or stopping it), run
`tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` inside `tower_script`; the record is renamed
to the same kind of backup (`commitBackup` in the recover output), never deleted.
An unreadable mutex — a prefix of the JSON record left by a crash — is reported with
`unreadable: true`, its `error`, `bytes` and `mtime`, and its check is a `warn`, not a `pass`: the
file is still a fence that every write keeps failing on while proof is unavailable. Without `force`
the explicit recovery refuses it with `state-commit-lock-unreadable` naming the path, bytes, mtime
and that exact recovery call; with `force` the exact bytes are renamed to the same kind of backup.
Ordinary `state-commit-busy` failures carry the same `lockPath`/`bytes`/`mtime` facts, the exact
recovery call as `details.recovery` and in `nextAction`, and the reason automatic recovery declined
(`details.autoRecovery.reason`, such as `torn-fresh`, `not-torn`, `holder-alive` or
`no-state-lock-proof`). Doctor only reports this record; it never clears it. Clearing the mutex does
not weaken the writer fence: every commit still verifies the state-lock token and the exact
`state.json` bytes before the rename and classifies the landed revision afterwards, so a stale
writer that lost a race fails closed instead of overwriting the successor's document.

`ownership` (and the `tower-owner`/`workspace-lock` checks) is the same read-only ownership snapshot
`tower.repo.status({})` / `tower.repo.gate({})` inside `tower_script` returns, or `null` when the state or ownership facts could not be read. It contains
`owner`, `caller`, `sameOwner`, `ownerMode`, `modeStoreStatus`, `modeStoreFile`, `modeStoreError`,
`ownerLock`, `foreignLock`, `liveRoster`, `unreadMessages`, `orphanLock`, `blockers` and
`takeoverAvailable`. `modeStoreStatus` is `missing`, `ok`, or `corrupt`. When it is `corrupt`,
`ownerMode` is `unknown` (never `off`), the first `blockers` entry is `mode-store-corrupt` with the
repair action, and `takeoverAvailable` is `false`: a takeover fails closed instead of transcribing
an unreadable mode store as an inactive owner. The `ownership` field is how doctor and status stay
consistent with each other.

The `workspace-lock` check reports `free`, `held by <session-id>` (with ` (stale)` when the recorded
heartbeat is old), `unreadable or corrupt`, or that the lock could not be inspected. A live holder is
never demoted automatically: a stale lock is a `warn` whose repair is a recorded takeover. The lock
does not transfer the whole deny list either — a session blocked only by it keeps its session-local
tools; see [deny.md](deny.md#scope-tower-mode-versus-a-foreign-workspace-lock-238) and
[tools.md](tools.md#workspace-lock).

The `workspace-identity` check (#274) is read-only and verifies that the calling session's canonical
cwd, the loaded state's `repoRoot`, its `commonDir`, and an active workspace-lock binding (when one
exists) name the same Tower repository. It reports `pass` with the canonical paths when they agree;
`warn` when the session cwd is unavailable to a direct read-only embedder or Tower state is not
loaded, without fabricating a pass; and `fail` with both current and required paths and an actionable
remedy when the cwd is missing, a subdirectory, a linked worktree, a non-Git or broken repository, or
when `state.repoRoot`, `state.commonDir`, or the lock's `commonDir` disagrees. The `repoRoot` named
here is the stored state field; since 3.0.0 the explicit `repoRoot` tool-input parameter is removed
(#277), so doctor never reads a caller repository argument. The remedy names the
required session cwd (and `/tower off` for a stale lock binding). Doctor never rewrites state, the
lock, or Git, and deliberately has no check for a missing authorization record: legacy repositories
created before #275 are never nagged. The human-authorized `git init` record is optional top-level
`state.authorization` (schema v5), audited through the existing `tower/init` result/event and one
init activity line ([ADR 0029](../adr/0029-human-authorized-auto-git-init.md)).

The `model-routing` check (#359, ADR 0027) is a read-only diagnostic of the profile model pool and
routing surface. It reports `fail` with an actionable remedy for an invalid `spawn.models` /
`spawn.defaults` / `spawn.followMain` / `spawn.rule` / `spawn.agentCanEditRule` shape or dangling alias
(including a tampered resolved config), for any removed 2.x `spawn.workerModel`, `spawn.reviewerModel`
or `spawn.surveyModel` key found in the raw profile (the message names the replacement
`spawn.models` + `spawn.defaults.<slot>`), and for a pool alias whose provider/model lies outside the
live Host `subagentModelSelection.allowedRoutes()` set when that setting is enabled with a non-empty
list (naming the alias, route, allowed routes and remedy; the Host `defaultModel` is never read or
used). A `pass` summarizes the alias count/names, worker/reviewer/survey defaults, `followMain`, enabled
rule length, `agentCanEditRule`, the Host allowed-route policy and the number of catalog-listed routes.
The `ctx.llm` catalog probe is best-effort and advisory only: an unavailable catalog, an unlisted
model or a catalog error is a `warn` that explicitly leaves spawn authoritative, because adapters may
accept unlisted ids. A genuinely absent Host selection service is reported as unavailable policy
rather than a fabricated pass or failure. A present service whose live `allowedRoutes()` throws —
rc.4 `INVALID_MODEL_SELECTION_SETTINGS` for enabled empty/malformed/duplicate `allowedModels` — or
exposes a malformed/empty/duplicate route list is a fail-closed `model-selection-invalid` **fail**
naming the invalid subagent model selection configuration and the remedy to fix `allowedModels` or
disable enabled model selection; it is never treated as unrestricted. The row never writes state,
config or activity and never reads `defaultModel`/`defaultRoute()`.

`gitLock` (and the `git-lock` check) reports the repo-scoped git mutex: `{held, pid, phase, heldMs}`
while a merge/rebase/init/teardown/provision holds it, and `{held: false}` when free. A merge may hold
it for the configured merge timeout (15 minutes by default), so a held lock is a `warn` rather than a
failure; the holder's phase and age make a stalled tower diagnosable. `tower.repo.status({})` inside `tower_script` returns the same
`gitLock` object.

The `lock-holds` check reads the newest bounded sample window of `dsh-tower/lock-holds.jsonl`
(up to 200 state-lock holds inside the sampled 64 KiB tail, newest rotated segments first) and
reports `N state sample(s): p50 <ms>, p95 <ms> in sampled last ...`. Each hold sample written at a
lock release carries `at`, `ms`, `pid`, `op` and `phase`: `op` is the holding operation (the
caller's explicit tool option, else the ambient tool frame, else the honest `unknown`) and `phase`
is the caller's phase option, or `state` for the state lock. Git-mutex holds also carry `op` and
keep their `kind`, `phase`, `budgetMs` and `waitedMs` fields, but are excluded from the state-lock
percentiles.

When the p95 can be attributed, the row names the operation holding the p95 worst case, for
example `; p95 22463ms held by tower.repo.teardown (mutate) across 12 samples`. Attribution is
deterministic: the p95 tail is every sampled state hold at or above the p95 latency; every sample
exactly at p95 must carry the same operation label, and that operation must own at least half of
the p95 tail. The named count is the operation's total state-lock holds in the sampled window; the
phase shown is the phase recorded on the p95 hold. If no operation meets both conditions the row
says `; no single operation dominates` instead. Legacy samples written before attribution have no
`op` (or carry `unknown`) and are never guessed at: if the p95 holds are all unlabelled the row says
`p95 <ms> is unlabelled (legacy or unknown holder: no operation was recorded)`; a tie between a
labelled and an unlabelled hold says no single operation dominates. The raw JSONL samples are
unchanged apart from the added `op`/`phase` fields and remain readable for drill-down. Existing
warnings still apply: rotation disabled, live log past twice its cap, or p95 above 1000 ms.

The `perf-latency` check (#348) is the advisory report of the **latest recorded benchmark run**. It is
read-only and bounded: it reads at most 512 KiB from the standard per-repository path
`<git-common-dir>/dsh-tower/perf-latest.json` (the `perf-latest.json` sibling of `state.json`; a
missing entry, a non-file, an oversized file or malformed JSON is reported as a `warn`), never takes
the state lock and never writes the file. Recording a run is explicit: pass `--json <report>` to the
#347 harness, then `node scripts/perf-gate.mjs --report <report> --record-latest` copies a report with the
expected schema and version to that standard path after comparing it (a breaching run is copied too,
so this row can warn honestly; a report with malformed rows or missing/unusable provenance is never a pass here).
With no recorded run the row says `no benchmark
result recorded yet`, names the path and gives the command to produce one; it never fabricates a
pass. With a recorded run the row names the recorded source tip and time, whether each threshold
passes: only a report with a usable full source commit, an ISO-8601 `generatedAt` and every row
under target passes; a report missing or carrying unusable provenance **warns** that its
measurements are unverified and never reports a pass. The synchronous call target
`perf.syncP99TargetMs` (default 1000 ms) passes or **warns**
with the worst offenders (at most three, each with tool or tool/view, fixture, variant, measured
`p99=<ms>` and the target) and a count of any further rows above target; the asynchronous
acceptance target `perf.asyncAcceptanceP99TargetMs` (default 200 ms) is reported as `not
applicable (no async tool measured)` because the #347 harness records synchronous call-SLO rows
only and measures no async tool, including after 2.13.0 added opt-in async tools. The row also
points at the report path. It is advisory only: its status is `pass` or `warn`, never `fail`, so a
breach or a missing run cannot change the doctor's `ok`. The thresholds are the schema defaults
or the resolved `perf` config; the exact keys are in [config.md](config.md#performance-thresholds-perf-348).
See [testing.md](testing.md#dual-performance-gate-348) for the dual CI gate, the committed baseline
and the dated waiver rules.

`board` names the `MISSIONS.md` location (`docs.boardLocation`) and whether the `tower-board` component
row is mounted. With the row off the check is a `warn` that says the board is not written (an existing
board goes stale) and names the row; every state tool and gate still works.

`archive` reports the terminal-mission archive: active `missions`, `archivedMissions` and `stateBytes`,
the archive directory's `archiveBytes`/`years`/`files`, every `unreadable` diagnostic, and the tuning
`policy` (`afterDays`, `maxMissions`). `policy.enabled` reflects the `tower-archive` component row, not a
config key: with the row off the policy line says archival is disabled by the component, terminal
missions stay hot and `state.json` keeps growing. A missing archive directory is a healthy empty archive
(`archive` check `pass`); a truncated index or year file is a `warn` with the diagnostic, and archiving is
paused until it is repaired rather than overwriting it. Nothing is lost while the archive is unreadable:
the eligible missions stay in `state.json`.

`caseInsensitive` is the mode `tower.repo.init` detected once on the checkout's filesystem; `null` means
"not detected yet" and the `case-mode` check is a `warn`. `comparisonMode` is the comparison scope
matching actually uses: `case-insensitive` folds both sides, `case-sensitive` stays byte-exact. Doctor
never probes — a probe creates a temporary file, and a read-only call must not write. Run
`tower.repo.init({})` inside `tower_script` on a writable checkout to record the mode; until then the safe `case-sensitive` default
applies.

`environmentContract.ralphLoop` (and the `ralph-stance` check) reports a live Ralph loop as an
environment fact: this repository has a loop in progress and Tower cannot co-own it (see
[ADR 0010](../adr/0010-tower-ralph-mutual-exclusion.md)). Rounds are matched to the checkout by their
parent session's cwd (`scopedRounds`, `liveScopedRounds`); first-party workflow runs carry no cwd, so
`processRuns` counts them process-wide and the check warns on them only while no round has matched.
The `warn` action names both `mode.ralphPolicy` outcomes; the loop itself is not doctor's to stop.

### Host version provenance

The `host-version` check compares the running DeepSeek Harness version with the rows in `COMPATIBILITY.md`;
doctor reads that file from the installed package and never touches the network. The version is resolved in
trust order:

1. `DSH_VERSION`, `DSH_HOST_VERSION`, then `npm_config_dsh_version`. Each value is trimmed and must parse as a
   version; unset, empty and whitespace-only values are treated as absent, never as a version. The desktop
   host exports both version variables as empty strings, so that is the normal desktop shape, not a version.
2. The `version` field of the `package.json` in `DSH_INSTALL_DIR` and in its parent directory. The probes run
   in that order and **the first readable path answers**: `DSH_INSTALL_DIR` outranks its parent, so a parent's
   older, already-verified row can never stand in for a newer untested install. When `DSH_INSTALL_DIR` points
   inside an `app.asar` archive — as the desktop install does — ordinary fs cannot read through the container,
   so doctor substitutes the matching `app.asar.unpacked` path (the packager's readable sibling) and records
   one probe per path: the asar path itself, its parent, the unpacked substitution, and the unpacked parent
   (the unpacked package outranks the unpacked parent). Later readable candidates stay in the provenance as
   recorded-but-not-used probes.
3. The mounted `app`, `runtime` or `host` service's `version`/`build.version`.
4. Last, as a labelled **secondary source only**, a profile-installed `@deepseek-ai/dsh*` dependency
   (`@deepseek-ai/dsh` first — that is the host package itself — then `@deepseek-ai/dsh-tool-subagent` as the
   known lockstep package, then any other sibling; never this plugin's own `tower` package) under
   `DSH_HOME/profiles/*/node_modules/@deepseek-ai`. Those packages ship in lockstep with the host but are only
   a dependency and may lag it, so a hit from this source is never authoritative.

Every source is probed defensively: a missing file, unreadable directory, unparsable version or a lookup that
throws is recorded as a failed probe, never thrown. That includes a throwing `os.homedir()` while locating the
profile fallback: the profile is simply not scanned and the failure is a `miss` probe. `resolveHostVersion`
returns the provenance: `source` and `detail` name the source that answered (or an unknown report says why each
source failed), `authoritative` is `false` for the profile fallback, `probes` lists every attempt with `target`,
`status` (`hit`/`miss`/`skipped`), `reason` and `authoritative` — a readable candidate that a higher-precedence
source displaced keeps `status: "hit"` and says so in `reason` — and `asar` describes the container, install dir
and unpacked substitution plus whether the archive was directly readable and whether the unpacked copy
answered.

Doctor surfaces that provenance in the `host-version` detail (`<version>: <verdict>. Source: <detail>`), in
`environmentContract.hostVersionSource`/`hostVersionSourceDetail`/`hostVersionAuthoritative`/
`hostVersionProbes`/`hostAsar`, and in the action. A detected version is `pass` only when it is authoritative
and exactly matches a row (`verdict: "verified"`). A profile-fallback hit is always a `warn` — even when its
version matches a row — because that dependency may lag the host; its detail says so and its action asks for
`DSH_VERSION` or a readable install package. When no source answers, the check is a `warn` whose detail names
the asar container when relevant and every probed source, `environmentContract.hostVersion` is `null`, and the
action tells the operator to set `DSH_VERSION`, make the install package readable, or add a row. Newer, older
and unparsable versions are likewise advisory `warn`s (`untested-newer`, `untested-older`, `unknown`). This
contract is informational: doctor never blocks a tool on it.

Checks cover: git availability, repository identity, state schema/load, bounded activity-log rotation,
the detected case mode, repo config presence, worker/reviewer preset names, subagents and HMR services,
state lock age/heartbeat, workspace lock holder/staleness, live roster (a count of live rows; the
`liveness` object with its four-way verdict — `live`, `quiet`, `gone`, `unknown` — is carried per row
by the `roster` and single-agent `status` views, so a working-but-unobservable child is not mistaken
for a dead one there), worktree
existence/ownership/dirtiness, test-discovery policy, completion-report sizes, archive health, legacy
snapshots, batches, leases, the Ralph stance, and the stance for non-Tower capabilities that can
orchestrate agents or land changes. Missions intentionally cleaned up by `tower.repo.teardown` are skipped (the
check notes the removed count) instead of being reported as missing. A **terminal** mission
(merged/abandoned) whose checkout directory no longer exists is likewise advisory: the `worktrees`
check is a `warn` naming the count (`N terminal mission worktree(s) are no longer on disk; in
tower_script, run tower.repo.teardown({}) to repair the stale registration and record the removal`)
and naming `run tower.repo.teardown({}) inside tower_script` as the repair action, so a merged mission
never fails the check merely because its directory was deleted. A missing or invalid worktree on a
**non-terminal** mission still fails: a live worker cannot work in it. `tower.repo.teardown({})` inside
`tower_script` repairs the terminal case by pruning any surviving registration, deleting the branch
when it still exists, and stamping `worktreeRemovedAt`; the removal decision carries `repaired: true`,
and nothing is lost.

A terminal mission that still owns its checkout while no live roster row names it is also a prompt
rather than a fault: the `worktrees` check reports `N terminal mission worktree(s) awaiting
teardown; in tower_script, run tower.repo.teardown({ dryRun: true }) to preview, then
tower.repo.teardown({}) to remove them`, and its action names the same current call path (`in
tower_script, run tower.repo.teardown({ dryRun: true }) to preview the worktree teardown for the
finished mission, then tower.repo.teardown({}) to remove the finished checkout; nothing is removed
automatically`). That keeps a finished mission from sitting hot forever without a hook (#182). Two
limits are deliberate: doctor never removes a worktree itself, and there is no automatic teardown
policy or config key — the operator runs the `tower.repo.teardown({ dryRun: true })` preview inside
`tower_script`, then the real `tower.repo.teardown({})` call, when the finished mission's checkout
can go. A mission whose roster row is still live is never counted, and a checkout already removed by
teardown is reported by the removed count instead.

A child that ends without a report is recorded in the attempt ledger (`state.attempts`), and doctor
reads it as two checks (#265, #287/R248). The `dead-attempts` check covers unexpected deaths
(`crash`, `timeout`, `quota`, `provider`): an ending in the last 24 hours still with no replacement
roster row on its mission, and whose mission has not moved (still `active`, its `updatedAt` at or
before the death), is a `warn` — the detail names the roster name, mission, cause, attempt id and
time, and the action gives the remedies: spawn a replacement with `tower.agent.spawn`, or close the
mission with `tower.mission.update` inside `tower_script`. The `stopped-attempts` check applies the same window, replacement and
movement filters to ordinary endings (`report`, `cancelled`, `interrupted`) and says the attempt
ended without completing the mission instead of calling it a death: a reported child that never
completed still needs a replacement or a closed mission, but it did not disappear. A mission that
has moved, a newer roster row on the same mission, and endings older than the window are `pass`. An
attempt still `state:"started"` means its ending has not been classified yet: the cause was
unobservable (`unknown`) or the process died between the attempt write and the activation record.
Doctor deliberately does not guess here: it closes no attempt, writes no death message and does not
treat a started record as a fault. The next authoritative watchdog observation (the catalog pass
behind `spawn.staleMs`) resolves it; until then the honest reading is "not yet recorded", never
"no death". See
[tools.md](tools.md#the-attempt-ledger-every-death-has-a-cause).

The `observation` row reads the last roster-watchdog tick's counters (#286): its
duration, the parent catalogs it read, how many of them timed out, the watched
repository count, and the last skip reason when the tick was not healthy (`ok`
is not a skip, so a fresh tick renders no skip line). A tick that timed out is `warn`,
never a healthy `pass`: the detail says the timed-out tick confirmed no absence
and wrote nothing, and the action names the bounded-read remedy — the adopt
`retireUnreadable` operator confirmation when a row's parent catalog stays
unreadable. `no roster-watchdog tick has completed in this process yet` is a
`pass`, because a counter that does not exist yet is not a failure; the next
interval beat fills it. The row is process-local by design: a restart begins with
no tick, and doctor never starts one itself.

The `catalog-observations` row (#239) is the bounded-reader sibling: it reads the
watchdog's record for the repository being inspected — the last pass (parents read,
timed-out parents, unfinished parents, failed reads, last skip) plus that
repository's lifetime completed/skipped/hung counters. The verdict follows the last
completed pass: a pass that skipped, timed out, failed or left a parent unread is
`warn`, and the next clean pass for the same repository clears it while the
lifetime numbers stay in the detail. Counters are keyed by the resolved repository
root, so one checkout's degraded pass never warns another; a refused beat belongs to
no repository and appears only as process-wide detail. The row is warn-only: health
cannot depend on a remote catalog answering, so an unread catalog is never reported
as absence.

The `plan-ownership` row (#454) is the warn-only read-only plan execution
ownership discrepancy check. It appears only when a plan/attempt ledger exists
(non-plan repositories keep the previous doctor rows unchanged). It compares
derived `roster[]`, operational `attempts[]`, `scheduler.running[]`/
`scheduler.attempts[]` and `missions[].status` projections against the durable
`plan.attemptLog[]` authority and reports actionable facts with current field
values: live/active/reserved derived rows claiming live against a durable
terminal or fenced attempt (including confirmed-stop state), ended/open derived
activity rows against the opposite durable state, rows stamped for unknown
attempt ids, mission/role binding mismatches, live plan-node rows with no
durable attempt/owner (legacy/unknown provenance, never fabricated), and
terminal mission status against a still-active/fenced attempt. It also reports
liveness truthfully: active attempts with no fresh Host observation
(`active-liveness-unconfirmed`), unknown observation outcomes
(`active-liveness-unknown`), live observations older than the 30s freshness
window (`active-live-observation-stale`, with age/freshness), and fenced
attempts without confirmed stop (`fenced-stop-unconfirmed`, terminating/
draining). Unknown/unconfirmed/stale states are never collapsed to healthy or
dead. The row is `pass` when durable ownership agrees with derived rows and no
observation is stale/unknown; otherwise `warn` with bounded sanitized `detail`
(up to 12 facts, `+N more` if any) and a read-only `action` naming
`mission.planDag({ auditLimit })`. It never `fail`s, never changes doctor `ok`
or blocks ownership truth, never auto-repairs derived rows, never edits
ownership/attempt/mission/scheduler/roster state and never appends activity:
doctor leaves `state.json` and the activity log byte-identical. A legacy plan
without an authoritative attempt ledger is warned as `legacy /
unknown-provenance` (not verified healthy or dead) with explicit
`agent.resolveLegacy` guidance; a closed cycle's archived authority is hydrated
in memory read-only and an unreadable archive is warned without repair. See
[scheduler.md](scheduler.md#role-separated-audit-visibility-and-doctor-discrepancy-reporting-454)
for the full role visibility matrix and redaction boundary.

The `findings` row (#343) is the warn-only stale-ledger advisory. It covers high and
critical findings that are still `open` or `triaged` and either claimed fixed by a merged
mission's `resolves` list (or persisted `resolvedFindings` receipt) while still open —
legacy inconsistent data — or stale: no update for more than 14 days, measured from
`updatedAt` with a fallback to `at`. The detail names up to five findings with severity,
status and the reason (`claimed by merged M…` or `stale Nd`) and the threshold; the row is
`pass` when none qualifies and is never `fail`, so health and merge outcomes do not depend
on it. Its action names the backfill route: `tower.finding.update({ id, status: "fixed", fixCommit, resolvedBy })`
inside `tower_script`. A finding declared by a mission that has not merged is
not claimed by that mission; its declaration stays pending until `tower.mission.merge` inside `tower_script`. See
[tools.md](tools.md#finding-closure-at-merge-343).

Git registrations that no state record owns are reported separately by the `worktrees-orphans`
check (#185): a `warn` names the count and the remedy — in `tower_script`, run
`tower.repo.teardown({ orphans: true, dryRun: true })` to preview, then repeat without `dryRun` to
sweep them — while zero is a `pass` reading `no unrecorded worktrees`. The check splits clean
checkouts (removable), dirty ones (kept) and registrations whose directory is gone (prunable), and
it never removes anything itself; only the explicit `orphans: true` option does, and only for clean
paths inside the worktree root. The main checkout, every path state references (mission worktree,
sandbox, review checkout) and every path outside the root are hard exclusions, so a checkout can be
listed without being removable.

The same check also counts leftover directories (#214, #227): a review checkout whose contents were
removed can leave an ordinary directory directly under the worktree root, and because git no longer
registers it, no worktree row shows it. Such a shell is a `warn` that names the count and up to five
directory names and points at the current preview-then-sweep route: in `tower_script`, run
`tower.repo.teardown({ orphans: true, dryRun: true })` to preview the orphan sweep, then repeat
without `dryRun` to remove only empty or link-only unrecorded directories. Its action tells the
operator to run `tower.repo.teardown({ orphans: true, dryRun: true })` in the orchestration script
to preview, then repeat without `dryRun`; it never touches the main checkout or a path outside the
worktree root, and nothing is removed automatically. That sweep removes only directories strictly
inside the root that are empty or hold nothing but dependency links (the `node_modules` junction
`spawn.nodeModules:"link"` creates, whose target must resolve inside the
repository or the root). Any other entry keeps the directory and is named in the reason, and doctor
still removes nothing itself. The review checkout cleanup removes its own shell as soon as the
checkout is gone, so this warning is for shells left by an interrupted or out-of-band cleanup.

A path is only a hard exclusion while it is live (#234). A mission whose teardown ran keeps its
`worktree` record and carries a `worktreeRemovedAt` stamp; that stamped path is released, so a shell
recreated at it is reported and swept instead of being hidden by a record that no longer describes a
checkout. A recorded path without the stamp stays protected. `tower.repo.teardown` reports how many paths
a stamp released as `orphanWorktrees.leftoversReleased`, so a clean `leftovers: []` is not mistaken
for a scan that never looked.

Directory enumeration is an optional store capability (#214). When the configured store does not
expose it, the check cannot tell whether a directory is an empty shell, so it reports a `warn` naming
that limitation (`tower.repo.teardown({ orphans: true })` inside `tower_script` cannot clean empty
review-checkout shells with this store) instead of a `pass`: the sweep cannot clean those shells and
an unsupported store is never mistaken for a clean worktree root.

A checkout git records **outside** the worktree root belongs to another tool, not to Tower (#214).
It is named in the same check but on a `pass` row: it is not managed by Tower, is not counted with
the unrecorded worktrees or empty shells, and is never removed by Tower. The operator reclaims or
accepts it outside Tower.

A worktree may carry a recorded `node_modules` junction (`spawn.nodeModules:"link"`, #218). The
`worktree-links` check reports these states as a `warn`: the recorded target is missing (`dangling`),
the recorded path is gone or is no longer a link (`missing`/`replaced`), the link still exists but
its canonical resolved target differs from the canonical recorded `target` (`retargeted`; the warning
names the mission, path, recorded target and actual target), the target identity cannot be verified
because the canonical-path resolver is unavailable or resolution fails (`unverifiable`, fail closed),
and an unrecorded link sits at `<worktree>/node_modules`. Doctor never follows, creates or removes a
link. Teardown unlinks the recorded link only while its canonical target still matches the recorded
target; a retargeted or unverifiable link is treated as unrecorded and kept, never unlinked, and a
checkout holding an unrecorded link is kept, so this warning explains why a checkout stayed behind;
the pass reading is `no dangling or unrecorded worktree links`. If the store cannot enumerate the
checkout's top-level entries or lstat one of them (`readdir`/`lstat` unavailable, or a failure other
than `ENOENT`/`ENOTDIR`), teardown also fails closed: it keeps the checkout and reports the
uninspectable entry or path instead of assuming it is not a link.

A checkout at the path a mission is expected to provision is reported as in flight, never as an
unrecorded defect: while a mission with no recorded worktree can still start a provision (planned,
active, paused or blocked), the check adds `N checkout(s) in flight (kept)` to its detail and applies
no remedy. A mission closed as `completed`, `merged` or `abandoned` cannot provision again and does
not reserve its path; neither does a shape that declares no worktree (a survey), so a clean checkout
left at `<worktree root>/<mission id>` is an ordinary removable orphan. The reservation also fails
closed: if a mission's kind cannot be read, its expected path is kept with the reason stated in the
decision instead of being removed. The bare `pass` text is used only when nothing is reserved,
nothing is left over and no checkout is foreign; otherwise the detail names the in-flight count, the
leftover count or the foreign checkout while the condition exists.

Tower mode does not deny the worktree tool's `create_worktree` (#187). The stance is allow and make
visible: an unrecorded checkout is a fact this check reports, not an operation Tower tries to
forbid. A deny entry would break that tool for every repository regardless of mission need and still
would not give Tower a record of the checkout; orphan mode is the cleanup path, and it is opt-in.
Nothing here removes a checkout automatically.

The `loader-conflicts` check reads the mounted loader's configured rows. The shipped
`cordis.patch.yml` mounts the host plugin as a nested row (`id: tower-host`, `name: dsh-tower`)
inside the mandatory `tower` `cordis:group` anchor, so the anchor and the rows nested under it are
Tower itself and never count as a conflict. A single enabled `dsh-tower` row is always Tower's own
mount, wherever the loader reports it; a second enabled row outside that anchor — another installed
package declaring the same plugin row — is a `fail` that names the offending row id(s),
with the action to remove or disable the duplicate row in the profile's `cordis.patch.yml`,
restart DSH and re-run the environment health check. A disabled row is installed but not mounted, so
it is never a conflict. When the loader inventory cannot be read the
check is a `warn` (`loader inventory unavailable`), never a pass.

The `legacy-ui-bundle` check covers the one-minor 3.0.0 UI migration window (#276, #390). Since 3.0.0
the Tower Web UI ships inside the single root `dsh-tower` client entry (`client.js` plus its
internal `client.*.js` chunks) and is controlled by the profile-only `ui.enabled` config key
(default `true`); the separate `tower-ui` row / `dsh-tower-ui` package identity and its own
version no longer exist. When the loader inventory still lists a row with id `tower-ui` or
package name `dsh-tower-ui` (enabled or disabled), doctor emits a `warn` naming the legacy
row(s) and the migration remedy: run the explicit profile upgrade
(`node scripts/upgrade-profile.mjs --profile <profile-dir> --version <version> --apply`) to detect
and clean the legacy `dsh-tower-ui`/`tower-ui` dependency, `dsh.profile.bundles` entry and loader
row with backups, or remove the legacy package/row from the profile (for example `pnpm remove
dsh-tower-ui` in that profile or `dsh plugin --profile <name> remove dsh-tower-ui`), then reload the
profile and keep only `dsh-tower`. The explicit upgrade surfaces the migration state outside an
on-demand doctor call: its dry run prints a `PENDING LEGACY UI MIGRATION` warning naming each entry,
and `--apply` either cleans the editable entries with backups and verifies none remain or stops with
an unmissable pending-migration warning and exact remediation. While the legacy module is still
registered beside 3.0, the root entry detects it and skips its own duplicate UI registration, so the
UI surfaces never double-register; this compatibility window is limited to the 3.0.x minor line and
removal is required before 3.1.0. Doctor never removes or mutates anything and remains the read-only
pull check; with no legacy row and a readable loader inventory the row is `pass`, and when the
inventory is unavailable it is a `warn` rather than an assumed pass. No separate UI package is
reintroduced.

### Non-Tower capabilities (#188, #189)

Other capabilities can orchestrate agents or land changes without Tower. Doctor records a stance for
each known type in the `foreign-capabilities` check and in `foreignCapabilities`:

| capability | detection | stance | cost of denying it |
| --- | --- | --- | --- |
| Forge change requests | loader row for `@deepseek-ai/dsh-experimental-forge`, or a mounted `forge` service | warn+allow | forge loses its change-request and merge-on-request path, and Tower has no record of what it refused |
| Live sharing | loader row for `@deepseek-ai/dsh-experimental-liveshare`, or a mounted `liveshareShares` service | warn+allow | a shared session loses viewing and bounded writing, and Tower has no record of the share |
| Plugin manager | a visible `plugin_manager` tool, a mounted `pluginManager` service, or a loader row for `@deepseek-ai/dsh-plugin-manager` | warn+allow | the profile can no longer install or enable a plugin from a session, and Tower has no record of the change |
| Auto review | a registered `auto` permission preset, or the `auto-review` loader row | warn+allow | Auto is removed for every session, including unattended runs, and Tower does not replace the reviewer |

Denying is not the default: Tower does not replace any of these capabilities, so a deny entry would
break a real workflow and still leave Tower with no record of the change it refused. `warn+allow`
reports the capability, names the one-line cost of denying it, and leaves it working. Each row also
carries its remedy where an action is possible: keep the capability and land changes through one path
at a time, or turn its row off for a run that must land through Tower. Doctor is read-only here: it
never denies, disables or removes a capability, and it reads only the probes below.

The check passes only when the surface is provably clean and every type is detectable: the loader
inventory answers and lists no matching row, the tool registry lists no `plugin_manager` tool, the
permission preset catalog lists no `auto` preset, and no matching service is mounted. A present
`warn+allow` capability and any type doctor cannot detect both make the same check a `warn`, never a
pass — when the loader inventory is unavailable and no service is mounted, the type is reported as
undetectable instead of assumed absent. A disabled loader row is installed but not mounted: it is
reported in the pass detail and does not warn. The stance set also includes `deny`,
`compatibility` and `deployment-config`; a `deny` row that is present would be a `fail`, because
doctor cannot enforce a stance it only reports (no capability has that stance today). A present
`compatibility` row is reported as supported; a `deployment-config` row is reported as configured at
deployment, because its remedy — if any — was decided where the deployment is built, not here. No
row uses `deployment-config` today; adding one is a change in the same inventory.

Auto review is the combination #188 pins. Selecting the `auto` permission preset puts the reviewer
in front of every native and PTC tool call, and DSH pins a delegated child's approval policy to
`never`: a worker's denied call fails closed, with no approval prompt and no escalation path, while
the same denial in the parent asks the user. Doctor reports Auto as `warn+allow`, not
`compatibility`: compatibility would mean the reviewer already understands Tower protocol calls, and
teaching it that is a change in the auto-review package, not in Tower, so claiming it here would be a
promise Tower cannot keep. The row carries `failureMode` with that sentence, and when Auto is the
selected preset the check detail repeats it.

The inventory is closed only for the types it lists. A new capability that can orchestrate agents or
land changes gets its stance in the same change that introduces it; until then doctor cannot report
it, and the not-detectable warning is what keeps that gap visible instead of silent. Revisit a stance
when the capability's own contract changes — for example, if the reviewer learns Tower protocol
calls, the Auto stance can become compatibility.

`warn` is advisory; `fail` means the repository needs attention before spawning/merging.

The `reports` check names the largest completion report in the repository (`<bytes> B on <mission>`,
against the `gates.maxReportBytes` cap); the same numbers are returned as
`reports: { count, largest: { missionId, bytes } | null, capBytes }`. Reports written before the cap
only produce a `warn`; doctor never rewrites them.

The environment contract is informational; it is not an identity or authorization proof. `tower.repo.init`
still requires the tower role, and `tower.agent.spawn` still checks the live subagent catalog.

## Bounded doctor report (#349)

Doctor runs under a 10000 ms read budget (`DOCTOR_BUDGET_MS`, `host/inspect-budget.js`) and remains
strictly read-only: it never acquires a lock or writes state, board, activity or Git. The registry of
worktrees is read once per call and shared with the ownership checks; checkout status probes overlap
with a bounded concurrency of six and each probe receives an abort signal and the remaining budget.
Caches used by the read path (repository resolution, worktree registry/status, immutable commit-range
facts) are re-validated from filesystem/revision facts on every hit, so any workspace, index, branch,
config or state change is observed by the next doctor run. Each probe-backed cache also captures its
fingerprint before starting Git and stores the answer only if the post-probe fingerprint is still
identical, so a change racing the probe can never poison the next run (Rework F293-4).

A normal report keeps its exact pre-#349 shape: `ok`, `checks`, and the existing top-level fields, with
no degradation keys and no `budget` row. If the budget expires, a probe is aborted/timed out, or a
worktree cannot be inspected in time, the report is an explicit partial result: `ok:false`,
`degraded:true`, `budgetExceeded:true`, `truncated:true`, `degradedReason`, `budgetMs`, `elapsedMs` and
`skippedChecks`; a warn-only `budget` check row names the phase, elapsed time and skipped checks, while
partial `worktrees`, `worktree-links` or `worktrees-orphans` rows say how many recorded worktrees were
inspected and that the partial result is not a clean pass. `worktree-links` is never reported as `pass`
when its audit did not complete: if the budget expires during worktree inspection it is named in
`skippedChecks` and its row is an explicit `warn` saying the link audit was not checked completely /
is partial, how many worktrees were link-checked, and reporting any link issues already found among
those checked checkouts (Rework F293-2); only a completed audit uses the ordinary pass/issue renderer.
The view stops launching probes once the
deadline is spent and returns before the next advisory pass could overrun the budget. A degraded report
never changes health to a pass and never hides a real failure it already found. The same explicit
markers from a partial doctor run are classified as `degraded` and `budgetExceeded` by the #347
benchmark report.
