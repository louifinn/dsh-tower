# Batches, leases and legacy import

## Evidence batches

The `tower.batch.*` facade methods (inside `tower_script`) group finite mission completion evidence.

- `tower.batch.create({ missionIds, exclusions, requiredChecks, receiptPaths })` freezes `missionIds`, `exclusions`, `requiredChecks` (default `["check"]`) and exact
  relative `receiptPaths`. Members must be known missions and only paused legacy missions may be
  excluded; membership is immutable after create.
- `tower.batch.status({ batchId })` summarizes members and pending/failed checks.
- `tower.batch.close({ batchId, checks, treeTip, receiptHashes, receipts })` verifies every required check for completed, **merged**, or abandoned members (from
  `completionReport.checks`, `testRuns`, or close-time `checks`), checks `treeTip` when provided, and
  requires every frozen receipt path to be supplied in `receiptHashes`/`receipts` (or bound to a
  passing check with `receiptHash`). Missing evidence returns `{ok:false, blockers}`; nothing is
  deleted.
- `tower.batch.abandon({ batchId, reason })` retires a stale open batch (`batchId`, optional `reason`) without touching mission state;
  it is the escape hatch when the evidence window has passed (for example after merging before close).

A failed close is not a partial close: the batch stays `open` and can be retried after evidence is
fixed.

## Advisory leases

The `tower.lease.*` facade methods manage per-repository leases in `<git-common-dir>/dsh-tower/leases.json`:

```js
// inside tower_script
await tower.lease.acquire({ name: "heavy-ci", ttlMs: 900000 })
await tower.lease.status({})
await tower.lease.release({ name: "heavy-ci", token: "<token from acquire>" })
```

- acquire is tower-only; the caller gets a token, pid, holder, created/expiry timestamps;
- the same token renews; another holder gets `[tower:lease-busy]`;
- release requires the holder token; an **expired** lease is recovered by an explicit `force:true` release (a live lease still refuses a foreign token)
  (no silent takeover);
- `spawn.requireLease` makes a worker spawn fail unless that lease is held.

Leases coordinate local jobs and CI windows. They are **not** an OS CPU/memory hard cap: DSH has no
public Job Object quota API, so Tower cannot enforce per-process resource limits; use the live-worker
cap and your OS/CI scheduler for those.

## Legacy import and mapping

`tower.import.snapshot({ sourcePath })` (inside `tower_script`) accepts a legacy DSH `state.json`. It:

- requires an absolute source path outside `<git-common-dir>/dsh-tower`;
- validates the schema (16 MiB cap), stores the raw payload byte-for-byte under
  `<git-common-dir>/dsh-tower/legacy/<sha256>.json`, and records only a summary in
  `state.legacySnapshots`;
- never activates, adopts, or resumes paused missions.

`tower.import.map({ sourceHash, oldId, newMissionId? })` records an audit-only `sourceHash + oldId → newMissionId?` mapping. Mappings are
append-only; rewriting an existing mapping to another mission is rejected. Mapping does not change
mission state.
