// Read-only forge/PR doctor projection (#266, ADR 0020).
//
// Pure state math: no provider call, no credential read, no write. Doctor
// reports unbound PR-mode missions, externally merged PRs (reconciled with
// pr-external origin) and missions whose PR head moved (persisted stale record
// or a clean/accepted commit that no longer equals the recorded head).
// @ts-check
import { forgeConfigOf, missionLandingMode } from './model.js'
import { acceptedHeadOf } from './state.js'

/**
 * @param {any} state persisted Tower state
 * @param {any} config effective config
 */
export function forgeDoctorFacts(state, config) {
  let cfg
  try {
    cfg = forgeConfigOf(config)
  } catch {
    cfg = { provider: 'none', remote: 'origin', defaultLanding: 'branch', mergeMethod: 'merge' }
  }
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const unbound = []
  const externallyMerged = []
  const movedHead = []
  let recordedPrs = 0
  let openPrs = 0
  for (const mission of missions) {
    if (!mission || typeof mission.id !== 'string') continue
    const prMode = missionLandingMode(mission) === 'pr'
    if (prMode && !mission.pr && mission.status !== 'merged' && mission.status !== 'abandoned' && mission.worktree?.branch) {
      unbound.push({ missionId: mission.id, status: mission.status, reason: state?.forgeIntent?.missionId === mission.id ? `forge intent ${state.forgeIntent.id} (${state.forgeIntent.op}) pending` : 'PR landing mode with no recorded PR identity yet' })
    }
    if (mission.pr) {
      recordedPrs += 1
      if (mission.pr.state === 'open') openPrs += 1
      if (mission.status === 'merged' && mission.landingOrigin === 'pr-external') {
        externallyMerged.push({ missionId: mission.id, prNumber: mission.pr.number, repo: mission.pr.repo, mergedCommit: mission.mergedCommit ?? mission.pr.mergedCommit ?? null })
      }
      const accepted = acceptedHeadOf(state, mission)
      const stale = mission.pr.stale ?? null
      if (stale && typeof stale === 'object') {
        movedHead.push({ missionId: mission.id, prNumber: mission.pr.number, acceptedSha: stale.acceptedSha, landedSha: stale.landedSha, recordedHeadSha: mission.pr.headSha })
      } else if (mission.pr.state === 'open' && typeof accepted === 'string' && accepted !== mission.pr.headSha) {
        movedHead.push({ missionId: mission.id, prNumber: mission.pr.number, acceptedSha: accepted, landedSha: mission.pr.headSha, recordedHeadSha: mission.pr.headSha })
      }
    }
  }
  const pendingIntent = state?.forgeIntent ? { id: state.forgeIntent.id, op: state.forgeIntent.op, missionId: state.forgeIntent.missionId, startedAt: state.forgeIntent.startedAt } : null
  const active = cfg.provider !== 'none' || cfg.defaultLanding !== 'branch' || recordedPrs > 0 || unbound.length > 0 || Boolean(pendingIntent)
  const report = {
    provider: cfg.provider,
    remote: cfg.remote,
    defaultLanding: cfg.defaultLanding,
    mergeMethod: cfg.mergeMethod,
    active,
    recordedPrs,
    openPrs,
    unbound,
    externallyMerged,
    movedHead,
    pendingIntent,
  }
  if (!active) return { check: null, report }
  const parts = []
  if (pendingIntent) parts.push(`pending forge intent ${pendingIntent.id} (${pendingIntent.op} for ${pendingIntent.missionId})`)
  if (unbound.length > 0) parts.push(`unbound PR-mode mission(s): ${unbound.map((entry) => entry.missionId).join(', ')}`)
  if (externallyMerged.length > 0) parts.push(`externally/human merged PR(s) reconciled with origin pr-external: ${externallyMerged.map((entry) => `${entry.missionId} (#${entry.prNumber} at ${String(entry.mergedCommit ?? '').slice(0, 12)})`).join(', ')}`)
  if (movedHead.length > 0) parts.push(`moved-head mission(s): ${movedHead.map((entry) => `${entry.missionId} (#${entry.prNumber} accepted ${String(entry.acceptedSha).slice(0, 12)} landed ${String(entry.landedSha).slice(0, 12)})`).join(', ')}`)
  if (parts.length === 0) {
    return {
      check: { id: 'forge', status: 'pass', detail: `PR landing: provider=${cfg.provider} remote=${cfg.remote} default=${cfg.defaultLanding} mergeMethod=${cfg.mergeMethod}; ${recordedPrs} recorded PR(s), ${openPrs} open; no unbound PRs, externally merged PRs or moved-head missions` },
      report,
    }
  }
  return {
    check: {
      id: 'forge',
      status: 'warn',
      detail: `PR landing (provider=${cfg.provider} remote=${cfg.remote}): ${parts.join('; ')}`,
      action: `inspect the PR state with tower.landing.status inside tower_script; run landing.open for unbound PR-mode missions, landing.sync to reconcile provider facts and moved heads, or landing.land only after the Tower gate and head-SHA guard pass`,
    },
    report,
  }
}
