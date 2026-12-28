# Release checklist

One page, in order. A release is a claim — `npm run release:check` is the mechanical half of it, and
the only **human-only** step is `npm publish` (npm credentials + 2FA). An agent can do everything
else in this repository.

The guard has three modes, all run by the same script:

| Mode | When | Behavior |
|---|---|---|
| `pr` (default) | every push/PR | warns about a version that has not moved, missing notes or a tag that does not match `v<version>`; never blocks the PR |
| `--mode tag` | after you create the release tag, before you push it | **fails closed** on everything below and exits 1 |
| `--mode prepublish` | before `npm publish`, through `prepublishOnly` | **fails closed** on the release claim, but allows the tag to be absent or already published |

## Release-train policy (owner decision 2026-12-20)

[ADR 0024](../adr/0024-release-channels-and-issue-delivery.md) records the
binding policy for version boundaries and issue delivery:

- A **stable release** is the three-piece set: annotated tag `v<version>`,
  npm publish to `latest` with `next` synced to the same version, and a GitHub
  Release marked Latest. A **pre-release** uses an annotated tag
  `v<version>-rc.N`, npm publish to `next` only, and a GitHub Release marked
  Pre-release (`--latest=false`) with cumulative notes; `latest` stays on the
  last stable. There is no separate rc dist-tag and no alpha line.
- No issue-bearing version is tag-only: an issue may be closed only after the
  rc or stable release that contains it has been published and verified.
- 2.16.0 is the final planned 2.x minor; after it ships, 2.x features freeze
  and only a critical 2.16.x repair may be cut from the `v2.16.0` tag.
- `3.0.0-rc.1` is feature-complete. `rc.2` (and later) is cut only when the
  published candidate needs changes. The final RC candidate soaks for at
  least 72 hours after publication with no new unresolved P0/P1 regressions,
  green gates, real mount smoke and verified upgrade/migration paths; any new
  RC restarts that 72-hour window before `3.0.0` is published as stable.
