// ADR 0023 / #360: pure, Host-safe DSH Go native tool-card builders.
//
// Every builder here is a deterministic projection of one already-returned
// Tower tool result: no I/O, no clock, no environment, no Tower state and no
// module state. Inputs are treated as untrusted data (throwing getters, Proxy,
// cycles, BigInt, non-finite numbers and huge strings are contained), only
// explicit documented result fields are read, and every emitted view is a
// fresh plain JSON object. The shared validator in `domain/dsh-go-card-view.js`
// enforces the published v1 tool-card protocol: root stack, read-only v1 nodes
// only, no bindings or actions, <= 40 typed nodes, <= 6 component levels and
// <= 8192 UTF-8 bytes.
//
// Tool cards have no locale parameter: titles and metric labels use stable
// technical tokens and field keys. Prose localization stays in the manifest,
// strip and overview panel (`domain/dsh-go-native.js`).
// @ts-check

import {
  DSH_GO_TOOL_CARD_MAX_ITEMS,
  DSH_GO_TOOL_CARD_META_KEY,
  INSPECT_VIEWS,
  JOB_STATUSES,
  MODE_ACTIONS,
  MODE_VALUES,
  WAIT_CONDITIONS,
  WAIT_STATUSES,
  addKeyValue,
  addMetric,
  arg,
  arrayCount,
  boolOf,
  card,
  clip,
  countAt,
  displayText,
  hexPrefix,
  intOf,
  isDshGoToolCardTool,
  isRecord,
  isValidDshGoToolView,
  keyValueNode,
  listNode,
  makeTitle,
  missionArg,
  own,
  ownershipToken,
  token,
  workspaceToken,
} from './dsh-go-card-view.js'

export {
  DSH_GO_TOOL_CARD_MAX_BYTES,
  DSH_GO_TOOL_CARD_MAX_CHILDREN,
  DSH_GO_TOOL_CARD_MAX_DEPTH,
  DSH_GO_TOOL_CARD_MAX_ITEMS,
  DSH_GO_TOOL_CARD_MAX_NODES,
  DSH_GO_TOOL_CARD_MAX_TEXT,
  DSH_GO_TOOL_CARD_MAX_TITLE,
  DSH_GO_TOOL_CARD_META_KEY,
  DSH_GO_TOOL_CARD_TOOLS,
  isDshGoToolCardTool,
  isValidDshGoToolView,
  validateDshGoToolView,
} from './dsh-go-card-view.js'

function modeCard(_args, value) {
  if (!isRecord(value)) return null
  const mode = token(own(value, 'mode'), 16)
  if (mode === undefined || !MODE_VALUES.has(mode)) return null
  const metrics = []
  addMetric(metrics, 'mode', mode)
  addMetric(metrics, 'pluginVersion', token(own(value, 'pluginVersion'), 24))
  const action = token(own(value, 'action'), 16)
  if (action !== undefined && MODE_ACTIONS.has(action)) addMetric(metrics, 'action', action)
  addMetric(metrics, 'ownership', ownershipToken(value))
  addMetric(metrics, 'changed', boolOf(own(value, 'changed')))
  addMetric(metrics, 'ok', boolOf(own(value, 'ok')))
  addMetric(metrics, 'allowAgentControl', boolOf(own(value, 'allowAgentControl')))
  addMetric(metrics, 'denied', countAt(value, 'deniedWhileActive'))
  const items = []
  addKeyValue(items, 'workspace', workspaceToken(own(value, 'workspaceLock')))
  addKeyValue(items, 'unread', intOf(own(value, 'unreadMessages')))
  return card(makeTitle('tower_mode', [mode]), metrics, keyValueNode(metrics, items))
}

/** tower_init op adopt is a different result shape; summarize its counts only. */
function initAdoptCard(value) {
  const metrics = []
  for (const key of ['retired', 'missing', 'reaped', 'unreaped']) {
    addMetric(metrics, key, countAt(value, key))
  }
  addMetric(metrics, 'skipped', countAt(value, 'skippedUnknownParents'))
  return card(makeTitle('tower_init', ['adopt']), metrics)
}

