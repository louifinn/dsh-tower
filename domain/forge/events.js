// Explicit PR lifecycle automatic-event descriptors (#266, ADR 0020).
//
// Kept in their own module so domain/automatic-events.js stays the one finite
// catalog while each row's relationship, dedupe key and notice text live next
// to the forge vocabulary. Pure: no I/O, clocks or provider calls.
// @ts-check

/** Automatic source row for the forge lifecycle events. */
export const PR_FORGE_EVENT_SOURCE = Object.freeze([
  'tower.mission.pr-opened',
  'tower.mission.pr-merged',
  'tower.mission.pr-stale',
  'tower.mission.pr-closed',
])

/** Catalog rows; every PR event is addressed to the tower by relationship. */
export const PR_FORGE_EVENT_CATALOG = Object.freeze({
  'tower.mission.pr-opened': Object.freeze({ source: 'forge', relationship: 'tower (state.towerAgentId)', sender: 'tower-events' }),
  'tower.mission.pr-merged': Object.freeze({ source: 'forge', relationship: 'tower (state.towerAgentId)', sender: 'tower-events' }),
  'tower.mission.pr-stale': Object.freeze({ source: 'forge', relationship: 'tower (state.towerAgentId)', sender: 'tower-events' }),
  'tower.mission.pr-closed': Object.freeze({ source: 'forge', relationship: 'tower (state.towerAgentId)', sender: 'tower-events' }),
})

/** Optional bounded factual fields admitted on PR event rows. */
export const PR_FORGE_EVENT_OPTIONAL_FIELDS = Object.freeze([
  'provider', 'repo', 'prNumber', 'url', 'headSha', 'baseRef', 'acceptedSha', 'landedSha',
  'landingOrigin', 'mergeMethod', 'mergedCommit',
])

/** @param {unknown} value @param {number} [max] */
function bound(value, max = 300) {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return raw.length <= max ? raw : `${raw.slice(0, max - 1)}…`
}

/** @param {any} state */
function towerRoute(state) {
  const id = state?.towerAgentId
  if (typeof id !== 'string' || id.trim().length === 0) return null
  return { recipient: 'tower', agentId: id }
}

/** @param {any} state @param {any} pr @param {Record<string, any>} extra */
function routedDraft(state, pr, extra) {
  const route = towerRoute(state)
  if (!route || !pr) return null
  return {
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    missionId: extra.missionId,
    provider: pr.provider,
    repo: pr.repo,
    prNumber: pr.number,
    url: pr.url,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    ...(extra.landingOrigin ? { landingOrigin: extra.landingOrigin } : {}),
    ...(extra.mergeMethod ? { mergeMethod: extra.mergeMethod } : {}),
    ...(extra.mergedCommit ? { mergedCommit: extra.mergedCommit } : {}),
  }
}

/** @param {any} state @param {any} pr @param {{ missionId: string }} input */
export function prOpenedEvent(state, pr, input) {
  const base = routedDraft(state, pr, input)
  if (!base) return null
  return {
    ...base,
    type: 'tower.mission.pr-opened',
    key: `pr:${input.missionId}:${pr.provider}:${pr.repo}:${pr.number}:opened`,
    summary: bound(`PR #${pr.number} opened for ${input.missionId} at ${String(pr.headSha).slice(0, 12)} on ${pr.baseRef} (${pr.url})`),
  }
}

/** @param {any} state @param {any} pr @param {{ missionId: string, landingOrigin: string, mergeMethod?: string | null, mergedCommit?: string | null }} input */
export function prMergedEvent(state, pr, input) {
  const base = routedDraft(state, pr, input)
  if (!base) return null
  const commit = input.mergedCommit ?? pr.mergedCommit ?? pr.headSha
  return {
    ...base,
    type: 'tower.mission.pr-merged',
    key: `pr:${input.missionId}:${pr.provider}:${pr.repo}:${pr.number}:merged`,
    mergedCommit: commit,
    summary: bound(`PR #${pr.number} for ${input.missionId} merged at ${String(commit).slice(0, 12)} (origin ${input.landingOrigin})`),
  }
}

