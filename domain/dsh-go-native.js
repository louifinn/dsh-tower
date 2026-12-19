// ADR 0023 / #360: pure read-only display models for the optional DSH Go
// native bridge.
//
// Everything here is a deterministic, browser-free projection of the bounded
// `towerUi` snapshot result (`domain/tower-ui-projection.js`). No I/O, no
// clock, no module state: callers pass a snapshot and a locale and get fresh
// JSON-safe objects back. The builders never mutate the input snapshot and
// never forward error text, reasons or paths into the rendered model.
//
// The panel view binds its dynamic values to paths in the data model built by
// `buildOverviewData`; state changes are delivered as data, never as a new view.
// @ts-check

/** @typedef {'zh' | 'en'} DshGoLocale */
/** @typedef {'on' | 'off' | 'unavailable'} DshGoOverviewState */
/** @typedef {'good' | 'warn' | 'bad' | 'info' | 'muted'} DshGoTone */

/**
 * @typedef {{
 *   missions: number | null,
 *   done: number | null,
 *   open: number | null,
 *   inProgress: number | null,
 *   executing: number | null,
 * }} DshGoOverviewTotals
 */

/**
 * @typedef {{
 *   title: string,
 *   subtitle: string,
 *   trailing: string,
 *   icon: string,
 *   tone: DshGoTone,
 * }} DshGoMissionItem
 */

/**
 * @typedef {{
 *   state: DshGoOverviewState,
 *   locale: DshGoLocale,
 *   headline: string,
 *   totals: DshGoOverviewTotals,
 *   missions: DshGoMissionItem[],
 *   note: string,
 * }} DshGoOverviewData
 */

/**
 * @typedef {{
 *   text: string,
 *   icon: 'tool',
 *   tone: DshGoTone,
 * }} DshGoStripData
 */

/** Protocol budgets from the published view schema (`x-dsh-go.budgets.panel`). */
export const DSH_GO_OVERVIEW_DATA_MAX_BYTES = 32768
export const DSH_GO_OVERVIEW_VIEW_MAX_BYTES = 32768
export const DSH_GO_OVERVIEW_MAX_NODES = 120
export const DSH_GO_OVERVIEW_MAX_DEPTH = 8

/** Display list and code-point bounds enforced by construction. */
export const DSH_GO_MAX_MISSIONS = 20
export const DSH_GO_MAX_MISSION_ID = 40
export const DSH_GO_MAX_MISSION_TITLE = 80
export const DSH_GO_MAX_MISSION_SUBTITLE = 120
export const DSH_GO_MAX_MISSION_TRAILING = 24
export const DSH_GO_MAX_OWNER = 48
export const DSH_GO_MAX_MISSION_TITLE_TEXT = 72
export const DSH_GO_MAX_STRIP_NUMBER = 999
export const DSH_GO_STRIP_MAX_CODE_POINTS = 24
export const DSH_GO_STRIP_ICON = 'tool'

const ELLIPSIS = '\u2026'
const MAX_SAFE = Number.MAX_SAFE_INTEGER

/** Localized mission status labels; `draft` is accepted for forward compatibility. */
export const DSH_GO_STATUS_LABELS = Object.freeze({
  zh: Object.freeze({
    planned: '计划中',
    active: '进行中',
    blocked: '受阻',
    paused: '已暂停',
    completed: '已完成',
    merged: '已合并',
    abandoned: '已放弃',
    draft: '草稿',
  }),
  en: Object.freeze({
    planned: 'Planned',
    active: 'Active',
    blocked: 'Blocked',
    paused: 'Paused',
    completed: 'Completed',
    merged: 'Merged',
    abandoned: 'Abandoned',
    draft: 'Draft',
  }),
})

/** Localized derived execution labels (`domain/missions/tasks.js#missionExecution`). */
export const DSH_GO_EXECUTION_LABELS = Object.freeze({
  zh: Object.freeze({ executing: '执行中', idle: '空闲' }),
  en: Object.freeze({ executing: 'Executing', idle: 'Idle' }),
})

/** Localized mission kind labels (`domain/shapes/index.js#SHAPE_KINDS`). */
export const DSH_GO_KIND_LABELS = Object.freeze({
  zh: Object.freeze({ build: '构建', survey: '调研', artifact: '产物' }),
  en: Object.freeze({ build: 'Build', survey: 'Survey', artifact: 'Artifact' }),
})

