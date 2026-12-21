// dsh-tower — internal Web Client chunk: the composer dock surface (#11 + latest summary).
//
// The chip is history-derived; the dock only reads the `useChat` legacy slice
// and never polls or fetches Host state. Package-local chunk (#71).
window.__ModuleLoader__.load({
  id: 'dsh-tower',
  chunk: 'client.dock.js',
  factory() {
    function createDock(env) {
      const { React, h, translate, toolLabel, seatT, ST, dotStyle, helpers, mode } = env
      const { modeModelFromLegacy } = env
      const {
        isPlainObject,
        copyText,
        parsePayload,
        isTowerTool,
        countsOf,
        toneForStatus,
        shortCommit,
        blockersOf,
        enumLabel,
        reviewStatusLabel,
      } = helpers
      const { nextDockWriter, publishMode, clearMode, readStoredMode, writeStoredMode, modeTooltip } = mode
      // #256: native primitives the dock interaction shapes use. Tooltip gives
      // hover/focus/tap-pin; Modal is the portaled native dialog with Escape,
      // outside-pointer close and focus return; Button is the dialog action.
      const primitives = env.primitives
      const Tooltip = primitives && typeof primitives.Tooltip === 'function' ? primitives.Tooltip : null
      const Modal = primitives && typeof primitives.Modal === 'function' ? primitives.Modal : null
      const Button = primitives && typeof primitives.Button === 'function' ? primitives.Button : null
      const TOOLTIP_BASE = { side: 'top', portal: true, delayMs: 200 }
      // #256: publish the localization confirmation through the overlay strip.
      function publishCopy(textKey, ok, params) {
        if (env.notice && typeof env.notice.publish === 'function') env.notice.publish({ ok: ok === true, textKey: ok === true ? textKey : 'strip.copyFailed', params })
        return ok === true
      }
      function copyCommand(command) {
        return copyText(primitives, command).then(function (ok) {
          return publishCopy('strip.copiedCommand', ok, { command })
        })
      }
      // Native Tooltip contract: side top, body portal, 200 ms delay. The caller
      // chooses whether the reading is only-when-clipped and click/tap pinnable.
      function withTooltip(label, child, options) {
        if (Tooltip === null) return child
        return h(Tooltip, Object.assign({ label }, TOOLTIP_BASE, options), child)
      }
      // The hint is the actionable native PlainPill shape: a real button inside
      // the primitives Tooltip (always shown, click/tap pins), copying `/tower`.
      function DockHint(props) {
        const t = seatT(props)
        const label = translate(t, 'dock.hint.title')
        const button = h(
          'button',
          { type: 'button', 'data-tower-ui': 'dock-hint', 'aria-label': label, style: ST.hint, onClick: function () { return copyCommand('/tower') } },
          h('span', { 'aria-hidden': true }, '⌘'),
          h('span', null, '/tower'),
        )
        return withTooltip(label, button, { openOnClick: true })
      }
      function renderDockHint(t) {
        return h(DockHint, { t })
      }
      function latestTowerSignal(legacy) {
        if (!isPlainObject(legacy)) return null
        const running = Array.isArray(legacy.runningCalls) ? legacy.runningCalls : []
        for (let index = running.length - 1; index >= 0; index -= 1) {
          const block = running[index]
          if (isPlainObject(block) && isTowerTool(block.name)) return { name: block.name, phase: 'start', block }
        }
        const nodes = Array.isArray(legacy.nodes) ? legacy.nodes : []
        for (let index = nodes.length - 1; index >= 0; index -= 1) {
          const block = nodes[index]
          const name = isPlainObject(block) && isPlainObject(block.call) ? block.call.name : undefined
          if (isTowerTool(name)) return { name, phase: 'result', block }
        }
        return null
      }
      function dockResultModel(toolName, payload, t) {
        if (!isPlainObject(payload)) return { tool: toolName, running: false, tone: 'none', key: 'dock.generic' }
        if (payload.__error === true) return { tool: toolName, running: false, tone: 'error', key: 'dock.generic' }
        if (typeof payload.text === 'string') {
          return { tool: toolName, running: false, tone: 'idle', key: 'dock.generic' }
        }
        const blockers = blockersOf(payload.blockers)
        // #163 Phase 3: tower_inspect carries its view in the payload.
        const view = toolName === 'tower_inspect' && typeof payload.view === 'string' ? payload.view : null
        if (view === 'status') {
          const counts = countsOf(payload)
          const open = typeof payload.openTasks === 'number' ? payload.openTasks : 0
          if (counts !== null) {
            return { tool: toolName, running: false, tone: open > 0 ? 'warn' : 'ok', key: 'dock.statusCounts', params: { total: counts.total, active: counts.active, open } }
          }
          return { tool: toolName, running: false, tone: 'ok', key: 'dock.generic' }
        }
        if (view === 'roster') {
          const roster = Array.isArray(payload.roster) ? payload.roster : []
          let live = 0
          for (const entry of roster) if (isPlainObject(entry) && entry.activity === 'running') live += 1
          return { tool: toolName, running: false, tone: live > 0 ? 'ok' : 'idle', key: 'dock.rosterCounts', params: { live, total: roster.length } }
        }
        if (toolName === 'tower_review' && isPlainObject(payload.review)) {
          return {
            tool: toolName,
            running: false,
            tone: toneForStatus(payload.review.status),
            key: 'dock.review',
            params: {
              status: reviewStatusLabel(t, payload.review.status) || '?',
              merge: enumLabel(t, 'mergeVerdict', payload.review.mergeVerdict) || '?',
            },
          }
        }
        if (view === 'preflight') {
          return payload.ok === true
            ? { tool: toolName, running: false, tone: 'ok', key: 'dock.ready' }
            : { tool: toolName, running: false, tone: 'error', key: 'dock.blocked', params: { count: blockers.length } }
        }
        if (toolName === 'tower_merge') {
          return payload.ok === true
            ? { tool: toolName, running: false, tone: 'ok', key: 'dock.merged', params: { commit: shortCommit(payload.mergedCommit) } }
            : { tool: toolName, running: false, tone: 'error', key: 'dock.blocked', params: { count: blockers.length } }
        }
        if (toolName === 'tower_complete' && isPlainObject(payload.mission)) {
          return {
            tool: toolName,
            running: false,
            tone: 'ok',
            key: 'dock.complete',
            params: { missionId: typeof payload.mission.id === 'string' ? payload.mission.id : '?', commits: typeof payload.commits === 'number' ? payload.commits : 0 },
          }
        }
        if (toolName === 'tower_mission' && isPlainObject(payload.mission)) {
          return {
            tool: toolName,
            running: false,
            tone: toneForStatus(payload.mission.status),
            key: 'dock.mission',
            params: {
              id: typeof payload.mission.id === 'string' ? payload.mission.id : '?',
              status: enumLabel(t, 'missionStatus', payload.mission.status) || '?',
            },
          }
        }
        if (toolName === 'tower_spawn') {
          return {
            tool: toolName,
            running: false,
            tone: 'ok',
            key: 'dock.spawn',
            params: {
              role: enumLabel(t, 'role', payload.role) || '?',
              name: typeof payload.name === 'string' ? payload.name : '?',
              missionId: typeof payload.missionId === 'string' ? payload.missionId : '?',
            },
          }
        }
        if (toolName === 'tower_teardown') {
          return {
            tool: toolName,
            running: false,
            tone: 'ok',
            key: 'dock.removed',
            params: { count: Array.isArray(payload.removed) ? payload.removed.length : 0 },
          }
        }
        if (toolName === 'tower_interrupt') {
          const name = isPlainObject(payload.entry) && typeof payload.entry.name === 'string' ? payload.entry.name : '?'
          return payload.interrupted === true
            ? { tool: toolName, running: false, tone: 'warn', key: 'dock.interrupt', params: { name } }
            : { tool: toolName, running: false, tone: 'idle', key: 'dock.generic' }
        }
        if (view === 'doctor') {
          const status = enumLabel(t, 'doctor', payload.ok === true ? 'ok' : 'issues')
          return {
            tool: toolName,
            running: false,
            tone: payload.ok === true ? 'ok' : 'warn',
            key: 'dock.doctor',
            params: { status },
          }
        }
        if (toolName === 'tower_batch') {
          const summary = isPlainObject(payload.summary) ? payload.summary : isPlainObject(payload.batch) ? payload.batch : null
          const failed = summary !== null && Array.isArray(summary.failedChecks) ? summary.failedChecks.length : 0
          const pending = summary !== null && Array.isArray(summary.pendingChecks) ? summary.pendingChecks.length : 0
          const tone = payload.ok === true && failed === 0 && pending === 0 ? 'ok' : failed > 0 ? 'error' : 'warn'
          const status =
            summary !== null && typeof summary.status === 'string'
              ? enumLabel(t, 'batchStatus', summary.status)
              : enumLabel(t, 'doctor', payload.ok === true ? 'ok' : 'issues')
          return {
            tool: toolName,
            running: false,
            tone,
            key: 'dock.batch',
            params: { status },
          }
        }
        return { tool: toolName, running: false, tone: 'idle', key: 'dock.generic' }
      }
      function dockSelector(snapshot, t) {
        try {
          const legacy = snapshot ? snapshot.legacy : undefined
          const modeModel = modeModelFromLegacy(legacy, helpers)
          let summary = null
          // While the chip is on it is the dock's message; the summary returns
          // after /tower off.
          if (!(modeModel.known === true && modeModel.on === true)) {
            const signal = latestTowerSignal(legacy)
            if (signal !== null) {
              summary =
                signal.phase !== 'result'
                  ? { tool: signal.name, running: true, tone: 'idle' }
                  : dockResultModel(signal.name, parsePayload(signal.block), t)
            }
          }
          return JSON.stringify({
            mode: modeModel,
            summary,
            // A Tower result with no mode event cannot prove the stance; surface
            // that explicitly instead of pretending the session is off.
            uncertain: modeModel.known !== true && summary !== null && summary.running !== true,
          })
        } catch (error) {
          return ''
        }
      }
      // #256: the mode chip and unknown state are real PlanChip-style buttons:
      // aria-label + native Tooltip instead of the UA title, onClick copies the
      // `/tower off` (or `/tower`) command the hint asks the user to run. The
      // Host stance itself stays read-only: there is no Client RPC to toggle it.
      function renderModeButton(t, config) {
        const glyph = config.glyphSwap
          ? h(
              'span',
              { 'data-tower-glyph': 'mode', 'aria-hidden': true, style: ST.modeGlyph },
              h('span', { 'data-tower-glyph': 'rest', style: dotStyle(config.tone) }, null),
              h('span', { 'data-tower-glyph': 'active', style: ST.modeGlyphAction }, '×'),
            )
          : h('span', { 'aria-hidden': true, style: dotStyle(config.tone) })
        const button = h(
          'button',
          { type: 'button', 'data-tower-ui': 'dock-mode', 'data-tower-mode': config.mode, 'aria-label': config.label, 'aria-live': 'polite', 'aria-atomic': 'true', style: ST.modeChip, onClick: function () { return copyCommand(config.command) } },
          glyph,
          h('span', { style: ST.modeChipLabel }, translate(t, 'card.title')),
          h('span', { style: ST.dim }, '·'),
          h('span', { style: ST.modeChipOn }, translate(t, config.labelKey)),
        )
        return withTooltip(config.label, button, { openOnClick: true })
      }
      function renderModeChip(t, modeModel) {
        return renderModeButton(t, { mode: 'on', tone: 'ok', label: modeTooltip(translate, t, modeModel), labelKey: 'dock.mode.onLabel', command: '/tower off', glyphSwap: true })
      }
      function renderModeUnknown(t) {
        return renderModeButton(t, { mode: 'unknown', tone: 'idle', label: translate(t, 'dock.mode.unknownTooltip'), labelKey: 'dock.mode.unknownLabel', command: '/tower', glyphSwap: false })
      }      // #256: the latest-result summary is the native DialogPill shape: a
      // button.pill with aria-haspopup/aria-expanded, the top-portal reading
      // tooltip only while clipped and closed, and a portaled native Modal
      // details dialog (Escape, outside-pointer close and focus return are the
      // primitive's, with our close handler also restoring the trigger focus).
      function DockSummary(props) {
        const { t, label, toolText, text, toneKey } = props
        const openState = React.useState(false)
        const open = openState[0]
        const setOpen = openState[1]
        // #256: Copy feedback lives INSIDE the open Modal. Publishing only to the
        // status strip would paint it under the native Modal mask and expire unread.
        const copyState = React.useState(null)
        const note = copyState[0]
        const setNote = copyState[1]
        const triggerRef = React.useRef(null)
        function closeDialog() {
          setOpen(false)
          setNote(null)
          const trigger = triggerRef.current
          if (trigger && typeof trigger.focus === 'function') trigger.focus()
        }
        function copySummary(toStrip) {
          return copyText(primitives, label).then(function (ok) {
            if (toStrip === true) return publishCopy('strip.copiedDetails', ok)
            setNote(ok === true ? 'ok' : 'fail')
            return ok === true
          })
        }
        function activate() {
          if (Modal === null) return copySummary(true)
          if (open) setNote(null)
          setOpen(!open)
        }
        const button = h(
          'button',
          {
            type: 'button', ref: triggerRef, 'data-tower-ui': 'dock',
            'aria-haspopup': Modal === null ? undefined : 'dialog',
            'aria-expanded': Modal === null ? undefined : open,
            'aria-live': 'polite', 'aria-atomic': 'true', 'aria-label': label,
            style: ST.dock, onClick: activate,
          },
          h('span', { 'aria-hidden': true, style: dotStyle(props.tone) }),
          h('span', { style: ST.dockTool }, toolText),
          h('span', { style: ST.dim }, '·'),
          h('span', { style: ST.dockText }, text),
        )
        const anchor = withTooltip(label, button, { onlyWhenClipped: true, disabled: open })
        if (Modal === null || !open) return anchor
        const rows = [
          h('dt', { key: 'tool-term', style: ST.dialogTerm }, translate(t, 'dock.dialog.tool')),
          h('dd', { key: 'tool-value', style: ST.dialogValue }, toolText),
        ]
        if (toneKey) {
          rows.push(h('dt', { key: 'outcome-term', style: ST.dialogTerm }, translate(t, 'dock.dialog.outcome')))
          rows.push(h('dd', { key: 'outcome-value', style: ST.dialogValue }, translate(t, toneKey)))
        }
        rows.push(h('dt', { key: 'summary-term', style: ST.dialogTerm }, translate(t, 'dock.dialog.summary')))
        rows.push(h('dd', { key: 'summary-value', style: ST.dialogValue }, text))
        const status = note === null ? null : h('p', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'data-tower-dialog-note': note, style: note === 'fail' ? ST.dialogNoteError : ST.dialogNote }, translate(t, note === 'fail' ? 'strip.copyFailed' : 'strip.copiedDetails'))
        const dialog = h(
          Modal,
          {
            key: 'dialog', open: true, onClose: closeDialog,
            title: translate(t, 'dock.dialog.title'),
            closeLabel: translate(t, 'dock.dialog.close'),
            footer: h(Button || 'button', { type: 'button', variant: 'ghost', size: 'sm', 'data-tower-dialog-action': 'copy-summary', onClick: function () { return copySummary() } }, translate(t, 'dock.dialog.copy')),
          },
          h(React.Fragment, null, h('dl', { style: ST.dialogDetails }, rows), status),
        )
        return h(React.Fragment, null, anchor, dialog)
      }
      function TowerDock(props) {
        const t = seatT(props)
        if (!props || typeof props.useChat !== 'function') return renderDockHint(t)
        return h(TowerDockLive, Object.assign({}, props, { t }))
      }
      function TowerDockLive(props) {
        const t = seatT(props)
        const raw = props.useChat((snapshot) => dockSelector(snapshot, t))
        let model = null
        if (typeof raw === 'string' && raw !== '') {
          try {
            model = JSON.parse(raw)
          } catch (error) {
            model = null
          }
        }
        const modeFromHistory = isPlainObject(model) && isPlainObject(model.mode) ? model.mode : { known: false, on: null }
        const stored = modeFromHistory.known !== true ? readStoredMode(props.sessionId) : null
        const current = stored
          ? Object.assign({}, modeFromHistory, stored, { known: true, source: 'stored' })
          : modeFromHistory
        writeStoredMode(props.sessionId, modeFromHistory)
        const writerState = React.useState(function () {
          return nextDockWriter()
        })
        const writer = writerState[0]
        React.useEffect(
          function () {
            // Publish only the history-derived stance. A stored last-known value
            // is display-only: it must not shadow native toolviews.
            publishMode(writer, modeFromHistory)
            return function () {
              clearMode(writer)
            }
          },
          [JSON.stringify(modeFromHistory)],
        )
        if (current.known === true && current.on === true) return renderModeChip(t, current)
        if (isPlainObject(model) && model.uncertain === true) return renderModeUnknown(t)
        const summary = isPlainObject(model) ? model.summary : null
        if (!isPlainObject(summary)) return renderDockHint(t)
        const toolText = toolLabel(t, summary.tool)
        const text = summary.running === true
          ? translate(t, 'dock.running', { tool: toolText })
          : summary.key
            ? translate(t, summary.key, summary.params)
            : translate(t, 'dock.generic')
        const tone = summary.running === true ? 'idle' : summary.tone
        const label = toolText + translate(t, 'card.sep') + text
        const toneKey = summary.running === true ? null : ({ ok: 'card.tone.ok', warn: 'card.tone.warn', error: 'card.tone.error' })[tone] || null
        return h(DockSummary, { t, label, toolText, text, tone, toneKey })
      }

      return { TowerDock }
    }

    return { createDock }
  },
})
