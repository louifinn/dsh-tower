# Contributing

Thanks for your interest in `dsh-tower`. This is a DeepSeek Harness plugin; the repository root is the bundle itself (`package.json` + `cordis.patch.yml`).

## Engineering philosophy and decisions

Two short documents say what this project refuses to do:

- [PRINCIPLES.md](PRINCIPLES.md) — the numbered refusals. Each one names what it
  refuses and the file plus test or gate that enforces it. A principle whose
  pointer does not resolve fails `npm run docs:check:philosophy`.
- [docs/adr/](docs/adr/README.md) — dated decision records for choices already
  made (ports as data, one `state.json`, `allowAgentControl`, the surface
  budget, the component surface).

Every pull request answers **"which principle does this change touch, or which new
one does it require?"** in the PR template. "None" is not an answer: if no
existing refusal covers the change, say why a new principle is needed. The
concept budget and its classification table are in
[docs/reference/surface-budget.md](docs/reference/surface-budget.md): a config key
or tool may grow only with an ADR or a provably matching deletion, checked by
`npm run surface:check`.

The component axis — who may be switched off — is principle 11 and
[ADR 0005](docs/adr/0005-component-surface.md). It is generated from
[scripts/component-surface.json](scripts/component-surface.json) into
[docs/reference/component-surface.md](docs/reference/component-surface.md) and
enforced by `npm run docs:check:components`: every visible component needs
`title`/`summary`/`disables` in both locales (and every generated row label —
capability or preset — needs the same three strings), the host/health/recovery/review/
merge-gate capabilities may not be gated by any row or boolean key (the
`gateableTools` allowlist is empty since #122), and the component count — 8
visible rows in 2.4.0 — is the fourth baselined surface.

Two cross-cutting contracts cover every tool, so a new tool must satisfy both.
It declares an outer `ToolDefinition.timeoutMs` above the internal budget it wraps in
[host/tool-deadline.js](host/tool-deadline.js) — the whole registered surface is walked by
[tests/cancellation.test.mjs](tests/cancellation.test.mjs), so an omission fails a test rather than a
Host timeout policy (#246). And every blocking phase accepts the caller's `exec.signal` and fails as
the catalogued `cancelled` code with `details:{cancelled, tool, phase, elapsedMs}`, because a call
that can outlive a turn must be stoppable and must never claim nothing happened after it already
started a child (#245).

## Landing changes

`main` is protected with `strict` branch protection. Every change lands through a pull request; direct
pushes to `main` are rejected, including the maintainer's, because protection is enforced for admins.
To merge, a PR must pass all four required checks:

| Required context | What it proves |
|---|---|
| `mount` | the packed tarball mounts in a throwaway profile and registers its surface (`npm run smoke:mount`) |
| `test (24.9)` | the canonical supported-runtime leg: one full `npm run check` on Node 24.9 |
| `test (25)` | the canonical supported-runtime leg on Node 25: one full `npm run check` |
| `test (24.9, windows)` | the canonical supported-runtime leg on `windows-latest`: one full `npm run check` |

The two-step branch-protection cutover is **complete**: the four contexts above are required under
`strict`, the three legacy `test (22)`-style contexts are gone, and the frozen legacy `test` job is
deleted. [docs/operations/ci.md](docs/operations/ci.md) records how step 1 and step 2 were applied and
how to roll back.

The context names come from the workflow job id and matrix values. Renaming a job or a matrix value
changes the required context; update the protection setting in the same PR, or the check never reports
and every PR stays unmergeable. The setting and its verification command are in
[SECURITY.md](SECURITY.md#repository-protection-on-main). The `mount-fixtures` job runs the seeded
smoke failures for evidence but is deliberately **not** a required context. The `live` job is nightly
(and manual-dispatch) only, runs on a pinned host matrix, and is evidence as well: it is never part of
a push or a PR gate.

The supported runtime is gated by the `canonical` job: the contexts `test (24.9)`, `test (25)` and
`test (24.9, windows)` each run exactly one `npm run check`, the same command a human runs locally
(the Ubuntu Node 24.9 leg also runs the tag-only release check, the coverage table and the live-harness
environment check). `npm run check` includes `npm run workflow:check`, which machine-checks this
workflow contract against the workflow text. New gates belong in `npm run check`, never in a
CI-only step. The doc records the exact `gh api` commands, the applied setting and the rollback.

The `test (24.9, windows)` leg measures the platform branches on a real Windows filesystem (see
`tests/platform.test.mjs`), and its name is pinned through `matrix.label` so the context string stays
byte-identical. The same leg split cuts the other way: a platform branch needs the leg that actually
takes it, so a green Windows run is not evidence for a POSIX code path (the timeout tree kill in
`adapters/process-tree.js` is the worked example — its win32 ordering was fixed and proven on Windows
while the Linux legs still stranded a `setsid` descendant, F107). When you change a branch guarded by
`process.platform`, say in the PR body which leg proves it, or prove it on your own host in the test
itself.

There are no mandatory approvals, no CODEOWNERS gate, and **merging your own PR is allowed**: there is
one maintainer, and a mandatory self-approval would be theatre. What replaces the second reviewer is a
written contract.

### Two-key paths and the four-line PR body

"Two-key" here means two independent keys of evidence — the written failure mode and the named test,
on top of the green required checks — not two approvals. A change touching any of these paths carries a
four-line body, in this order:

- `domain/**`
- `app/**`
- `adapters/store.js`, `adapters/persistence.js`, `adapters/*lock*.js`
- `scripts/architecture.mjs`, `scripts/architecture-waivers.json`
- `cordis.patch.yml`

```markdown
Failure mode: <what breaks for a user if this is wrong>
Change: <what changed, one sentence>
Test: <test file and case that fails without this change>
Blast radius: <repositories, state files or tools that can be affected>
```

Those paths decide whether a user's repository is modified or a gate can be bypassed. Every other path
still lands as a PR, but a one-line description is enough. The four lines are evidence, not ceremony:
if the "Test" line cannot name a file, the change needs one first.

### Direct push

There is none. Before the delivery gate (#94 / #96), `main` accepted direct pushes, and #77 proposed
the two-key rule as a path-scoped exception. GitHub branch protection cannot express "direct push
allowed for these paths only", so the exception was dropped instead of documented as a rule the server
would not enforce. An emergency bypass is not a workflow: repairing `main` means changing the setting
deliberately and recording why, not silently pushing.

## Development setup

```bash
git clone https://github.com/louifinn/dsh-tower.git
cd dsh-tower
npm test        # no dependencies to install; Node's built-in test runner only
```

Requirements: Node.js 24.9+ (the supported floor), Git. No package installation is needed for the
offline example suite.

`npm test` is the canonical full suite and CI runs it inside `npm run check`. On a constrained Windows
machine — or when several agents share the host and the unbounded parallel run makes untouched files
flaky — run the same files through the bounded runner: `npm run test:shards` (sequential batches of 25)
or `node scripts/test-shards.mjs --size 10`. It enumerates exactly `tests/*.test.mjs`, runs every batch even
after a failure, and exits 1 if any batch failed; `tests/test-shards.test.mjs` pins the file-set
equality. The runner only changes how a loaded local machine runs the suite, never what CI runs.

The property-based PR tier (`npm run test:property`) does need the dev dependencies: run `npm ci` once, then `npm run test:property`. It is part of `npm run check` and runs on every CI matrix leg; the nightly long tier is `npm run test:property:long`. See [tests/README.md](tests/README.md#property-based-tests-fast-check-130).

The opt-in live suite is the exception: install it once with
`npm ci --prefix tests/live && npx --prefix tests/live playwright install chromium`, then run it with `npm run test:live`
against a disposable `DSH_HOME` under the OS temp directory and a booted isolated profile. The guard
refuses the operator's real `DSH_HOME` and any profile under `DSH_HOME/profiles`. Direct
`node tests/live/run.cjs --check` validates the environment and Playwright resolution without a browser. See
[tests/README.md](tests/README.md#2-real-web-runtime-isolated-profile). The live suite is not part of
the push gates; CI schedules it nightly.

## What to change

- `index.js` — Host entry: Cordis apply/effect glue, the mode guard and prompt section; the `/tower` command lives in `host/mode-command.js` and the `tower_mode` handler bodies (`runTowerMode`/`runTowerControl`) in `host/session-tools.js`.
- `host/` — the composition root and session/process glue (`tool-registry.js` facade over `tool-runtime.js`/`tool-capabilities.js`/`tool-observers.js`, `mode-state.js`, `config.js`, `hmr.js`, `modeStore.js`, `doctor.js`); `adapters/` — the only I/O implementations (store, git, archive, leases, locks); `app/` — use cases; `domain/` — the pure core.
- `worker.js` — the `tower-worker` preset policy (tool surface + protocol text).
- `host/preset-worker.js` / `host/preset-reviewer.js` — the two Tower-owned preset declaration rows (`dsh-tower/preset-*`). They keep the row config in `cordis.patch.yml`, forward it to `ctx.agentPresets.register()`, and give each preset row its own Plugins-page label; do not mount the shared `@deepseek-ai/dsh-agent-preset` for these rows.
- `tests/` — add a regression test for every behavior change. The offline suite is `tests/*.test.mjs`; an invariant over a pure domain function belongs in `tests/property/*.prop.mjs` (fast-check) rather than a hand-rolled randomized loop, and `tests/no-random.test.mjs` enforces that. Live-runtime scripts are documented in `tests/README.md`. Release evidence has exactly one home — the [release-evidence section of `tests/README.md`](tests/README.md#release-evidence) — which this file and the [release guide](docs/guide/release.md) both link instead of restating a run; measured run counts and durations stay in the CI job log, and `npm run docs:check` fails if either page stops naming that anchor or the newest evidence block restates a run-local number. The same gate rejects provisional markers left in live release context — the newest `COMPATIBILITY.md` row, the live `CHANGELOG.md` sections, the newest evidence block and release-guide prose — naming the file, line and token. It deliberately scans inline code in the newest `COMPATIBILITY.md` row and newest evidence block, while the live `CHANGELOG.md` sections and release guides ignore inline/fenced code examples. The measured totals belong in the newest `COMPATIBILITY.md` row, where every structured category must be present and is checked against a dev-only facts JSON by `scripts/release-evidence.mjs` as the [release guide](docs/guide/release.md#release-evidence--the-one-place) describes; the newest evidence block is checked only for numeric claims it actually states. A release's block is cited by the versioned anchor its heading produces (`#2160-release-evidence-2026-12-20` for 2.16.0), which is stable once the release is recorded.
- `scripts/architecture.mjs` — the fitness rules; `scripts/architecture-waivers.json` — the only exemptions, each with a `reason` and an `owner`/`ref`. An entry without a reason fails the blocking `waiver-contract` rule, The three layering rules that keep the core pure — `domain-pure`, `host-scope`, and `no-lib-from-core` — cannot be waived at all. The `let` scan behind `host-scope` is statement-aware: every binding of every top-level declaration is recorded, and only `host/**` may hold ambient state.
- `scripts/upgrade-profile.mjs` — the profile upgrade (`node scripts/upgrade-profile.mjs --profile <dir> --version <v> [--apply]`): dry-run by default, backs up `package.json` and `pnpm-workspace.yaml` before editing the dependency and the release-age exclusion, then runs `pnpm install --prefer-offline`; one bounded recovery retry handles a broken lockfile (`ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`) with `--fix-lockfile` alone in the inherited pnpm environment, and a stale/outdated lockfile (`ERR_PNPM_OUTDATED_LOCKFILE`) or a non-TTY modules purge refusal (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`) with explicit `--no-frozen-lockfile` and `CI=true` in the pnpm child environment. It never retries or bypasses a release-age policy refusal, reports only the flags/environment actually used (including in the exhausted-retry manual remedy), and restores the pre-run profile files byte-for-byte on failure; see the [post-release profile upgrade](docs/operations/runbook.md#post-release-profile-upgrade) runbook section.
- `docs/` — current instructions show direct-node commands (`node scripts/<tool>.mjs --flag ...`), never an unqualified `npm run <script> -- --flag` example: on Windows PowerShell, after `--`, PowerShell drops the separator and npm then consumes `--flag` as its own config, so only a note that names PowerShell and gives the direct-node alternative (a trap example or an explicitly bash/CI-only mention) may quote the npm shape. `npm run docs:check` rejects any other occurrence with file and line. Prose that quotes an exported numeric constant uses paired markers inline after prose on the same line, with each pair on one line, such as `at most <!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const --> rows`; a line beginning with `<!--` starts an HTML block and splits the paragraph, so marker-led lines fail. `npm run docs:check` imports the owning module from the checked tree and checks the claim, failing with file, line, constant, expected and actual. Register a new guarded export in `GUARDED_CONSTANT_MODULES` (`scripts/lib/doc-constants.mjs`), never a copy of its value; unknown, malformed or unclosed markers fail, and examples inside inline or fenced code are ignored. See [docs/reference/testing.md](docs/reference/testing.md#guarded-documentation-constants-367).
- `types/` — the published declaration surface (`package.json` `types` is `types/index.d.ts`). The vocabulary block in that file is generated from the runtime constants by `npm run types:generate` and gated by `npm run docs:check:generated:types`; never edit it by hand. `tsconfig.strict.json` turns `noImplicitAny` on for an explicit file list that may grow but never silently shrink: add a file, then record it with `npm run types:strict:write` (a removal also needs `--allow-shrink`). `npm run types:coverage` fails when a shipped runtime `.js` file is outside the `tsc` program.

## Pull request checklist

1. `npm run check` passes locally — it is the canonical gate, and the `canonical` CI legs run exactly that once per leg (the offline suite, the property PR tier, `npm run support:check`, `npm run workflow:check`, the docs/pack/architecture/types/domain gates). On a constrained Windows host, `npm run test:shards` is the documented way to run that offline-suite portion without oversubscribing the machine.
2. New behavior has a test. Bug fixes should add a test that fails before the fix.
3. No secrets, tokens, personal paths, session logs, or generated artifacts are added. `.gitignore` covers local acceptance output; do not force-add it.
4. Keep the public API and state-file formats compatible; if a change is breaking, call it out in `CHANGELOG.md` and bump the version.
5. Update `README.md` / `README.en.md` when the user-visible behavior changes.
6. If you touched `cordis.patch.yml`, `index.js`, `skills.js`, or `tools/`, run `npm run smoke:mount` (see below).
7. A commit carries `Refs #n` or `Fixes #n`; a P0/P1 closure carries `verified-by:` and `commit:`, and `npm run audit:issues` reports no new failures.
8. A regression closure carries the six-field record from
   [docs/operations/incident.md](docs/operations/incident.md) and `npm run audit:regressions`
   reports no failure; a `Regression test:` path must exist.
9. If you added a config key or tool, `scripts/surface-baseline.json` and
   [docs/reference/surface-budget.md](docs/reference/surface-budget.md) are updated in the
   same PR, and `npm run surface:check` passes. Advertised surface figures have one stored
   source: the dated entries in `scripts/surface-baseline.json` (`surfaces`, `profiles`,
   `profileBytes`, and `build` for the all-on build figure and default-mounted count). A
   mission that moves a figure authors that baseline entry and its dated decision first,
   then runs `npm run surface:sync` to regenerate the marked prose blocks in `README.md`,
   `README.en.md` and `docs/reference/surface-budget.md`. Sync only propagates stored
   figures; it never edits the baseline or invents a decision. Do not edit inside the
   `tower-surface-sync` markers. `tests/surface.test.mjs` reads baseline-owned counts
   from the JSON at run time; other fixture suites that still pin literals (for example
   authorization, cancellation and mount-smoke) must be updated by hand. `npm run
   surface:check` fails on any derived block or recognized scanned prose figure that
   disagrees, naming the file, expected and actual value; hand-written figures outside
   the scanner's spelling rules (some README headings and default-profile lines) are
   not all covered — see `docs/reference/surface-budget.md` under #340.
   A visible component change also updates
   `scripts/surface-baseline.json` (`components`), `scripts/component-surface.json` and
   `docs/reference/component-surface.md` (`npm run docs:generate:components`), and must pass
   `npm run docs:check:components`. A new visible capability row also ships its own
   `<specifier>/locale/*.json` row label via `npm run docs:generate:locale` and passes
   `npm run docs:check:generated:locale`; a preset-declaring row does the same through
   `PRESET_LOCALES`, and every generated row label (capability or preset) must keep
   `title`/`summary`/`disables` in both locales (see
   [architecture/overview.md](docs/architecture/overview.md#row-display-metadata-121)).

## Mount smoke

The offline suite never loads a host, so it cannot see a bundle that fails to mount. The smoke
packs this package, installs the pinned host into a temp directory, adds the tarball through
`dsh plugin`, and boots the throwaway profile through the real loader:

```bash
npm run smoke:mount      # asserts the loaded surface; under two minutes
npm run smoke:fixtures   # proves the smoke still fails for the right seeded reasons
```

It needs network access the first time (the host install) and `pnpm` on `PATH` (the plugin CLI's
package manager). `scripts/mount-smoke/host.json` is the single host build pin: bump it and the
newest `COMPATIBILITY.md` row together — a unit test fails when the two disagree. The fixtures
rename one tool id and remove the `tower-skills` row to prove the red run names the cause rather
than only counting rows; CI runs them in the `mount-fixtures` job, sharing one cached host install
through `--host-dir`.

Coverage is reported by `npm run test:coverage` in CI. It is a signal, not a gate: no threshold,
no baseline, no badge.

## Releasing

A release is one page of steps with exact commands: [docs/guide/release.md](docs/guide/release.md).
In short: prepare the release commit (bump `package.json`, move the changelog entries under a
`## <version>` heading, run the real suites and emit the dev-only facts JSON with
`scripts/release-evidence.mjs --emit`, render the newest `COMPATIBILITY.md` row clause from it with
`--render`, then verify the row and evidence block with `--check` before committing; agree with
`scripts/support.json`); run the prepublish gate (`npm run release:prepublish` — read-only,
offline); publish, the human-only step with 2FA; create the annotated tag, run the tag guard, then
push it; write the GitHub Release from cumulative notes.

Two rules are easy to get wrong: **publish before tagging** (or delete the tag if publish fails),
and a release **may not be tagged while its milestone holds an open P0/P1** unless the release
notes say why. `npm publish` is the only human-only step (2FA).

`npm run release:check` prints `git describe`, the previous tag, the commits since it and whether
Unreleased is non-empty on every run. It warns on a PR; on a tag push it fails closed when the tag
is not an annotated `v<version>` object, its commit is not in HEAD's history, the tree is dirty,
`package.json` did not move past the last tag, the CHANGELOG has no non-empty section for the
version, or the support manifest disagrees with its restatements. The same guard also runs before
`npm publish` through `prepublishOnly` (`npm run release:prepublish`, `--mode prepublish`), where a
tag that does not exist yet is allowed because publishing precedes tagging.

## Tracker board

Priority lives in the `P0`–`P3` labels; open titles carry no `[P*]` prefix. The saved queries — open
P1, unmilestoned P0/P1, closed this week by area, and the milestone check that blocks a release — are
in [docs/board.md](docs/board.md).

## Commits, closures and evidence

### Trailers

Put the issue trailer on its own line at the end of the commit message:

- `Refs #n` — the commit touches issue n but does not complete it.
- `Fixes #n` — the commit completes the issue; GitHub closes it when the change reaches `main`.

One trailer per issue, and exactly one of the two per commit. `Fixes` is not decoration for work that a
later commit still has to finish.

### The two-line closure contract

A closure on a P0/P1 is a pointer, not prose. The closing comment starts with these two lines:

```text
verified-by: tests/<file>.test.mjs
commit: <sha>
```

- `verified-by:` names a test file that exists in the repository (under `tests/`, or named `*.test.*` /
  `*.spec.*`). A script or a doc is not a test.
- `commit:` names the commit that landed the change.

Prose may follow. A closure without the two lines is treated as unverified, and the audit below fails
on it.

### Checking closures offline

The audit reads a local export; it never calls GitHub, so it cannot pass because of a network outage or
a token. Produce the export once (network), then audit it offline:

```powershell
# 1) Export (PowerShell; no jq needed)
New-Item -ItemType Directory -Force tracker | Out-Null
$all = foreach ($n in (gh issue list --repo louifinn/dsh-tower --state all --limit 500 --json number --jq '.[].number')) {
  gh issue view $n --repo louifinn/dsh-tower --json number,title,state,labels,closedAt,body,comments | ConvertFrom-Json
}
@{ issues = @($all) } | ConvertTo-Json -Depth 8 | Set-Content tracker/issues.json -Encoding utf8

# 2) Audit (offline)
node scripts/issue-audit.mjs                          # every closed P0/P1 in tracker/issues.json
node scripts/issue-audit.mjs --since 2026-10-22       # only closures on/after the convention date
node scripts/issue-audit.mjs --tracker path/to/export.json --json
```

The bash equivalent of step 1 is the same `gh` calls piped through `jq -s '{issues: .}'`.

Exit codes: `0` — every checked closure names an existing test file (a missing `commit:` is a warning);
`1` — at least one pointer is missing, nonexistent, not a test, or outside the repository; `2` — the
export is missing or malformed. `--strict` promotes the missing-`commit:` warning to an error.
`tracker/` is a local snapshot and is gitignored; regenerate it instead of committing it.

## Regressions and incidents

The `regression` label means **"worked in a released version, then stopped"**. It is
narrower than `bug` and mutually exclusive with it for a shipped break: a user
could rely on the old behavior, so the record must say which release broke it and
which test prevents it from happening again.

Roster truth is the load-bearing incident rule (F73): absence of a catalog
observation is not death. A live roster row may only become stale after
consecutive missing observations spanning twice `spawn.staleMs`, never from an
empty or partial catalog; a row already marked stale that calls
`tower_complete` itself must be revived, because a stopped worker cannot call
tools. Revival and the roster settle are not a separate bookkeeping step: they
run inside the completion's own state-lock transaction, so an in-flight
watchdog sweep sees either the row before the completion or the closed
(`inactive`) one — never an `active` row its snapshot never observed. A sweep
that still wins the lock makes the completion re-prepare instead of failing
with `stale-base`. Keep the default `spawn.staleMs` at least three times the
watchdog poll interval (10 s); `tests/roster-watchdog.test.mjs` pins these
guards, including the interleavings.

Roster reads are bounded (#286). Every parent catalog read races a per-parent
deadline (20000 ms by default) and a timed-out parent is `unavailable:
observe-timeout`, never an empty catalog: only observed rows enter the
observation, so a timeout confirms no absence and writes nothing. The spawn
pre-flight refuses (`spawn-unavailable`, `details.phase:"observe"`) rather than
start a worker on a timed-out read, and the watchdog runs one bounded pass at a
time, recording the last tick's counters for doctor's `observation` row — a
timed-out tick is degraded (`warn`), never healthy. When a row's parent catalog
stays unreadable, the only supported retirement is the adopt operator action
`retireUnreadable` with `confirm:"RETIRE_UNREADABLE_CATALOG"`; it retires only
rows unreadable in that same call and records the parent and the failure, so
never hand-edit `state.json` to clear one. `tests/observation.test.mjs` pins the
bound, the refusal and the operator trail.

A closed `regression` issue carries the six-field record from
[docs/operations/incident.md](docs/operations/incident.md) (symptom, introduced in,
blast radius, root cause and fix, regression test, released in). The one checkable
line is `Regression test:`, which must name a test file that exists. The same
`tracker/issues.json` export from above is audited offline:

```powershell
node scripts/regression-audit.mjs
node scripts/regression-audit.mjs --tracker path/to/export.json --json
```

Exit codes: `0` — every closed regression names an existing test; `1` — a line is
missing or the path is nonexistent/non-test; `2` — the export is missing or
malformed. The fixture in `tests/regression-audit.test.mjs` seeds a missing path
and a valid one, so the rule cannot quietly become prose.

## Commit style

Conventional-commit prefixes are preferred: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`. Keep the subject line in the imperative mood. Add the issue trailer (`Refs #n` / `Fixes #n`) described above.

## Reporting issues

Include the DSH version, Node.js version, the exact `/tower` or tool input, and the relevant error text. Redact paths, tokens, session ids, and any personal data from logs before posting. For security issues, see [SECURITY.md](SECURITY.md).