/** Static view labels and state copy for both locales. */
export const DSH_GO_VIEW_LABELS = Object.freeze({
  zh: Object.freeze({
    title: 'Tower 状态',
    missions: '任务线',
    inProgress: '进行中',
    executing: '执行中',
    done: '已完成',
    recent: '最近任务线',
    headline: Object.freeze({
      on: 'Tower 已开启',
      off: 'Tower 模式已关闭',
      unavailable: 'Tower 状态不可用',
    }),
    note: Object.freeze({
      on: '只读概览 · 约每 2 秒刷新',
      off: '在 DSH Web 或工具中开启 Tower 模式',
      unavailable: '当前会话没有可用的只读状态',
    }),
    unknownStatus: '未知状态',
    unknownExecution: '未知',
    otherKind: '其他',
    untitled: '未命名任务线',
    noTasks: '无任务',
    tasks: (done, total) => `任务 ${done}/${total}`,
    strip: Object.freeze({
      on: (count, shown) => (count === 0 ? 'Tower 开启 · 无任务线' : `Tower 开启 · ${shown} 任务线`),
      off: 'Tower 关闭',
      unavailable: 'Tower 不可用',
    }),
  }),
  en: Object.freeze({
    title: 'Tower status',
    missions: 'Missions',
    inProgress: 'In progress',
    executing: 'Executing',
    done: 'Done',
    recent: 'Recent missions',
    headline: Object.freeze({
      on: 'Tower is on',
      off: 'Tower mode is off',
      unavailable: 'Tower status unavailable',
    }),
    note: Object.freeze({
      on: 'Read-only overview · refreshes about every 2 s',
      off: 'Turn on Tower mode from DSH Web or a tool',
      unavailable: 'No read-only status is available for this session',
    }),
    unknownStatus: 'Unknown status',
    unknownExecution: 'Unknown',
    otherKind: 'Other',
    untitled: 'Untitled mission',
    noTasks: 'No tasks',
    tasks: (done, total) => `${done}/${total} ${total === 1 ? 'task' : 'tasks'}`,
    strip: Object.freeze({
      on: (count, shown) =>
        count === 0 ? 'Tower on · no missions' : `Tower on · ${shown} ${count === 1 ? 'mission' : 'missions'}`,
      off: 'Tower off',
      unavailable: 'Tower unavailable',
    }),
  }),
})

/** Tone rendered for a known mission status. */
const STATUS_TONES = Object.freeze({
  planned: 'info',
  active: 'info',
  blocked: 'warn',
  paused: 'muted',
  completed: 'good',
  merged: 'good',
  abandoned: 'muted',
  draft: 'muted',
})

/** Documented native icon names (a subset of `view.schema.json#/$defs/icon`) per status. */
const STATUS_ICONS = Object.freeze({
  planned: 'pending',
  active: 'running',
  blocked: 'warning',
  paused: 'pause',
  completed: 'done',
  merged: 'success',
  abandoned: 'stop',
  draft: 'edit',
})

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Resolve the native locale. Chinese for any string starting with `zh`
 * (case-insensitive, after trimming); English for everything else, including
 * undefined and non-string inputs.
 * @param {unknown} locale
 * @returns {DshGoLocale}
 */
export function dshGoLocale(locale) {
  return typeof locale === 'string' && locale.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

/**
 * Collapse control characters, line breaks and repeated whitespace into plain
 * single-line text. Non-strings become the empty string.
 * @param {unknown} value
 * @returns {string}
 */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Clip a string to at most `max` Unicode code points without splitting a
 * surrogate pair. A clipped string ends with U+2026; non-strings become ''.
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
export function clipCodePoints(value, max) {
  const text = cleanText(value)
  if (!Number.isFinite(max) || max < 1) return ''
  const points = Array.from(text)
  if (points.length <= max) return text
  if (max === 1) return ELLIPSIS
  return points.slice(0, max - 1).join('') + ELLIPSIS
}

/**
 * Normalize a count to a non-negative safe integer; malformed values count as
 * zero rather than leaking NaN, Infinity or non-JSON numbers.
 * @param {unknown} value
 * @returns {number}
 */
function countOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  const floored = Math.floor(value)
  return floored <= MAX_SAFE ? floored : MAX_SAFE
}