/** @param {any} state @param {any} pr @param {{ missionId: string, acceptedSha: string, landedSha: string }} input */
export function prStaleEvent(state, pr, input) {
  const base = routedDraft(state, pr, { missionId: input.missionId })
  if (!base) return null
  return {
    ...base,
    type: 'tower.mission.pr-stale',
    key: `pr:${input.missionId}:${pr.provider}:${pr.number}:stale:${input.acceptedSha}:${input.landedSha}`,
    headSha: input.landedSha,
    acceptedSha: input.acceptedSha,
    landedSha: input.landedSha,
    summary: bound(`PR #${pr.number} for ${input.missionId} head moved: accepted ${input.acceptedSha.slice(0, 12)} but provider head is ${input.landedSha.slice(0, 12)}`),
  }
}

/** @param {any} state @param {any} pr @param {{ missionId: string }} input */
export function prClosedEvent(state, pr, input) {
  const base = routedDraft(state, pr, { missionId: input.missionId })
  if (!base) return null
  return {
    ...base,
    type: 'tower.mission.pr-closed',
    key: `pr:${input.missionId}:${pr.provider}:${pr.number}:closed`,
    summary: bound(`PR #${pr.number} for ${input.missionId} was closed without merging at ${String(pr.headSha).slice(0, 12)}`),
  }
}

/**
 * Notice template for the four PR event types. Factual only.
 * @param {Record<string, any>} draft
 * @param {string} type
 * @param {Record<string, any>} entry catalog row (sender)
 * @param {(body: string) => string} boundBody
 */
export function prAutomaticNotice(draft, type, entry, boundBody) {
  const label = `PR #${draft.prNumber ?? '?'} ${draft.repo ?? ''}`.trim()
  const missionId = draft.missionId ?? '?'
  if (type === 'tower.mission.pr-opened') {
    return {
      from: entry.sender,
      to: draft.recipient,
      subject: `PR opened: ${label} for ${missionId}`,
      body: boundBody(`PR ${draft.url ?? label} opened for mission ${missionId}: head ${String(draft.headSha ?? '').slice(0, 12)} -> base ${draft.baseRef ?? '?'}. Read it with tower.landing.status inside tower_script.`),
    }
  }
  if (type === 'tower.mission.pr-merged') {
    return {
      from: entry.sender,
      to: draft.recipient,
      subject: `PR merged: ${label} for ${missionId} (${draft.landingOrigin ?? 'external'})`,
      body: boundBody(`PR ${draft.url ?? label} for mission ${missionId} merged at ${String(draft.mergedCommit ?? draft.headSha ?? '').slice(0, 12)}; landing origin ${draft.landingOrigin ?? 'unknown'}${draft.mergeMethod ? ` via ${draft.mergeMethod}` : ''}.`),
    }
  }
  if (type === 'tower.mission.pr-stale') {
    return {
      from: entry.sender,
      to: draft.recipient,
      subject: `PR head moved: ${label} for ${missionId}`,
      body: boundBody(`PR ${draft.url ?? label} for mission ${missionId} head moved: accepted ${String(draft.acceptedSha ?? '').slice(0, 12)} (${draft.acceptedSha ?? '?'}) but provider head is ${String(draft.landedSha ?? '').slice(0, 12)} (${draft.landedSha ?? '?'}). The merge gate blocks until a fresh review binds the new head.`),
    }
  }
  return {
    from: entry.sender,
    to: draft.recipient,
    subject: `PR closed without merge: ${label} for ${missionId}`,
    body: boundBody(`PR ${draft.url ?? label} for mission ${missionId} was closed without merging at ${String(draft.headSha ?? '').slice(0, 12)}; the mission is not marked merged and no branch fallback happened.`),
  }
}
