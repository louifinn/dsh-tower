// dsh-tower — internal Web Client chunk: tool vocabulary and the defensive payload helpers.
//
// Every helper is defensive: a tool result is durable user-facing data and may
// be an older shape, a partial stream, an error, or plain text instead of
// JSON. Package-local chunk loaded by client.js (#71); the translation helpers
// are injected once so the module stays free of top-level state.
window.__ModuleLoader__.load({
  id: 'dsh-tower',
  chunk: 'client.helpers.js',
  factory() {
    const MAX_TEXT = 150
    const TOOL_NAMES = [
      'tower_inspect',
      'tower_spawn',
      'tower_mission',
      'tower_complete',
      'tower_review',
      'tower_merge',
      'tower_teardown',
      'tower_interrupt',
      'tower_batch',
    ]
    const TOOL_SET = new Set(TOOL_NAMES)
    // Mirrors the host's deny-by-owner default (domain/deny-owners.js derives
    // it from the generated owner inventory); overridden by the
    // `deniedWhileActive` list of the latest `tower_mode` output when present.
    const DEFAULT_DENIED_TOOLS = [
      'create_goal', 'get_goal', 'update_goal',
      'interrupt_agent', 'list_agents', 'send_message',
      'spawn_teammate', 'wait_agent', 'todo_write',
      'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
      'subagent', 'subagent_fork', 'workflow', 'ralph',
    ]
    // A row value that is a repository path is a real file affordance (#195).
    // Only the path shapes the native `openFile(path, {line}?)` contract can
    // resolve are promoted, and only when the owner actually supplied it.
    const FILE_VALUE = /^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)?(?:[\w.@+-]+[\\/])*[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,11}(?::(\d+))?$/

    function createHelpers(translate) {
      function isTowerTool(name) {
        return typeof name === 'string' && TOOL_SET.has(name)
      }
      function truncate(value, max) {
        const text = String(value === undefined || value === null ? '' : value)
          .replace(/\s+/g, ' ')
          .trim()
        const limit = max === undefined ? MAX_TEXT : max
        return text.length > limit ? text.slice(0, limit - 1) + '…' : text
      }
      function firstLine(value, max) {
        const text = String(value === undefined || value === null ? '' : value)
        const line = text.split('\n')[0]
        return truncate(line, max)
      }
      function shortCommit(value) {
        if (typeof value !== 'string' || value === '') return ''
        return value.slice(0, 7)
      }
      function isPlainObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value)
      }
      function textOfBlock(block) {
        if (!isPlainObject(block)) return ''
        const parts = []
        if (Array.isArray(block.content)) {
          for (const item of block.content) {
            if (!isPlainObject(item)) continue
            if (typeof item.text === 'string') parts.push(item.text)
          }
        }
        if (parts.length === 0 && typeof block.text === 'string') parts.push(block.text)
        return parts.join('\n')
      }
      function errorOfBlock(block) {
        if (!isPlainObject(block)) return null
        if (isPlainObject(block.error)) return block.error
        if (block.isError === true) return { name: 'ToolError', code: 'error' }
        return null
      }
      function parsePayload(block) {
        if (!isPlainObject(block)) return null
        const error = errorOfBlock(block)
        if (error !== null) return { __error: true, error }
        const text = textOfBlock(block).trim()
        if (text === '') return null
        if (text[0] === '{' || text[0] === '[') {
          try {
            const parsed = JSON.parse(text)
            if (isPlainObject(parsed)) return parsed
            if (Array.isArray(parsed)) return { items: parsed }
          } catch (error) {
            /* fall through to text */
          }
        }
        return { text }
      }
      function fileTargetOf(row, openFile) {
        if (typeof openFile !== 'function' || !isPlainObject(row)) return null
        const raw =
          typeof row.file === 'string' && row.file !== ''
            ? row.file
            : typeof row.text === 'string'
              ? row.text.trim()
              : ''
        if (raw === '') return null
        const match = FILE_VALUE.exec(raw)
        if (match === null) return null
        return {
          path: raw.replace(/:\d+$/, ''),
          line: match[1] === undefined ? null : Number(match[1]),
        }
      }
      // Native image results carry a content part, never base64 text (#195):
      // only declared image attachments are previewed through `loadImage`.
      function imagesOfBlock(block) {
        if (!isPlainObject(block) || !Array.isArray(block.content)) return []
        const images = []
        for (const part of block.content) {
          if (!isPlainObject(part) || part.type !== 'image' || !isPlainObject(part.attachment)) continue
          const attachment = part.attachment
          if (typeof attachment.attachmentId !== 'string' || attachment.attachmentId === '') continue
          if (typeof attachment.mediaType !== 'string' || attachment.mediaType.slice(0, 6) !== 'image/') continue
          images.push({
            attachment,
            name:
              typeof attachment.name === 'string' && attachment.name !== ''
                ? attachment.name
                : attachment.attachmentId,
          })
        }
        return images
      }
      function blockersOf(value) {
        if (!Array.isArray(value)) return []
        const out = []
        for (const entry of value) {
          if (typeof entry === 'string' && entry.trim() !== '') out.push(entry.trim())
          else if (isPlainObject(entry)) {
            const code = typeof entry.code === 'string' ? entry.code : 'blocker'
            const detail = typeof entry.detail === 'string' ? entry.detail : ''
            out.push(detail === '' ? code : code + ': ' + detail)
          }
        }
        return out
      }
      function missionBlocksOf(value) {
        if (!Array.isArray(value)) return []
        return value.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      }
      function countsOf(payload) {
        if (!isPlainObject(payload) || !isPlainObject(payload.counts)) return null
        const counts = payload.counts
        let total = 0
        const byStatus = {}
        let hasAny = false
        for (const key of Object.keys(counts)) {
          const value = counts[key]
          if (typeof value !== 'number' || !Number.isFinite(value)) continue
          hasAny = true
          byStatus[key] = value
          total += value
        }
        if (!hasAny) return null
        return { total, byStatus, active: typeof byStatus.active === 'number' ? byStatus.active : 0 }
      }
      function taskCountsOf(tasks) {
        if (Array.isArray(tasks)) {
          const counts = { total: tasks.length, done: 0, open: 0, dropped: 0 }
          for (const task of tasks) {
            const status = isPlainObject(task) ? task.status : undefined
            if (status === 'done') counts.done += 1
            else if (status === 'dropped') counts.dropped += 1
            else counts.open += 1
          }
          return counts
        }
        if (isPlainObject(tasks)) {
          const total = typeof tasks.total === 'number' ? tasks.total : null
          if (total === null) return null
          const done = typeof tasks.done === 'number' ? tasks.done : 0
          const open = typeof tasks.open === 'number' ? tasks.open : Math.max(0, total - done - (typeof tasks.dropped === 'number' ? tasks.dropped : 0))
          return { total, done, open, dropped: typeof tasks.dropped === 'number' ? tasks.dropped : 0 }
        }
        return null
      }
      function toneForStatus(status) {
        if (typeof status !== 'string') return 'none'
        if (/^(merged|completed|clean|done|fixed|ok)$/.test(status)) return 'ok'
        if (/^(blocked|abandoned|failed)$/.test(status) || /^p1-/.test(status)) return 'error'
        if (/^(paused|stale|missing|p2-)/.test(status)) return 'warn'
        return 'idle'
      }
      function toneForPayload(payload) {
        if (!isPlainObject(payload)) return 'none'
        if (payload.ok === false) return 'error'
        if (blockersOf(payload.blockers).length > 0) return 'error'
        if (payload.ok === true) return 'ok'
        if (isPlainObject(payload.review)) return toneForStatus(payload.review.status)
        if (isPlainObject(payload.mission)) return toneForStatus(payload.mission.status)
        if (isPlainObject(payload.review) === false && payload.review === null) return 'idle'
        return 'idle'
      }
      function checkEntries(checks) {
        if (!Array.isArray(checks)) return []
        const out = []
        for (const entry of checks) {
          if (typeof entry === 'string') {
            const text = entry.trim()
            if (text !== '') out.push({ name: truncate(text, 80), ok: null, code: null, detail: '' })
            continue
          }
          if (!isPlainObject(entry)) continue
          const name =
            typeof entry.name === 'string' && entry.name !== ''
              ? entry.name
              : typeof entry.id === 'string' && entry.id !== ''
                ? entry.id
                : 'check'
          const code = typeof entry.exitCode === 'number' ? entry.exitCode : null
          const ok =
            code !== null
              ? code === 0
              : entry.status === 'pass'
                ? true
                : entry.status === 'fail'
                  ? false
                  : entry.ok === true
                    ? true
                    : entry.ok === false
                      ? false
                      : null
          out.push({
            name: truncate(name, 80),
            ok,
            code,
            detail: typeof entry.detail === 'string' ? entry.detail : typeof entry.evidence === 'string' ? entry.evidence : '',
          })
        }
        return out
      }
      function checkText(t, entry) {
        const base =
          entry.code !== null
            ? translate(t, entry.ok ? 'card.checkOk' : 'card.checkFail', {
                name: entry.name,
                code: entry.code,
              })
            : entry.name
        return entry.detail ? truncate(base + ': ' + entry.detail, 120) : base
      }
      function checkSummary(t, checks) {
        const entries = checkEntries(checks)
        if (entries.length === 0) return ''
        const passed = entries.filter((entry) => entry.ok === true).length
        const known = entries.filter((entry) => entry.ok !== null).length
        if (known > 0) return translate(t, 'card.checksCount', { passed, total: known })
        return String(entries.length)
      }
      // Known enum values get localized labels; unknown values fall back to raw.
      function enumLabel(t, kind, value) {
        if (typeof value !== 'string' || value === '') return ''
        const key = 'enum.' + kind + '.' + value
        const label = translate(t, key)
        return label === key ? value : label
      }
      // Review statuses are open-ended: p1-7items is valid, p1 stays canonical.
      function reviewStatusLabel(t, status) {
        const match = typeof status === 'string' ? /^p([12])-(\d+)items$/.exec(status) : null
        if (match) return translate(t, 'enum.reviewStatus.p' + match[1], { count: match[2] })
        return enumLabel(t, 'reviewStatus', status)
      }
      function missionLine(t, mission) {
        if (!isPlainObject(mission)) return ''
        const id = typeof mission.id === 'string' ? mission.id : translate(t, 'card.missionMissing')
        const status = typeof mission.status === 'string' ? enumLabel(t, 'missionStatus', mission.status) : translate(t, 'card.unknown')
        const parts = [translate(t, 'card.missionLine', { id, status })]
        const tasks = taskCountsOf(mission.tasks)
        if (tasks !== null && tasks.total > 0) {
          parts.push(translate(t, 'card.tasks', { done: tasks.done, total: tasks.total }))
        }
        if (missionBlocksOf(mission.blockers).length > 0) {
          parts.push(String(missionBlocksOf(mission.blockers).length) + ' ⚠')
        }
        return parts.join(translate(t, 'card.sep'))
      }

      // #256: clipboard write through the native primitive when the shell exports
      // it, else the async Clipboard API. Resolves false when neither is usable;
      // the caller owns the confirmation/failure feedback.
      function copyText(primitives, text) {
        try {
          if (primitives && typeof primitives.writeClipboard === 'function') {
            return Promise.resolve(primitives.writeClipboard(String(text))).then((ok) => ok === true, () => false)
          }
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return Promise.resolve(navigator.clipboard.writeText(String(text))).then(() => true, () => false)
          }
        } catch (error) {
          /* fall through to the unavailable result */
        }
        return Promise.resolve(false)
      }
      // #269 (ADR 0022): defensive readers for the bounded read-only `towerUi`
      // projection. They keep only M306's documented fields, drop malformed rows,
      // treat a malformed envelope as a localized error and expose no raw error text.
      const uiMissing = { kind: 'missing' }
      function uiCount(value) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0 }
      function uiName(value) { return typeof value === 'string' && value !== '' ? value : null }
      function uiTime(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null }
      function uiText(value, fallback) { return typeof value === 'string' && value !== '' ? value : fallback }
      function uiHidden(raw) { return raw.active === false && raw.available === false && (raw.reason === 'mode-off' || raw.reason === 'session-unavailable') ? { kind: 'hidden', reason: raw.reason } : null }
      function readUiList(raw) { if (!isPlainObject(raw) || !Array.isArray(raw.entries)) return { total: 0, entries: [], truncated: false }; const entries = raw.entries.filter((entry) => typeof entry === 'string'); return { total: Math.max(uiCount(raw.total), entries.length), entries, truncated: raw.truncated === true } }
      function readUiTasks(raw) { const value = isPlainObject(raw) ? raw : {}; return { total: uiCount(value.total), done: uiCount(value.done), open: uiCount(value.open), dropped: uiCount(value.dropped), inProgress: uiCount(value.inProgress) } }
      function readUiTotals(raw) { const value = isPlainObject(raw) ? raw : {}; return { missions: uiCount(value.missions), done: uiCount(value.done), open: uiCount(value.open), inProgress: uiCount(value.inProgress), executing: uiCount(value.executing) } }
      function readUiTask(raw) { if (!isPlainObject(raw) || typeof raw.index !== 'number' || !Number.isInteger(raw.index) || raw.index < 0) return null; return { index: raw.index, text: uiText(raw.text, ''), status: uiText(raw.status, 'unknown'), note: uiName(raw.note) } }
      function readUiMission(raw) { if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id === '') return null; return { id: raw.id, title: uiText(raw.title, raw.id), status: uiText(raw.status, 'unknown'), owner: uiName(raw.owner), execution: raw.execution === 'executing' ? 'executing' : 'idle', tasks: readUiTasks(raw.tasks), updatedAt: uiTime(raw.updatedAt) } }
      function readUiMissionDetail(raw) { if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id === '') return null; return { id: raw.id, title: uiText(raw.title, raw.id), status: uiText(raw.status, 'unknown'), execution: raw.execution === 'executing' ? 'executing' : 'idle', owner: uiName(raw.owner), updatedAt: uiTime(raw.updatedAt), scope: readUiList(raw.scope), blockers: readUiList(raw.blockers), tasks: readUiTasks(raw.tasks) } }
      function readUiProjection(raw) { if (!isPlainObject(raw)) return null; const hidden = uiHidden(raw); if (hidden !== null) return hidden; return raw.active === true && raw.available === true && typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw : null }
      function readTowerPage(raw) {
        if (!isPlainObject(raw)) return null
        const hidden = uiHidden(raw)
        if (hidden !== null) return hidden
        if (raw.active !== true || raw.available !== true || typeof raw.revision !== 'number' || !Number.isFinite(raw.revision) || raw.revision < 0) return null
        if (!isPlainObject(raw.totals) || !Array.isArray(raw.missions) || !(raw.nextCursor === null || typeof raw.nextCursor === 'string')) return null
        const missions = []
        for (const item of raw.missions) { const mission = readUiMission(item); if (mission !== null) missions.push(mission) }
        return { kind: 'page', page: { revision: raw.revision, totals: readUiTotals(raw.totals), missions, nextCursor: raw.nextCursor === '' ? null : raw.nextCursor, cursorReset: raw.cursorReset === true } }
      }
      function readTowerMissionResult(raw) {
        const value = readUiProjection(raw)
        if (value === null) return null
        if (value.mission === null && value.tasks === null) return uiMissing
        if (!isPlainObject(value.mission) || !Array.isArray(value.tasks)) return null
        const mission = readUiMissionDetail(value.mission)
        if (mission === null) return null
        const tasks = [], seen = new Set()
        for (const item of value.tasks) { const task = readUiTask(item); if (task !== null && !seen.has(task.index)) { seen.add(task.index); tasks.push(task) } }
        return { kind: 'ready', revision: value.revision, detail: { mission, tasks, tasksTruncated: value.tasksTruncated === true } }
      }
      function readTowerTaskResult(raw) {
        const value = readUiProjection(raw)
        if (value === null) return null
        if (value.task === null) return uiMissing
        const task = readUiTask(value.task)
        return task === null ? null : { kind: 'ready', revision: value.revision, detail: { task } }
      }
      function formatTowerTime(value) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return null
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return null
        try { return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date) } catch (error) { try { return date.toLocaleString() } catch (fallbackError) { return null } }
      }
      return {
        readTowerPage, readTowerMissionResult, readTowerTaskResult, formatTowerTime,
        MAX_TEXT,
        TOOL_NAMES,
        TOOL_SET,
        DEFAULT_DENIED_TOOLS,
        isTowerTool,
        truncate,
        firstLine,
        shortCommit,
        isPlainObject,
        textOfBlock,
        errorOfBlock,
        parsePayload,
        fileTargetOf,
        imagesOfBlock,
        blockersOf,
        missionBlocksOf,
        countsOf,
        taskCountsOf,
        toneForStatus,
        toneForPayload,
        checkEntries,
        checkText,
        checkSummary,
        enumLabel, reviewStatusLabel,
        missionLine,
        copyText,
      }
    }

    return { MAX_TEXT, TOOL_NAMES, TOOL_SET, DEFAULT_DENIED_TOOLS, createHelpers }
  },
})