/**
 * Classify a snapshot result into the three honest UI states. Only a complete
 * active projection is `on`; only the service's explicit mode-off answer is
 * `off`; everything else (null, malformed shapes, other reasons) is
 * `unavailable`.
 * @param {unknown} snapshot
 * @returns {{ state: DshGoOverviewState, snapshot: Record<string, any> | null }}
 */
function classifySnapshot(snapshot) {
  if (!isRecord(snapshot)) return { state: 'unavailable', snapshot: null }
  if (
    snapshot.active === true &&
    snapshot.available === true &&
    isRecord(snapshot.totals) &&
    Array.isArray(snapshot.missions)
  ) {
    return { state: 'on', snapshot }
  }
  if (snapshot.active === false && snapshot.available === false && snapshot.reason === 'mode-off') {
    return { state: 'off', snapshot: null }
  }
  return { state: 'unavailable', snapshot: null }
}

/**
 * @param {DshGoLocale} locale
 * @param {Record<string, string>} map
 * @param {unknown} key
 * @param {string} fallback
 * @returns {string}
 */
function localized(locale, map, key, fallback) {
  return typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : fallback
}

/**
 * @param {DshGoLocale} locale
 * @param {Record<string, any>} tasks
 * @returns {string}
 */
function trailingText(locale, tasks) {
  const total = countOf(tasks.total)
  if (total === 0) return clipCodePoints(DSH_GO_VIEW_LABELS[locale].noTasks, DSH_GO_MAX_MISSION_TRAILING)
  const done = Math.min(countOf(tasks.done), total)
  return clipCodePoints(DSH_GO_VIEW_LABELS[locale].tasks(done, total), DSH_GO_MAX_MISSION_TRAILING)
}

/**
 * Project one snapshot row into a bounded list item. Only the fixed display
 * fields are read; no extra row fields are copied through.
 * @param {Record<string, any>} row
 * @param {DshGoLocale} locale
 * @returns {DshGoMissionItem}
 */
function missionItem(row, locale) {
  const copy = DSH_GO_VIEW_LABELS[locale]
  const id = clipCodePoints(row.id, DSH_GO_MAX_MISSION_ID)
  const rawTitle = clipCodePoints(row.title, DSH_GO_MAX_MISSION_TITLE_TEXT)
  const composedTitle = id && rawTitle ? `${id} · ${rawTitle}` : id || rawTitle || copy.untitled
  const title = clipCodePoints(composedTitle, DSH_GO_MAX_MISSION_TITLE)

  const status = typeof row.status === 'string' ? row.status : ''
  const statusLabel = localized(locale, DSH_GO_STATUS_LABELS[locale], status, copy.unknownStatus)
  const execution = typeof row.execution === 'string' ? row.execution : ''
  const executionLabel = localized(locale, DSH_GO_EXECUTION_LABELS[locale], execution, copy.unknownExecution)
  const kind = typeof row.kind === 'string' ? row.kind : ''
  const kindLabel = localized(locale, DSH_GO_KIND_LABELS[locale], kind, copy.otherKind)
  const owner = clipCodePoints(row.owner, DSH_GO_MAX_OWNER)

  const subtitle = clipCodePoints(
    [statusLabel, executionLabel, kindLabel, owner].filter((part) => part.length > 0).join(' · '),
    DSH_GO_MAX_MISSION_SUBTITLE,
  )
  const trailing = trailingText(locale, isRecord(row.tasks) ? row.tasks : {})
  const tone = /** @type {DshGoTone} */ (
    typeof status === 'string' && Object.hasOwn(STATUS_TONES, status) ? STATUS_TONES[status] : 'muted'
  )
  const icon = typeof status === 'string' && Object.hasOwn(STATUS_ICONS, status) ? STATUS_ICONS[status] : 'info'
  return { title, subtitle, trailing, icon, tone }
}

/**
 * @param {Record<string, any> | null} snapshot
 * @param {DshGoLocale} locale
 * @returns {DshGoMissionItem[]}
 */