/** 2. tower_init: created/reanchored, base branch, revision, mission count. */
function initCard(_args, value) {
  if (!isRecord(value)) return null
  const created = boolOf(own(value, 'created'))
  const reanchored = boolOf(own(value, 'reanchored'))
  if (created === undefined && reanchored === undefined) return initAdoptCard(value)
  const createdState = created === true
  const reanchoredState = reanchored === true
  const status = createdState ? 'created' : reanchoredState ? 'reanchored' : 'existing'
  const metrics = []
  addMetric(metrics, 'created', created)
  addMetric(metrics, 'reanchored', reanchored)
  addMetric(metrics, 'base', token(own(value, 'base'), 32))
  addMetric(metrics, 'revision', intOf(own(value, 'revision')))
  const items = []
  addKeyValue(items, 'missions', intOf(own(value, 'missions')))
  addKeyValue(items, 'dirty', boolOf(own(value, 'dirty')))
  return card(makeTitle('tower_init', [status]), metrics, keyValueNode(metrics, items))
}

/** 3a. tower_inspect status: dashboard, mission detail or one-agent status. */
function inspectStatusCard(args, value) {
  const metrics = []
  const detailItems = []
  const ok = boolOf(own(value, 'ok'))
  addMetric(metrics, 'ok', ok)
  const agent = own(value, 'agent')
  const mission = own(value, 'mission')
  const missionId =
    token(own(value, 'missionId'), 32) ??
    (isRecord(agent) ? token(own(agent, 'missionId'), 32) : undefined) ??
    (isRecord(mission) ? token(own(mission, 'id'), 32) : undefined) ??
    missionArg(args)
  const detail = own(value, 'detail')
  const detailMission = isRecord(detail) ? own(detail, 'mission') : undefined
  const missionStatus = token(
    isRecord(detailMission) ? own(detailMission, 'status') : isRecord(mission) ? own(mission, 'status') : undefined,
    24,
  )
  if (isRecord(agent)) {
    addMetric(metrics, 'agent', token(own(agent, 'name'), 32))
    addMetric(metrics, 'role', token(own(agent, 'role'), 24))
    addMetric(metrics, 'state', token(own(agent, 'state'), 24))
    addMetric(metrics, 'status', missionStatus)
    addMetric(metrics, 'revision', intOf(own(value, 'revision')))
  } else if (missionId !== undefined && isRecord(detail)) {
    addMetric(metrics, 'status', missionStatus)
    addMetric(metrics, 'revision', intOf(own(value, 'revision')))
    addMetric(metrics, 'reviews', intOf(own(detail, 'reviewCount')))
  } else {
    addMetric(metrics, 'status', missionStatus)
    addMetric(metrics, 'revision', intOf(own(value, 'revision')))
    const total = intOf(own(value, 'total'))
    addMetric(metrics, 'missions', total ?? countAt(value, 'missions'))
    const roster = own(value, 'roster')
    addMetric(metrics, 'roster', intOf(roster) ?? arrayCount(roster))
    addMetric(metrics, 'findings', intOf(own(value, 'findings')))
    addMetric(metrics, 'reviews', intOf(own(value, 'reviews')))
    for (const key of ['offset', 'limit', 'nextOffset']) {
      addKeyValue(detailItems, key, intOf(own(value, key)))
    }
  }
  return card(makeTitle('tower_inspect', ['status', missionId]), metrics, keyValueNode(metrics, detailItems))
}

/** 3b. tower_inspect roster: roster page or one-agent roster read. */
function inspectRosterCard(args, value) {
  const metrics = []
  const agent = own(value, 'agent')
  let missionId
  if (isRecord(agent)) {
    missionId = token(own(agent, 'missionId'), 32) ?? missionArg(args)
    addMetric(metrics, 'agent', token(own(agent, 'name'), 32))
    addMetric(metrics, 'role', token(own(agent, 'role'), 24))
    addMetric(metrics, 'state', token(own(agent, 'state'), 24))
    addMetric(metrics, 'activity', token(own(agent, 'activity'), 24))
    addMetric(metrics, 'revision', intOf(own(value, 'revision')))
  } else {
    missionId = missionArg(args)
    addMetric(metrics, 'revision', intOf(own(value, 'revision')))
    addMetric(metrics, 'roster', countAt(value, 'roster'))
    addMetric(metrics, 'missions', countAt(value, 'missions'))
  }
  return card(makeTitle('tower_inspect', ['roster', missionId]), metrics)
}

