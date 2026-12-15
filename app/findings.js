// Findings use cases.
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import {
  normalizeFindingInput,
  newFinding,
  normalizeFindingActor,
  wantsFindingUpdate,
  readFindingsView,
  applyFindingUpdate,
  findingUpdateView,
} from '../domain/missions/findings.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

export async function addFinding(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!Array.isArray(state.findings)) state.findings = []
    const fields = normalizeFindingInput(input, state.missions)
    const now = Date.now()
    const seq = (state.findingSeq ?? 0) + 1
    state.findingSeq = seq
    // #343: provenance is the reporting actor (by + role) and, when the caller
    // belongs to a mission, that missionId. reportedBy stays for older readers.
    const finding = newFinding(fields, {
      seq,
      now,
      reportedBy: input.reportedBy,
      by: input.by,
      reportedByRole: input.reportedByRole,
    })
    state.findings.push(finding)
    state.revision += 1
    state.updatedAt = now

    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'finding',
      missionId: finding.missionId,
      text: `${finding.id} ${finding.type}: ${finding.title}`,
    })
    return finding
  })
}

/** List or read findings. Read-only paths never take the writer lock. */
export async function readFindings(tower, input = {}) {
  const state = await tower.load()
  return readFindingsView(state.findings ?? [], input)
}

/**
 * List, read, or transition findings. Listing and reading are lock-free;
 * only a transition takes the writer lock. Reviewers may only read.
 */
export async function findings(tower, input = {}) {
  const actor = normalizeFindingActor(input.actor)
  if (!wantsFindingUpdate(input)) return tower.readFindings(input)

  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const all = state.findings ?? []
    const finding = all.find((entry) => entry.id === input.id)
    if (!finding) fail(`unknown finding "${input.id}"`, 'finding-not-found')
    const now = Date.now()
    // #343: resolvedBy must name a mission of this repository. A merged mission
    // may already have been archived out of state.missions (the F188/M252
    // backfill shape), so the archive index counts as known too.
    let knownMissions = state.missions ?? []
    const requestedResolver = typeof input.resolvedBy === 'string' ? input.resolvedBy.trim() : ''
    if (requestedResolver.length > 0 && !knownMissions.some((mission) => mission.id === requestedResolver)) {
      let archived = null
      try {
        archived = await tower.archivedMission(requestedResolver)
      } catch {
        archived = null
      }
      if (archived?.ok) knownMissions = [...knownMissions, { id: requestedResolver }]
    }
    const { noteAdded, linkAdded } = applyFindingUpdate({ finding, input, actor, now, missions: knownMissions })
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'finding',
      missionId: finding.missionId,
      text: `${finding.id} ${finding.status}${linkAdded ? ' +link' : ''}${noteAdded ? ' +note' : ''} (${actor.name})`,
    })
    // Counts must reflect the transition just recorded.
    return findingUpdateView(finding, all)
  })
}