function missionItems(snapshot, locale) {
  if (snapshot === null) return []
  const items = []
  for (const row of snapshot.missions) {
    if (!isRecord(row)) continue
    items.push(missionItem(row, locale))
    if (items.length >= DSH_GO_MAX_MISSIONS) break
  }
  return items
}

/**
 * @param {Record<string, any> | null} snapshot
 * @param {DshGoOverviewState} state
 * @returns {DshGoOverviewTotals}
 */
function overviewTotals(snapshot, state) {
  if (state !== 'on' || snapshot === null) {
    return { missions: null, done: null, open: null, inProgress: null, executing: null }
  }
  const totals = snapshot.totals
  return {
    missions: countOf(totals.missions),
    done: countOf(totals.done),
    open: countOf(totals.open),
    inProgress: countOf(totals.inProgress),
    executing: countOf(totals.executing),
  }
}

/**
 * Build the complete data model for the `tower-overview` panel in one locale.
 * The result is a fresh plain JSON object; the input snapshot is only read.
 * @param {unknown} snapshot a `towerUi` snapshot result, or null/malformed
 * @param {unknown} [locale] BCP 47 locale string; Chinese only when it starts with `zh`
 * @returns {DshGoOverviewData}
 */
export function buildOverviewData(snapshot, locale) {
  const resolved = dshGoLocale(locale)
  const copy = DSH_GO_VIEW_LABELS[resolved]
  const { state, snapshot: active } = classifySnapshot(snapshot)
  return {
    state,
    locale: resolved,
    headline: copy.headline[state],
    totals: overviewTotals(active, state),
    missions: missionItems(active, resolved),
    note: copy.note[state],
  }
}

/**
 * Build the static v1 component tree for the `tower-overview` panel. Dynamic
 * headlines, metric values and list rows are data bindings; only labels are
 * literal localized strings. The tree has no controls or actions.
 * @param {unknown} [caps] bridge caps object carrying `locale` (a locale string is also accepted)
 * @returns {Record<string, any>}
 */
export function buildOverviewView(caps) {
  const rawLocale = typeof caps === 'string' ? caps : isRecord(caps) ? caps.locale : undefined
  const resolved = dshGoLocale(rawLocale)
  const t = DSH_GO_VIEW_LABELS[resolved]
  return {
    type: 'stack',
    title: t.title,
    children: [
      { type: 'text', text: { $: 'data.headline' } },
      {
        type: 'row',
        children: [
          { type: 'metric', label: t.missions, value: { $: 'data.totals.missions' } },
          { type: 'metric', label: t.inProgress, value: { $: 'data.totals.inProgress' } },
          { type: 'metric', label: t.executing, value: { $: 'data.totals.executing' } },
          { type: 'metric', label: t.done, value: { $: 'data.totals.done' } },
        ],
      },
      { type: 'text', text: t.recent },
      { type: 'list', items: { $: 'data.missions' } },
      { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
    ],
  }
}

/**
 * Build the bounded one-line status strip model `{ text, icon, tone }`. The
 * text is always 1..24 Unicode code points, in the requested locale.
 * @param {unknown} snapshot a `towerUi` snapshot result, or null/malformed
 * @param {unknown} [locale] BCP 47 locale string; Chinese only when it starts with `zh`
 * @returns {DshGoStripData}
 */
export function buildStripData(snapshot, locale) {
  const resolved = dshGoLocale(locale)
  const copy = DSH_GO_VIEW_LABELS[resolved]
  const { state, snapshot: active } = classifySnapshot(snapshot)
  let raw
  if (state === 'on' && active !== null) {
    const count = countOf(active.totals.missions)
    const shown = count > DSH_GO_MAX_STRIP_NUMBER ? `${DSH_GO_MAX_STRIP_NUMBER}+` : String(count)
    raw = copy.strip.on(count, shown)
  } else if (state === 'off') {
    raw = copy.strip.off
  } else {
    raw = copy.strip.unavailable
  }
  let text = clipCodePoints(raw, DSH_GO_STRIP_MAX_CODE_POINTS)
  if (text.length === 0) text = clipCodePoints(copy.strip.unavailable, DSH_GO_STRIP_MAX_CODE_POINTS)
  return { text, icon: DSH_GO_STRIP_ICON, tone: state === 'on' ? 'good' : 'muted' }
}