/** 3c. tower_inspect diff: bounded counts and flags, never patch/commit prose. */
function inspectDiffCard(args, value) {
  const missionId = token(own(value, 'missionId'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'files', countAt(value, 'files'))
  addMetric(metrics, 'commits', countAt(value, 'commits'))
  addMetric(metrics, 'truncated', boolOf(own(value, 'truncated')))
  addMetric(metrics, 'degraded', boolOf(own(value, 'degraded')))
  addMetric(metrics, 'budgetExceeded', boolOf(own(value, 'budgetExceeded')))
  return card(makeTitle('tower_inspect', ['diff', missionId]), metrics)
}

/** 3d. tower_inspect preflight: verdict/status and bounded counts only. */
function inspectPreflightCard(args, value) {
  const missionId = token(own(value, 'missionId'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'ok', boolOf(own(value, 'ok')))
  addMetric(metrics, 'status', token(own(value, 'status'), 24))
  addMetric(metrics, 'blockers', countAt(value, 'blockers'))
  addMetric(metrics, 'checks', countAt(value, 'checks'))
  addMetric(metrics, 'warnings', countAt(value, 'warnings'))
  return card(makeTitle('tower_inspect', ['preflight', missionId]), metrics)
}

/** 3e. tower_inspect findings: mission findings and open-severity counts. */
function inspectFindingsCard(args, value) {
  const missionId = token(own(value, 'missionId'), 32) ?? missionArg(args)
  const metrics = []
  const total = intOf(own(value, 'total'))
  addMetric(metrics, 'findings', total ?? countAt(value, 'findings'))
  const open = own(value, 'open')
  if (isRecord(open)) {
    addMetric(metrics, 'p1', countAt(open, 'p1'))
    addMetric(metrics, 'p2', countAt(open, 'p2'))
    addMetric(metrics, 'p3', countAt(open, 'p3'))
  }
  addMetric(metrics, 'legacy', intOf(own(value, 'legacyRounds')))
  return card(makeTitle('tower_inspect', ['findings', missionId]), metrics)
}

/** 3f. tower_inspect doctor: ok, total checks and fail/warn counts only. */
function inspectDoctorCard(args, value) {
  const metrics = []
  const ok = boolOf(own(value, 'ok'))
  addMetric(metrics, 'ok', ok)
  const checks = own(value, 'checks')
  if (Array.isArray(checks)) {
    addMetric(metrics, 'checks', checks.length)
    if (checks.length <= 200) {
      let fail = 0
      let warn = 0
      for (const entry of checks) {
        if (!isRecord(entry)) continue
        const status = own(entry, 'status')
        if (status === 'fail') fail += 1
        else if (status === 'warn') warn += 1
      }
      addMetric(metrics, 'fail', fail)
      addMetric(metrics, 'warn', warn)
    }
  }
  return card(makeTitle('tower_inspect', ['doctor', missionArg(args)]), metrics)
}

/** 3. tower_inspect: view-specific bounded summary; never the payload. */
function inspectCard(args, value) {
  if (!isRecord(value)) return null
  const view = token(own(value, 'view'), 16)
  if (view === undefined || !INSPECT_VIEWS.has(view)) return null
  if (view === 'status') return inspectStatusCard(args, value)
  if (view === 'roster') return inspectRosterCard(args, value)
  if (view === 'diff') return inspectDiffCard(args, value)
  if (view === 'preflight') return inspectPreflightCard(args, value)
  if (view === 'findings') return inspectFindingsCard(args, value)
  return inspectDoctorCard(args, value)
}

/** 4. tower_plan: created/dry-run missions, revisions and per-mission counts. */
function planCard(_args, value) {
  if (!isRecord(value)) return null
  const missions = own(value, 'missions')
  const list = Array.isArray(missions) ? missions : null
  const revision = intOf(own(value, 'revision'))
  if (revision === undefined && list === null) return null
  const ids = []
  if (list !== null) {
    for (let index = 0; index < Math.min(list.length, 3); index += 1) {
      const row = list[index]
      if (!isRecord(row)) continue
      const id = token(own(row, 'id'), 24) ?? token(own(row, 'wouldBeId'), 24)
      if (id !== undefined && !ids.includes(id)) ids.push(id)
    }
  }
  const dryRun = boolOf(own(value, 'dry_run'))
  const title = makeTitle('tower_plan', [ids.join(', ') || undefined, dryRun === true ? 'dry-run' : undefined])
  const metrics = []
  addMetric(metrics, 'revision', revision)
  addMetric(metrics, 'missions', list?.length)
  addMetric(metrics, 'ok', boolOf(own(value, 'ok')))
  addMetric(metrics, 'dry_run', dryRun)
  addMetric(metrics, 'warnings', countAt(value, 'warnings'))
  addMetric(metrics, 'problems', countAt(value, 'problems'))
  const items = []
  if (list !== null) {
    for (let index = 0; index < Math.min(list.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
      const row = list[index]
      if (!isRecord(row)) continue
      const id = token(own(row, 'id'), 24) ?? token(own(row, 'wouldBeId'), 24)
      if (id === undefined) continue
      const rawTitle = displayText(own(row, 'title'), 48)
      /** @type {Record<string, any>} */
      const item = { title: clip(`${id}${rawTitle ? ` \u00b7 ${rawTitle}` : ''}`, 72) }
      const status = token(own(row, 'status'), 20) ?? token(own(row, 'kind'), 20)
      if (status !== undefined) item.subtitle = status
      const deps = countAt(row, 'deps')
      const scope = arrayCount(own(row, 'scope'))
      const counters = []
      if (deps !== undefined) counters.push(`deps=${deps}`)
      if (scope !== undefined) counters.push(`scope=${scope}`)
      if (counters.length > 0) item.trailing = clip(counters.join(' '), 40)
      items.push(item)
    }
  }
  return card(title, metrics, listNode(items))
}

/** 5. tower_spawn: worker identity, route, branch and abbreviated agent id. */
function spawnCard(args, value) {
  if (!isRecord(value)) return null
  const name = token(own(value, 'name'), 40)
  const missionId = token(own(value, 'missionId'), 32) ?? missionArg(args)
  const worktree = own(value, 'worktree')
  const branch = isRecord(worktree) ? token(own(worktree, 'branch'), 40) : undefined
  const role = token(own(value, 'role'), 24)
  const provider = token(own(value, 'provider'), 24)
  const preset = token(own(value, 'preset'), 24)
  const metrics = []
  addMetric(metrics, 'role', role)
  addMetric(metrics, 'provider', provider)
  addMetric(metrics, 'preset', preset)
  addMetric(metrics, 'branch', branch)
  addMetric(metrics, 'created', boolOf(own(value, 'created')))
  addMetric(metrics, 'takeover', boolOf(own(value, 'takeover')))
  const items = []
  addKeyValue(items, 'name', name)
  addKeyValue(items, 'mission', missionId)
  const agentId = token(own(value, 'agentId'), 64)
  addKeyValue(items, 'agentId', agentId === undefined ? undefined : clip(agentId, 16))
  return card(makeTitle('tower_spawn', [missionId ?? name]), metrics, keyValueNode(metrics, items))
}

/** 6. tower_mission: single mission result (compact, full or record_check). */
function missionSingleCard(args, value, mission) {
  const missionId = token(own(mission, 'id'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'missionStatus', token(own(mission, 'status'), 24))
  const changedRaw = own(value, 'changed')
  if (Array.isArray(changedRaw)) {
    const tokens = []
    for (let index = 0; index < Math.min(changedRaw.length, 8); index += 1) {
      const entry = token(changedRaw[index], 24)
      if (entry !== undefined) tokens.push(entry)
    }
    if (tokens.length > 0) addMetric(metrics, 'changed', clip(tokens.join(','), 48))
  }
  addMetric(metrics, 'status', token(own(value, 'status'), 24))
  addMetric(metrics, 'ok', boolOf(own(value, 'ok')))
  addMetric(metrics, 'accepted', boolOf(own(value, 'accepted')))
  addMetric(metrics, 'cancelled', boolOf(own(value, 'cancelled')))
  addMetric(metrics, 'dryRun', boolOf(own(value, 'dryRun')))
  addMetric(metrics, 'alreadyResolved', boolOf(own(value, 'alreadyResolved')))
  addMetric(metrics, 'revision', intOf(own(value, 'revision')))
  const items = []
  const recordCheck = own(value, 'record_check')
  if (isRecord(recordCheck)) {
    addKeyValue(items, 'check', token(own(recordCheck, 'name'), 48))
    addKeyValue(items, 'ok', boolOf(own(recordCheck, 'ok')))
    addKeyValue(items, 'commit', hexPrefix(own(recordCheck, 'commit'), 12))
  }
  if (items.length === 0) addKeyValue(items, 'requestId', token(own(value, 'requestId'), 32))
  return card(makeTitle('tower_mission', [missionId]), metrics, keyValueNode(metrics, items))
}

/** 6. tower_mission: bulk (atomic or sequential) compact summary. */
function missionBulkCard(args, value, rawMissions, rawResults) {
  const missions = Array.isArray(rawMissions) ? rawMissions : null
  const results = Array.isArray(rawResults) ? rawResults : null
  const source = results ?? missions
  if (source === null) return null
  const ids = []
  for (let index = 0; index < Math.min(source.length, 3); index += 1) {
    const row = source[index]
    if (!isRecord(row)) continue
    const id = token(own(row, 'id'), 24)
    if (id !== undefined && !ids.includes(id)) ids.push(id)
  }
  const metrics = []
  addMetric(metrics, 'revision', intOf(own(value, 'revision')))
  if (missions !== null) addMetric(metrics, 'missions', missions.length)
  else if (results !== null) addMetric(metrics, 'results', results.length)
  addMetric(metrics, 'atomic', boolOf(own(value, 'atomic')))
  if (results !== null && results.length <= 200) {
    let failed = 0
    for (const row of results) {
      if (isRecord(row) && boolOf(own(row, 'ok')) === false) failed += 1
    }
    if (failed > 0) addMetric(metrics, 'failed', failed)
  }
  const items = []
  if (results !== null) {
    for (let index = 0; index < Math.min(results.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
      const row = results[index]
      if (!isRecord(row)) continue
      const id = token(own(row, 'id'), 24)
      if (id === undefined) continue
      /** @type {Record<string, any>} */
      const item = { title: id }
      const ok = boolOf(own(row, 'ok'))
      if (ok !== undefined) item.trailing = ok ? 'ok' : 'failed'
      const changed = own(row, 'changed') ?? own(row, 'changes')
      if (Array.isArray(changed)) {
        const tokens = []
        for (let at = 0; at < Math.min(changed.length, 6); at += 1) {
          const entry = token(changed[at], 20)
          if (entry !== undefined) tokens.push(entry)
        }
        if (tokens.length > 0) item.subtitle = clip(tokens.join(','), 40)
      }
      items.push(item)
    }
  } else if (missions !== null) {
    for (let index = 0; index < Math.min(missions.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
      const row = missions[index]
      if (!isRecord(row)) continue
      const id = token(own(row, 'id'), 24)
      if (id === undefined) continue
      /** @type {Record<string, any>} */
      const item = { title: id }
      const status = token(own(row, 'status'), 20)
      if (status !== undefined) item.subtitle = status
      items.push(item)
    }
  }
  return card(makeTitle('tower_mission', [ids.join(', ') || 'bulk']), metrics, listNode(items))
}

function missionCard(args, value) {
  if (!isRecord(value)) return null
  const mission = own(value, 'mission')
  const rawMissions = own(value, 'missions')
  const rawResults = own(value, 'results')
  if (isRecord(mission)) return missionSingleCard(args, value, mission)
  if (Array.isArray(rawMissions) || Array.isArray(rawResults)) {
    return missionBulkCard(args, value, rawMissions, rawResults)
  }
  return null
}

/** 7. tower_review: verdict, merge verdict, round, bounded finding ids. */
function reviewCard(args, value) {
  if (!isRecord(value)) return null
  const review = own(value, 'review')
  if (!isRecord(review)) return null
  const missionId = token(own(review, 'missionId'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'status', token(own(review, 'status'), 24))
  addMetric(metrics, 'mergeVerdict', token(own(review, 'mergeVerdict'), 24))
  addMetric(metrics, 'round', intOf(own(value, 'round')) ?? intOf(own(review, 'round')))
  const findings = own(review, 'findings')
  const list = Array.isArray(findings) ? findings : null
  if (list !== null) addMetric(metrics, 'findings', list.length)
  const items = []
  if (list !== null) {
    for (let index = 0; index < Math.min(list.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
      const finding = list[index]
      if (!isRecord(finding)) continue
      const id = token(own(finding, 'id'), 24)
      if (id === undefined) continue
      /** @type {Record<string, any>} */
      const item = { title: id }
      const severity = token(own(finding, 'severity'), 8)
      if (severity !== undefined) item.trailing = severity
      items.push(item)
    }
  }
  return card(makeTitle('tower_review', [missionId]), metrics, listNode(items))
}

/** Accepted async job handle shared by verify/test/complete/merge. */
function acceptedJobCard(toolName, args, value, expectedKind) {
  if (boolOf(own(value, 'accepted')) !== true) return null
  const job = own(value, 'job')
  if (!isRecord(job)) return null
  if (token(own(job, 'kind'), 16) !== expectedKind) return null
  const jobStatus = token(own(job, 'status'), 16)
  if (jobStatus === undefined || !JOB_STATUSES.has(jobStatus)) return null
  const missionId = token(own(job, 'missionId'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'accepted', true)
  addMetric(metrics, 'status', jobStatus)
  addMetric(metrics, 'job', token(own(job, 'id'), 40))
  addMetric(metrics, 'deduplicated', boolOf(own(value, 'deduplicated')))
  return card(makeTitle(toolName, [missionId]), metrics)
}

/** 8. tower_verify: sync receipts summary or async accepted job handle. */
function verifyCard(args, value) {
  if (!isRecord(value)) return null
  if (boolOf(own(value, 'accepted')) === true) {
    return acceptedJobCard('tower_verify', args, value, 'verify')
  }
  const ok = boolOf(own(value, 'ok'))
  if (ok === undefined) return null
  const missionId = token(own(value, 'missionId'), 32) ?? missionArg(args)
  const checks = own(value, 'checks')
  if (!Array.isArray(checks)) return null
  const metrics = []
  addMetric(metrics, 'ok', ok)
  addMetric(metrics, 'checks', checks.length)
  let runId
  let passed = 0
  let countPassed = checks.length <= 200
  const items = []
  for (let index = 0; index < Math.min(checks.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
    const check = checks[index]
    if (!isRecord(check)) continue
    if (runId === undefined) runId = token(own(check, 'runId'), 24)
    const name = token(own(check, 'check'), 40) ?? token(own(check, 'kind'), 16)
    const status = token(own(check, 'status'), 16)
    const id = token(own(check, 'runId'), 24)
    if (name !== undefined) {
      /** @type {Record<string, any>} */
      const item = { title: name }
      if (id !== undefined) item.subtitle = id
      if (status !== undefined) item.trailing = status
      items.push(item)
    }
  }
  if (countPassed) {
    for (const check of checks) {
      if (isRecord(check) && own(check, 'status') === 'passed') passed += 1
    }
  }
  addMetric(metrics, 'runId', runId)
  if (countPassed) addMetric(metrics, 'passed', passed)
  return card(makeTitle('tower_verify', [missionId]), metrics, listNode(items))
}

/** 9. tower_test: discovery receipt summary or async accepted job handle. */
function testCard(args, value) {
  if (!isRecord(value)) return null
  if (boolOf(own(value, 'accepted')) === true) {
    return acceptedJobCard('tower_test', args, value, 'test')
  }
  const ok = boolOf(own(value, 'ok'))
  if (ok === undefined) return null
  const configured = boolOf(own(value, 'configured'))
  const receipt = own(value, 'receipt')
  const receiptRecord = isRecord(receipt) ? receipt : null
  const runId = receiptRecord ? token(own(receiptRecord, 'id'), 32) : undefined
  const missionId =
    (receiptRecord ? token(own(receiptRecord, 'missionId'), 32) : undefined) ?? missionArg(args)
  const rawCommands = own(value, 'commands')
  const rawTests = own(value, 'tests')
  const commands = Array.isArray(rawCommands)
    ? rawCommands
    : receiptRecord && Array.isArray(own(receiptRecord, 'commands'))
      ? own(receiptRecord, 'commands')
      : null
  const tests = Array.isArray(rawTests)
    ? rawTests
    : receiptRecord && Array.isArray(own(receiptRecord, 'tests'))
      ? own(receiptRecord, 'tests')
      : null
  const metrics = []
  addMetric(metrics, 'ok', ok)
  if (configured === true) {
    addMetric(metrics, 'runId', runId)
    addMetric(metrics, 'commands', commands?.length)
    addMetric(metrics, 'tests', tests?.length)
  } else {
    addMetric(metrics, 'configured', configured)
    if (configured === undefined) {
      addMetric(metrics, 'runId', runId)
      addMetric(metrics, 'commands', commands?.length)
      addMetric(metrics, 'tests', tests?.length)
    }
  }
  const items = []
  if (commands !== null) {
    for (let index = 0; index < Math.min(commands.length, DSH_GO_TOOL_CARD_MAX_ITEMS); index += 1) {
      const command = commands[index]
      if (!isRecord(command)) continue
      const id = token(own(command, 'id'), 40)
      if (id === undefined) continue
      /** @type {Record<string, any>} */
      const item = { title: id }
      const commandOk = boolOf(own(command, 'ok'))
      if (commandOk !== undefined) item.trailing = commandOk ? 'ok' : 'failed'
      items.push(item)
    }
  }
  return card(makeTitle('tower_test', [missionId]), metrics, listNode(items))
}

/** 10. tower_complete: completion facts only, never the report/notes/tests. */
function completeCard(args, value) {
  if (!isRecord(value)) return null
  if (boolOf(own(value, 'accepted')) === true) {
    return acceptedJobCard('tower_complete', args, value, 'complete')
  }
  const mission = own(value, 'mission')
  if (!isRecord(mission)) return null
  const missionId = token(own(mission, 'id'), 32) ?? missionArg(args)
  const metrics = []
  addMetric(metrics, 'status', token(own(mission, 'status'), 24))
  const report = own(mission, 'completionReport')
  addMetric(metrics, 'checks', isRecord(report) ? arrayCount(own(report, 'checks')) : undefined)
  addMetric(metrics, 'commits', intOf(own(value, 'commits')))
  addMetric(metrics, 'unread', intOf(own(value, 'unread')))
  const items = []
  const warnings = own(value, 'warnings')
  if (Array.isArray(warnings)) addKeyValue(items, 'warnings', warnings.length)
  if (metrics.length < 2) {
    const resolves = own(value, 'resolves')
    if (isRecord(resolves)) {
      addMetric(metrics, 'declared', arrayCount(own(resolves, 'declared')))
      addMetric(metrics, 'pending', arrayCount(own(resolves, 'pending')))
    }
  }
  return card(makeTitle('tower_complete', [missionId]), metrics, keyValueNode(metrics, items))
}

/** 11. tower_merge: ok, abbreviated merged commit, real flags, blocker count. */
function mergeCard(args, value) {
  if (!isRecord(value)) return null
  if (boolOf(own(value, 'accepted')) === true) {
    return acceptedJobCard('tower_merge', args, value, 'merge')
  }
  const ok = boolOf(own(value, 'ok'))
  if (ok === undefined) return null
  const nestedMission = own(value, 'mission')
  const missionId =
    token(own(value, 'missionId'), 32) ??
    (isRecord(nestedMission) ? token(own(nestedMission, 'id'), 32) : undefined) ??
    missionArg(args)
  const metrics = []
  addMetric(metrics, 'ok', ok)
  addMetric(metrics, 'mergedCommit', hexPrefix(own(value, 'mergedCommit'), 12))
  addMetric(metrics, 'alreadyMerged', boolOf(own(value, 'alreadyMerged')))
  addMetric(metrics, 'recorded', boolOf(own(value, 'recorded')))
  addMetric(metrics, 'alreadyLanded', boolOf(own(value, 'alreadyLanded')))
  addMetric(metrics, 'reconciled', boolOf(own(value, 'reconciled')))
  addMetric(metrics, 'recoveredFromFailure', boolOf(own(value, 'recoveredFromFailure')))
  addMetric(metrics, 'reviewWaived', boolOf(own(value, 'reviewWaived')))
  const blockers = own(value, 'blockers')
  if (Array.isArray(blockers)) {
    addMetric(metrics, 'blockers', blockers.length)
    const first = blockers[0]
    if (isRecord(first)) addMetric(metrics, 'blocker', token(own(first, 'code'), 32))
  }
  addMetric(metrics, 'warnings', countAt(value, 'warnings'))
  return card(makeTitle('tower_merge', [missionId]), metrics)
}

/** 12. tower_wait: status, elapsed time, requested condition and attempts. */
function waitCard(args, value) {
  if (!isRecord(value)) return null
  const status = token(own(value, 'status'), 16)
  if (status === undefined || !WAIT_STATUSES.has(status)) return null
  const target = own(value, 'target')
  const missionId = isRecord(target) ? token(own(target, 'missionId'), 32) : undefined
  const agent = isRecord(target) ? token(own(target, 'agent'), 32) : undefined
  const detail = own(value, 'detail')
  const candidate = token(arg(args, 'until'), 16) ?? (isRecord(detail) ? token(own(detail, 'until'), 16) : undefined)
  const condition = candidate !== undefined && WAIT_CONDITIONS.has(candidate) ? candidate : undefined
  const metrics = []
  addMetric(metrics, 'status', status)
  addMetric(metrics, 'elapsedMs', intOf(own(value, 'waitedMs')))
  addMetric(metrics, 'condition', condition)
  addMetric(metrics, 'attempts', intOf(own(value, 'attempts')))
  return card(makeTitle('tower_wait', [missionId ?? agent]), metrics)
}

/**
 * Build one bounded native `dsh-go/view` tool card. Returns a fresh plain v1
 * view for one of the selected tools, or null for an unselected tool, a shape
 * without a useful bounded summary, or any malformed/oversized/failing input.
 * Never throws and never mutates `args` or `value`.
 *
 * @param {unknown} toolName
 * @param {unknown} [args]
 * @param {unknown} [value]
 * @returns {Record<string, any> | null}
 */
export function buildDshGoToolView(toolName, args, value) {
  try {
    if (typeof toolName !== 'string' || !isDshGoToolCardTool(toolName)) return null
    let view = null
    if (toolName === 'tower_mode') view = modeCard(args, value)
    else if (toolName === 'tower_init') view = initCard(args, value)
    else if (toolName === 'tower_inspect') view = inspectCard(args, value)
    else if (toolName === 'tower_plan') view = planCard(args, value)
    else if (toolName === 'tower_spawn') view = spawnCard(args, value)
    else if (toolName === 'tower_mission') view = missionCard(args, value)
    else if (toolName === 'tower_review') view = reviewCard(args, value)
    else if (toolName === 'tower_verify') view = verifyCard(args, value)
    else if (toolName === 'tower_test') view = testCard(args, value)
    else if (toolName === 'tower_complete') view = completeCard(args, value)
    else if (toolName === 'tower_merge') view = mergeCard(args, value)
    else if (toolName === 'tower_wait') view = waitCard(args, value)
    if (view === null) return null
    return isValidDshGoToolView(view) ? view : null
  } catch {
    return null
  }
}

/**
 * Attach `output.presentationMeta(args, value)` to one tool output definition.
 * The returned output keeps the exact same `schema` and `render` references and
 * values. A non-selected tool returns the original output object unchanged.
 * The metadata function is pure and never throws: it calls the builder inside
 * try/catch, validates its result, and returns `{ 'dsh-go/view': view }` only
 * for a valid view; otherwise it returns no view so the host falls back to its
 * generic row. Any pre-existing presentationMeta is composed safely (its other
 * keys are preserved; its own `dsh-go/view` survives when the builder yields
 * none).
 *
 * @param {any} output
 * @param {unknown} toolName
 * @param {(toolName: string, args: any, value: any) => any} [builder]
 * @returns {any}
 */
export function attachDshGoCard(output, toolName, builder = buildDshGoToolView) {
  try {
    if (typeof toolName !== 'string' || !isDshGoToolCardTool(toolName)) return output
    if (!isRecord(output)) return output
    const schema = output.schema
    const render = output.render
    const previous = own(output, 'presentationMeta')
    const priorFn = typeof previous === 'function' ? previous : null
    const decorated = {
      ...output,
      schema,
      render,
      presentationMeta(args, value) {
        /** @type {Record<string, any>} */
        const base = {}
        let priorView
        if (priorFn !== null) {
          try {
            const prior = priorFn.call(output, args, value)
            if (isRecord(prior)) {
              for (const key of Object.keys(prior)) {
                if (key === DSH_GO_TOOL_CARD_META_KEY) {
                  priorView = prior[key]
                  continue
                }
                // Never copy prototype-mutating keys from a composed result.
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
                base[key] = prior[key]
              }
            }
          } catch {
            return undefined
          }
        }
        let view = null
        try {
          const candidate = typeof builder === 'function' ? builder(toolName, args, value) : null
          if (candidate !== null && candidate !== undefined && isValidDshGoToolView(candidate)) view = candidate
        } catch {
          view = null
        }
        if (view !== null) base[DSH_GO_TOOL_CARD_META_KEY] = view
        else if (priorView !== undefined) base[DSH_GO_TOOL_CARD_META_KEY] = priorView
        return Object.keys(base).length > 0 ? base : undefined
      },
    }
    return decorated
  } catch {
    return output
  }
}