- Automatic cleanup (#408–#412) is **default-on** in the next supporting
  candidate, `3.0.0-rc.4`. Any release notes for a candidate that includes it
  must lead with the upgrade warning from [Automatic cleanup](automatic-cleanup.md):
  once the upgraded build is attached, the first real trigger can reclaim
  pre-existing eligible records with no grace period or migration marker, so
  users who want to keep old checkouts must set effective
  `worktrees.autoCleanup.enabled: false` before first attach. Preparing these
  docs or generated references is not a release claim: do not state that
  `3.0.0-rc.4` is published, tagged, CI-green or that `3.0.0` is stable.

`--mode tag` checks that `refs/tags/<tag>` exists, that `git cat-file -t refs/tags/<tag>` answers
`tag` (an **annotated tag**, never a lightweight `commit`), that the tag's commit is in HEAD's
history, that the tree is clean, that `package.json` agrees with the tag, that `CHANGELOG.md` has a
non-empty `## <version>` section, and that `scripts/support.json` agrees with its restatements.
`--mode prepublish` runs the same release-claim checks (dirty tree, version/tag agreement, the
version's CHANGELOG section, support drift) but tolerates a version whose tag does not exist yet —
publishing precedes tagging — and rejects a lightweight or foreign tag at HEAD. `npm publish` runs
it automatically through `prepublishOnly`; the mode is also available as
`npm run release:prepublish`.

## Milestone rule (before step 1)

A release may not be tagged while its milestone holds an open P0/P1, unless the release notes say
why it was accepted:

```bash
gh issue list --state open --search 'milestone:2.1.0-beta.1 label:P0,P1' --json number,title
```

Empty output → proceed. Non-empty → close the issues (with the two-line closure contract in
[CONTRIBUTING.md](../../CONTRIBUTING.md#the-two-line-closure-contract)), or name each accepted
issue and the reason in the release notes. The same query is saved in [the board](../board.md);
comma means OR inside `--search`, while `--label P0,P1` matches one literal label name and returns
nothing.

## 1. Prepare the release commit

Everything an agent can do belongs in one release PR against protected `main`:

- bump the version in `package.json`;
- move the Unreleased entries under a `## <version>（YYYY-MM-DD）` heading in `CHANGELOG.md`. Keep
  the `## 未发布（Unreleased）` heading (it may be empty). The tag and prepublish guards require a
  non-empty section for the released version; the PR-mode warning treats a non-empty Unreleased
  section as notes-in-progress;
- for any candidate containing automatic cleanup (#408–#412), lead its notes
  with the pre-attach preservation warning above, and keep the hand-written
  EN/ZH config/tools/upgrade guidance, generated config/tool/facade/types
  references and the published file manifest in sync before running the
  prepublish gates (`npm run docs:check`, `npm run docs:check:generated`,
  `npm run docs:check:generated:config`, `npm run docs:check:generated:types`,
  `npm run pack:check`); preparing those files does not publish or tag the
  candidate;
- add the `COMPATIBILITY.md` row. The file keeps the columns
  `| dsh version | tag / commit | verified on | what was run |`: put the **host build in cell 0**
  and the **tag in cell 1**:

  ```markdown
  | 0.2.2-rc.3 | v2.9.0 | 2026-11-17 | `npm test`, `npm run support:check`, `npm run docs:check`, mount smoke |
  ```

  `host/compatibility.js#parseCompatibility` reads cells 0–3 only: never insert a column before the
  tag and never add one before "what was run", or `tower.repo.doctor({})` inside `tower_script` stops seeing the row. The host pin
  in `scripts/mount-smoke/host.json` must equal cell 0 of the newest row (a unit test enforces it).
  Bump `scripts/support.json` first when the floor moves: `npm run support:check` fails unless the
  package engines, the mount host pin, the live CI matrix and this row all state the same Node/DSH
  pair;
- run the offline gates and commit the result.

Before landing a wave, read what the gate last saw instead of trusting a green
memory: a complete `tower.mission.preflight({ missionId })` inside `tower_script` leaves one
`gate.aggregate` activity row — the tip it judged, the base it compared, and how
many declared checks that tip corroborates, plus whether the gate passed — and
the doctor carries the same fact as one advisory line:
`aggregate: last full gate passed at <sha>; N mission(s) merged since` when the
recorded evaluation passed, `aggregate: last full gate completed with blockers
at <sha>; N mission(s) merged since` when it completed but refused (a refusal is
never shown as a pass), or `aggregate: no recorded full gate` when there is no
usable row. Both report only: there is no blocker, no automatic run and no state
field behind them, so nothing waits on them. Read the line before merging a
wave; when it says the last full gate is older than the merges you are about to
land, re-run preflight near the end of the wave for a fresh row.

### Release evidence — the one place

Release evidence is recorded in one place, the [release-evidence section of
`tests/README.md`](../../tests/README.md#release-evidence), never copied into the CHANGELOG or this
guide. A release adds its block there as `### <version> release evidence (YYYY-MM-DD)` — newest
first, heading stable because older notes link its GitHub anchor — and the block names the checked
surface figures and the gates by pattern. Run-local numbers (declaration, pass, skip and file counts,
wall-clock and durations) are refused in that newest block by `scripts/check-docs.mjs`, which runs
inside `npm run docs:check`: record the measured totals in the newest `COMPATIBILITY.md` row instead,
where `scripts/release-evidence.mjs` verifies them against the structured facts below. Older blocks
are frozen records.

#### Placeholder guard (#366)

`npm run docs:check` — part of `npm run check` and `npm run release:prepublish` — rejects unfinished
release markers in live release context: the newest `COMPATIBILITY.md` row, the live `CHANGELOG.md`
sections (Unreleased plus the newest version), the newest release-evidence block in
`tests/README.md`, and the release guides/reference prose. The refused tokens are the uppercase
markers `PROVISIONAL`, hyphenated `PENDING-` markers and `@NAME@` templates such as `@MOUNT@`; every
failure names the file, line and token. Historical rows and blocks and lowercase prose are not
flagged. Inline code is deliberately scanned in the newest `COMPATIBILITY.md` row and the newest
`tests/README.md` evidence block, because a provisional value may be formatted as code there; the
live `CHANGELOG.md` sections and the release guides ignore both inline and fenced code because those
pages carry literal examples. Replace a provisional row with measured values before a release PR
lands; a release tree that still contains one fails locally.

#### Structured release-evidence facts (#366)

The newest `COMPATIBILITY.md` row is checked by `scripts/release-evidence.mjs` against a small
dev-only JSON facts file produced from the real measurements. The facts file is **not committed**:
its counts describe one release run and drift as soon as a test file or packed file lands. Keep it
outside the tracked tree, for example in a temporary directory or `<git-common-dir>`.

1. Bump `package.json` and move the changelog notes first, then run the real measurements and keep
   their structured outputs. `scripts/test-shards.mjs --summary` writes the batch plan/outcome JSON;
   its raw stdout/stderr log and the raw `node --test tests/property/*.prop.mjs` output carry Node's
   `tests` / `pass` / `fail` / `skipped` summaries. The mount-smoke duration and wall-clock arguments
   are optional and must be copied verbatim from the real mount log; omit them if no measured smoke
   exists. In a POSIX shell:

   ```bash
   tmp="$(mktemp -d)"
   node scripts/test-shards.mjs --summary "$tmp/shards.json" -- --test-concurrency=1 > "$tmp/shards.log" 2>&1
   node --test "tests/property/*.prop.mjs" > "$tmp/property.log" 2>&1
   node scripts/release-evidence.mjs --emit "$tmp/release-evidence.json" \
     --version "$VERSION" \
     --shards-summary "$tmp/shards.json" --shards-log "$tmp/shards.log" \
     --property-log "$tmp/property.log" \
     --mount-status pass --mount-duration "$MOUNT_DURATION" --mount-wall "$MOUNT_WALL" \
     --verified-on "$VERIFIED_ON"
   ```

   On PowerShell redirect the same runs to files. `--emit` derives the offline file list/count from
   `tests/*.test.mjs`, the property file count from `tests/property/*.prop.mjs`, the pack count from
   the non-empty lines of `scripts/pack-manifest.txt`, and the host pin/Node floor from
   `scripts/support.json`. It refuses a non-green shard summary, failed batches, non-zero
   cancelled/todo counts, a non-zero failure count, arithmetic drift or a plan that no longer
   matches the live test files. It never computes or invents a duration.

2. Render the canonical clause from those facts and put it in the newest row's "what was run" cell;
   keep the measured mount-smoke prose and the host/Node/tag wording around it:

   ```bash
   node scripts/release-evidence.mjs --render --facts "$tmp/release-evidence.json"
   ```

3. Check the row and evidence block before committing the release PR. `--check` is read-only and
   offline:

   ```bash
   node scripts/release-evidence.mjs --check --facts "$tmp/release-evidence.json"
   ```

   The check enforces:
   - `tests.total = tests.pass + tests.skip + tests.fail`, `tests.fail = 0` (the newest row's
     explicit pass/fail/skip words must agree), and the same total rule for the property tier;
   - the offline file list/count equals the live `tests/*.test.mjs` set and follows the shard
     runner's declared plan: batches of at most 25 files, `batches = ceil(files / batchLimit)`, every
     batch full except the last, with `batchSizes` equal to that plan;
   - the property file count equals `tests/property/*.prop.mjs`, the pack file count equals the
     manifest line count, support node/dsh equals `scripts/support.json`, and the facts release
     version equals `package.json`;
   - the newest `COMPATIBILITY.md` row is **fail-closed**: it must carry a recognized numeric claim
     for every structured category — tests totals (`total`/`pass`/`fail`/`skip`), offline file count,
     shard batch plan (`batches`/`limit`/`sizes`), property `total`/`files`/`pass`/`fail`/`skip`, and
     pack file count. A missing or reworded category (for example `totals:` without the recognized
     `totals N tests: P pass / F fail / S skip` form, or `pack check:` instead of `pack:check: N
     files`) fails naming the file, line, field, expected facts value and actual
     missing/unrecognized; a disagreeing value names the actual value instead (for example
     `COMPATIBILITY.md:8: tests.pass expected …, actual …`). Use `--render` for the exact canonical
     wording;
   - the newest `tests/README.md` release-evidence block is **optional-by-presence**: any recognized
     numeric claim it does state must equal the facts, but it is not required to restate measured
     numbers (the #229 rule above keeps run-local figures out of that block), so unrelated prose
     there is untouched;
   - any recorded mount-smoke `duration`/`wall` text appears verbatim in the newest row.

   The facts JSON stays out of the commit; re-run `--emit` and `--check` if the tree changes. The
   placeholder guard is always on inside `docs:check`; the structured `--check` is the release-prep
   step because its dev-only facts file is not committed.

Merge the release PR, then continue from a **clean clone/worktree at the merge commit** — not the
integration worktree. The guards refuse a dirty tree, so run the remaining steps from a checkout
whose `git status --porcelain` is empty.

## 2. Run the prepublish gate

```bash
npm ci
npm run release:prepublish
```

That command is the same `prepublishOnly` hook `npm publish` runs, and it is deliberately
read-only and offline: the release guard in `--mode prepublish`, `support:check`, `docs:check`
(including the release placeholder guard), every `docs:check:generated*` check and `pack:check`. It
never writes the tree, installs, publishes, touches git/gh or reaches the network, so it is safe to
run on a laptop and fast enough to run on every publish. It fails closed on a dirty tree, a
version/tag mismatch, a missing CHANGELOG section for the version, support drift or a provisional
placeholder left in live release context; if it is red, publish nothing. The structured
`scripts/release-evidence.mjs --check` from step 1 is the release-prep companion check.

## 3. Publish — human-only (2FA)

```bash
git status --porcelain          # must be empty: files:["docs/"] packs untracked docs too
npm test && npm run docs:check && npm run pack:check
npm pack --dry-run              # inspect the published file list
npm publish --tag next --otp <code>
npm view dsh-tower dist-tags --json
npm view dsh-tower@next version
```

- `npm publish` re-runs the prepublish gate through `prepublishOnly`; a red gate aborts the publish.
- Publish pre-releases with `--tag next`, **never** `latest`; `latest` moves only for a stable
  minor.
- Publish **before tagging**. If publishing fails, do not tag. If you already tagged, delete it
  (`git tag -d <tag>` and `git push --delete origin <tag>`) instead of leaving a tag on an
  unpublished commit.
- Both checks must name the version just published, and `next` must differ from `latest`.

## 4. Annotated tag on the published commit

```bash
git tag -a "v2.1.0-beta.1" -m "dsh-tower 2.1.0-beta.1"
node scripts/release-check.mjs --mode tag --tag v2.1.0-beta.1 --no-tag-run-wait
git push origin "v2.1.0-beta.1"
git for-each-ref refs/tags/v2.1.0-beta.1 --format='%(objecttype)|%(subject)'
git cat-file -t refs/tags/v2.1.0-beta.1   # tag, never commit
# tag|dsh-tower 2.1.0-beta.1      (a lightweight tag prints commit, and is not allowed)
```

Run the guard **after** creating the tag (it inspects the tag object) and **before** pushing it.
This is the pre-push guard, so no workflow run can exist for the tag yet: pass
`--no-tag-run-wait` to skip the tag-run poll here (step 6 runs it after the push).
Invoke it directly with `node`: on Windows PowerShell, `npm run <script> -- --flag` is not a reliable
form because after `--`, PowerShell drops the separator and npm then consumes `--flag` as its own
config; direct `node scripts/release-check.mjs --mode tag ...` works in PowerShell, cmd and bash. CI
never passes flags — it runs `npm run release:check` and derives the mode from
`GITHUB_REF_TYPE`/`GITHUB_REF_NAME` — so the same guard runs on the tag push too.
It prints one facts line — `… tag-type=tag|commit|- reachable=yes|no|- worktree=clean|N-dirty|unavailable` —
followed by any findings, and exits 1 instead of passing when: the tag is not exactly `v<version>`,
`refs/tags/<tag>` does not exist, the object is a lightweight tag, the tag's commit is not in HEAD's
history, the tree is dirty, the version did not move past the previous version tag, the CHANGELOG
has no section for the version, or the support manifest disagrees with its restatements. A probe
that cannot answer (`git status --porcelain`, `git tag --list`, `git tag --points-at HEAD`) is an
error in the release modes — never a skipped check — so a corrupt index or an unreadable tag
namespace fails the guard instead of passing it. A tag push in CI re-runs the same mode with
`GITHUB_REF_TYPE=tag`, so the check is not only local.

The pushed tag must be exactly `v<version>`. The guard resolves the previous tag from `<tag>^`; this
is why tagging a commit whose `package.json` did not move fails.

## 5. GitHub Release with cumulative notes

A Release body is not just its own CHANGELOG section: it carries **every** section after the
previous GitHub Release (see [Cumulative Release notes](#cumulative-release-notes--累积发布说明)
below). `scripts/release-notes.mjs` is the authority for that body — do not hand-extract a single
section. The checklist step is `node scripts/release-notes.mjs --version <v> --since <prev-release> --output notes.md`, then pass that file to `gh release create`/`gh release edit` with `--notes-file notes.md`.

On Windows PowerShell, call the script directly: `node scripts/release-notes.mjs --version <v> --since <prev-release> --output notes.md` works in PowerShell, cmd and bash. The `npm run release:notes -- --version <v> --since <prev-release> --output notes.md` form breaks there because after `--`, PowerShell drops the separator; npm then consumes `--version` (and the other flags) as its own config, so the script receives bare values or nothing and exits with a usage error. That npm form is safe only in bash/CI, where the separator survives.

```bash
# Stable release (the common case): no pre-release flags.
VERSION=2.3.0
SINCE=2.1.0                 # the previous GitHub Release, not the previous tag
node scripts/release-notes.mjs --version "$VERSION" --since "$SINCE" --output notes.md
node scripts/release-notes.mjs --version "$VERSION" --since "$SINCE" --check notes.md
gh release create "v$VERSION" --title "dsh-tower $VERSION" --notes-file notes.md --verify-tag
# editing a Release that already exists (for example, to correct its window):
gh release edit "v$VERSION" --notes-file notes.md
gh release view "v$VERSION" --json tagName,isPrerelease,body
```

```bash
# Pre-release variant (a beta, for example 2.5.0-beta.1): mark the Release and keep "latest"
# on the previous stable Release.
VERSION=2.5.0-beta.1
SINCE=2.4.2                 # the previous GitHub Release; a pre-release counts as one too
node scripts/release-notes.mjs --version "$VERSION" --since "$SINCE" --output notes.md
gh release create "v$VERSION" --title "dsh-tower $VERSION" --notes-file notes.md \
  --prerelease --verify-tag --latest=false
```

`--check notes.md` exits 1 when the file differs from the generated text (it prints the first
differing line and both byte counts), so a correction is verifiable. The script exits 2 on a
missing/unknown flag, an invalid version, `since >= version`, or an empty window; it never emits a
Release body it cannot justify.

`--verify-tag` refuses to create the tag at the default branch when the pushed tag is missing. A
beta Release adds `--prerelease --latest=false`: GitHub marks it as a pre-release and keeps the
"latest" marker on the stable Release. Releases are what consumers and the plugin directory can
see — a tag alone is not a release.

## 6. Confirm the tag run and record its URL

A pushed tag is not evidence that a workflow ran for it (#299): the push can fail, or the
`GITHUB_REF_TYPE=tag` job can be skipped, leaving a tag with no green run. After the push (and the
GitHub Release), ask GitHub for the tag's run:

```bash
node scripts/release-check.mjs --mode tag --tag "v2.1.0-beta.1"
# release-check: waiting up to 120s for the workflow run of v2.1.0-beta.1 ...
# tag-run: completed success
#   url: https://github.com/louifinn/dsh-tower/actions/runs/<run-id>
# release-check: ok
gh api "repos/{owner}/{repo}/actions/runs?branch=v2.1.0-beta.1&per_page=3" \
  --jq '.workflow_runs[] | [.id, .status, .conclusion, .html_url] | @tsv'
```

The guard polls for a bounded window (default 120 s; `--tag-run-wait <seconds>` changes it, and
`--no-tag-run-wait` skips the poll). It prints `tag-run: <status> <conclusion>` and the run URL
when a run appears. It exits 1 — and prints the recovery command — when `gh` answers and no run
appears in the window, or when the run finished with a conclusion other than `success`.

On a tag push the tag-run poll is authenticated by the workflow itself: the canonical job grants
its workflow token read-only `actions: read` (and restates `contents: read`, because job-level
permissions replace the workflow default), and the `Release check` step alone maps
`GH_TOKEN: ${{ github.token }}`. The tag-push CI therefore queries its own run, so the tag run
verifies itself: a missing run or a run that finished with any conclusion other than `success`
fails the `Release check` step instead of printing `tag-run: not queried`.

A `gh` that cannot answer at all is not evidence of a missing run, and the two no-`gh` cases print
different lines. This is the fallback for local manual runs without `gh` auth: when the binary is
absent (a minimal image) the guard prints
`release-check: tag-run: skipped (gh is not available)` together with the dispatch command; when
`gh` is present but unauthenticated (a local run with no `GH_TOKEN` and no `gh auth login`) the
poll prints `tag-run: not queried` plus its notice. In both cases it keeps the state-check verdict
and exits with it. To get the authenticated verdict locally, sign in to `gh` (or export
`GH_TOKEN`) before running the command above. A tag run can be missing
because the workflow was never dispatched for the tag; dispatch it and re-run the check:

```bash
gh workflow run test.yml --ref "v2.1.0-beta.1"
```

Record the run URL next to the release — in the release's evidence block in
[`tests/README.md`](../../tests/README.md#release-evidence) — so "released" names a green run and
not only a tag. The tag push in CI runs the same guard, so a red run is also visible there; this
step is what records its URL.

## Performance gate and waivers (#348)

The separate `perf` CI job guards shared-runner performance with a **dual gate**, never with a
precise wall-clock SLO. It runs the tool-latency benchmark from #347 at the committed baseline's
configuration (`node scripts/bench-tools.mjs --reps 15 --warmup 2 --json <report>`) and then
`node scripts/perf-gate.mjs --report <report> --record-latest`. The job declares
`DSH_PERF_RUNNER_LABEL: ubuntu-latest`, and the harness combines that with the GitHub-hosted image,
OS/architecture and Node major so the report names
`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`; the gate only compares it with the
baseline capture of that exact runner class. A report from any other class is an explicit
cross-class error, never a silent foreign-host comparison. The gate resolves its two thresholds
from the `perf` config section defaults (`resolveTowerConfig({})`, see
[config.md](../reference/config.md#performance-thresholds-perf-348)):

- **coarse absolute ceiling** `perf.ciCoarseCeilingMs` (default 30000 ms): a measured p99 above it
  fails as `[absolute-ceiling]`, naming tool/view/fixture/variant, measured p99, ceiling and
  baseline p99. The committed primary capture is the complete 84 real `tower_script` rows from
  clean `7e321da` measured on the GitHub-hosted `ubuntu-latest` CI runner (image `ubuntu-26.04`
  version `20261214.36.1`, linux/x64, Node v24.9.0) with harness defaults `--reps 15 --warmup 2`;
  its worst row is `many-worktree` cleanup at p99 276 ms, and 30,000 ms is about 108× that worst
  row. The ceiling is never scaled by runner load. (The previous mixed-host 84-row Windows
  `15a23d2` baseline with separately recaptured Linux cleanup rows, the M323 78-row `c3ef7d5`
  baseline worst p99 389 ms, and the #349-era 90-row `dad096a` baseline on removed direct tools,
  worst p99 252 ms, are history only.) It is a coarse catastrophic bound, not the 300 ms hot-tool
  goal;
- **baseline regression** `perf.baselineRegressionTolerancePct` (default 200%): for a positive
  tolerance a row fails as `[baseline-regression]` only on a **sustained** slowdown — measured p99
  **and** measured median p50 must each exceed `allowed = baseline + max(baseline × tolerancePct /
  100, 50 ms)`, computed from the matching baseline statistic of the same runner-class capture, so
  the fixed **50 ms absolute noise floor** still guards sub-noise baselines. Thus 4 ms → 18 ms
  passes at the default, the exact floor boundary 4 ms → 54 ms passes and 4 ms → 55 ms breaches on
  both statistics; a genuine jump beyond the floor still breaches and a large baseline (400 ms →
  1200 ms allowed) keeps its relative allowance. The median bound exists because a five-sample p99
  is the row maximum: a lone shared runner hiccup (`[5, 5, 362, 5, 5]` measured in CI against a
  28 ms baseline) passes and is reported as an ignored `[tail-spike]` note, while a slowdown that
  also moves the median fails. Every measured row carries an in-job timer reference sample
  (`referenceMs`); when it is at least 1.25× the same-class baseline reference, the gate explicitly
  scales the baseline p99/p50 by that ratio (capped at 8×) and reports `[runner-load]`/
  `loadAdjustments` and the factor in any breach text — never silently. A code regression does not
  slow that reference workload. Tolerance `0` stays strict (any p99 increase fails, no floor, no
  median bound, no load scaling) and a zero baseline with any positive measurement is an unbounded
  regression. The failure names measured and baseline p99, tolerance, computed regression, noise
  floor, allowed p99 and the same p50 fields, plus load reference/factor when scaled.
- **determinism mode** `node scripts/perf-gate.mjs --reports <run1>,<run2>,...` (R467): evaluates two or more
  independently measured real report files through the same production gate and matched baseline,
  publishes `stable-pass`, `stable-fail` or `flipped` with per-run verdicts/errors/breaches, and
  exits nonzero on a stable failure or a verdict flip. It does not run the benchmark or add a
  repeated-run CI step; see [testing.md](../reference/testing.md#dual-performance-gate-348).

The target SLOs (`perf.syncP99TargetMs`, default 1000 ms, and the async acceptance
`perf.asyncAcceptanceP99TargetMs`, default 200 ms, reported as not applicable because the
sync-only #347 harness measures no async tool) are advisory
and are **not** asserted by this shared-runner job; the gate does not enforce the 300 ms #349 goal
either. Async admission stays ADR 0013's separate gate.
The canonical `npm run check` and `npm test` chains do not run the benchmark or the gate.

The committed baseline is [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json), in the
#417 baseline v2 format (`dsh-tower.bench-tools.baseline` v2); the #347 harness is the measurement
oracle. Each capture records one coherent measurement environment in `provenance.runner` (provider,
runner label, normalised image family/version, OS/architecture, Node major, CPU/load context when
recorded) and tags every row with that `runnerClass`; `parseBaseline` refuses missing provenance
and any mixed-host row. The primary capture is the complete coherent Linux CI measurement above
(84 rows, clean `7e321da`); a separate complete local Windows capture
(`local:local:windows-10:windows-x64:node24`, own clean source commit, CPU/load context, its own
complete measured `measurement` block including measured `reference` and per-row `referenceMs`,
worst clean row the Windows `many-worktree` cleanup) is kept explicitly in `additionalCaptures`,
never spliced into or compared with the Linux capture; report parameters are validated against the
matched capture's measurement. Refresh a capture only
from a clean measured report on that runner class with the same bounded configuration and runner
label/image, then commit the whole file with the measurement host, class and commit; never copy
individual rows from another host and never hand-edit p99 numbers, schema or measurement blocks.
The gate refuses a report whose runner class has no matching capture, missing or mixed-host
provenance, a schema/version mismatch, a row set or measurement parameters (`repetitions`, `warmup`,
`slowDiskDelayMs`, fixtures) differing from the baseline, and missing or malformed reports,
baselines or waiver files.

A breach fails the run unless the invocation **explicitly references** a waiver by id. Waiver
records live in [`scripts/perf-waivers.json`](../../scripts/perf-waivers.json) (currently empty,
schema `dsh-tower.perf-waivers` v1) or in a file named with `--waivers <path>`; CI can only pass
ids from the `PERF_WAIVER_IDS` repository variable. A record must name a literal `id`, `owner`,
grant `date`, inclusive `expires` date, non-empty `reason` and exact `scope`
(`tool`, `view` or `null`, `fixture`, `variant`, and `breach`: `absolute-ceiling` or
`baseline-regression`). It suppresses only that exact row and class: the other class on the same
row and every other row still fail, and both classes need separate waivers. Wildcards, empty or
blanket scopes, incomplete or malformed records, expired records and unreferenced records never
suppress anything; referencing an unknown, malformed or expired id is itself an error. There is no
auto-waive, no "ignore all" option and no blanket waiver. Keep a waiver short-lived and tied to a
tracked issue, and remove it once the regression is fixed. The full record schema, example, CLI and
gate rules are in [testing.md](../reference/testing.md#dual-performance-gate-348).

The doctor `perf-latency` row is advisory only: it reads the latest report recorded at
`<git-common-dir>/dsh-tower/perf-latest.json` (`--record-latest` copies a report once its schema and
version parse — breaching or malformed rows and unusable provenance are copied too, for diagnosis)
and reports pass or warn with the recorded tip/time, worst offenders and report path. A missing,
malformed or provenance-less record (no usable full source commit or ISO-8601 `generatedAt`) is an
honest warn, never a fabricated pass, and never changes the doctor's `ok`.
See [doctor.md](../reference/doctor.md#doctor).

## Cumulative Release notes / 累积发布说明

A GitHub Release is cumulative: it aggregates every CHANGELOG section **after the previous
Release**, up to and including the version being released.

- The **previous Release** is the latest published GitHub Release by version. Pre-releases created
  with `--prerelease` count as Releases, so a `2.1.0-beta.1` Release is a boundary too.
- **Historical tag-only versions have no Release.** A version that was tagged or published to npm
  without creating a GitHub Release — 2.1.1 and 2.1.2 were tag-only, and 2.2.0 too — would
  otherwise lose its notes; its CHANGELOG section rolls into the next Release. This is history
  only: since ADR 0024 (2026-12-20), an issue-bearing version is never tag-only and every stable
  or pre-release carries an npm dist-tag and a GitHub Release.
- Example: once 2.1.0 is the previous Release, the 2.3.0 Release includes 2.1.1, 2.1.2, 2.2.0 and
  2.3.0:

  ```bash
  node scripts/release-notes.mjs --version 2.3.0 --since 2.1.0 --output notes.md
  ```

  The window is `(2.1.0, 2.3.0]`; `2.1.0-beta.1` sorts before 2.1.0 and therefore stays out.
- `npm run release:notes` (`scripts/release-notes.mjs`) is the authoritative generator: it reads
  `CHANGELOG.md`, filters the window, orders sections by SemVer (pre-release identifiers included),
  and emits the `# dsh-tower <v>` title, a provenance quote naming the previous Release and the
  included versions, then the sections separated by `---`.
- `--check <file>` re-verifies an existing notes file byte-for-byte (exit 1 on a mismatch), so the
  body of a published Release can be audited without editing it. Use `--root <dir>` to check
  another checkout.

Never hand-extract only the current version's section: that is what produced single-section
Releases whose tag-only predecessors were invisible.
