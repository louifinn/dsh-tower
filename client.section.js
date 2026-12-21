// dsh-tower — internal Web Client chunk: native session-panel Tower section (#269, ADR 0022).
// The native SessionPanel owns title/fold/aria/body; this chunk fills the body
// and keyed header actions (progress). It reads only the bounded M306 `towerUi`
// projection over Connection RPC (`towerUi/snapshot`, `towerUi/taskDetail`),
// polls while mounted, loads mission/task detail lazily and keeps expansion in
// memory only. No Tower writes, browser persistence or DOM writes.
window.__ModuleLoader__.load({
  id: 'dsh-tower',
  chunk: 'client.section.js',
  factory() {
    const POLL_MS = 1500
    const PAGE_LIMIT = 40
    const REMOTE = 'towerUi/'
    function createTowerSection(env, ctx) {
      const { React, h, translate, seatT, ST, helpers, primitives } = env
      const { truncate, readTowerPage, readTowerMissionResult, readTowerTaskResult, formatTowerTime } = helpers
      const isPlainObject = function (value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
      const DisclosureRow = primitives && primitives.DisclosureRow
      const RowIcon = primitives && primitives.IconChecklistOutlineRegular
      const Button = primitives && typeof primitives.Button === 'function' ? primitives.Button : null
      const ActionButton = Button || 'button'
      const controllers = new Map()
      function connectionOf() { try { return typeof ctx.get === 'function' ? ctx.get('connection') : undefined } catch (error) { return undefined } }
      function callTowerUi(method, request, signal) {
        let rpc = null
        try { const connection = connectionOf(); if (connection && connection.rpc && typeof connection.rpc.call === 'function') rpc = connection.rpc } catch (error) { rpc = null }
        if (rpc === null) return Promise.resolve({ ok: false, kind: 'unavailable' })
        let pending
        try { pending = rpc.call('/api', REMOTE + method, { args: { request } }, signal) } catch (error) { return Promise.resolve({ ok: false, kind: 'failed' }) }
        return Promise.resolve(pending).then(
          function (envelope) { return isPlainObject(envelope) && envelope.ok === true ? { ok: true, value: envelope.value } : { ok: false, kind: 'failed' } },
          function () { return { ok: false, kind: signal && signal.aborted === true ? 'aborted' : 'failed' } },
        )
      }
      function initial() {
        return { phase: 'idle', hiddenReason: null, errorKind: null, data: null, stale: false, pageLoading: false, pageError: false, expandedMissions: new Set(), expandedTasks: new Map(), missionDetails: new Map(), taskDetails: new Map() }
      }
      function createController(sessionId) {
        let state = initial(), listeners = new Set(), refs = 0, lifecycle = 0, timer = null, abort = null, snapshotBusy = false, loadedPages = 0
        const controller = {}
        function alive(gen) { return gen === lifecycle && refs > 0 && abort !== null && abort.signal.aborted !== true }
        function emit(changes) {
          state = Object.assign({}, state, changes)
          for (const listener of Array.from(listeners)) { try { listener() } catch (error) { /* a broken subscriber must not break polling */ } }
        }
        function clearTimer() { if (timer !== null) { clearTimeout(timer); timer = null } }
        function hide(reason) {
          clearTimer()
          state = initial()
          emit({ phase: 'hidden', hiddenReason: reason, data: null, stale: false, pageLoading: false, pageError: false })
        }
        function schedulePoll(gen) {
          if (!alive(gen) || timer !== null || state.phase === 'hidden') return
          timer = setTimeout(function () { timer = null; if (alive(gen)) { if (snapshotBusy) schedulePoll(gen); else refreshSnapshot() } }, POLL_MS)
        }
        async function fetchPage(gen, signal, request) {
          const result = await callTowerUi('snapshot', request, signal)
          if (!alive(gen)) return { ok: false, kind: 'aborted' }
          if (!result.ok) return result
          const parsed = readTowerPage(result.value)
          if (parsed === null) return { ok: false, kind: 'failed' }
          return parsed.kind === 'hidden' ? { ok: true, kind: 'hidden', reason: parsed.reason } : { ok: true, kind: 'page', page: parsed.page }
        }
        function pruneMissions(present) {
          for (const id of Array.from(state.expandedMissions)) if (!present.has(id)) { state.expandedMissions.delete(id); state.expandedTasks.delete(id); state.missionDetails.delete(id); state.taskDetails.delete(id) }
          for (const id of Array.from(state.missionDetails.keys())) if (!present.has(id)) state.missionDetails.delete(id)
          for (const id of Array.from(state.taskDetails.keys())) if (!present.has(id)) state.taskDetails.delete(id)
        }
        function commitPages(pages) {
          const first = pages[0], revisionChanged = state.data === null || state.data.revision !== first.revision
          const merged = [], present = new Set()
          for (const page of pages) for (const mission of page.missions) if (!present.has(mission.id)) { present.add(mission.id); merged.push(mission) }
          pruneMissions(present)
          if (revisionChanged) { state.missionDetails.clear(); state.taskDetails.clear() }
          loadedPages = pages.length
          emit({ phase: 'ready', hiddenReason: null, errorKind: null, stale: false, pageLoading: false, pageError: false, data: { revision: first.revision, totals: first.totals, missions: merged, nextCursor: pages[pages.length - 1].nextCursor } })
          if (revisionChanged) syncDetails()
        }
        function failureOf(result) {
          if (state.data !== null) emit({ phase: 'ready', stale: true })
          else emit({ phase: 'error', errorKind: result.kind === 'unavailable' ? 'unavailable' : 'failed', stale: false })
        }
        async function refreshSnapshot() {
          if (snapshotBusy || refs <= 0 || state.phase === 'hidden' || abort === null) return
          snapshotBusy = true
          clearTimer()
          const gen = lifecycle, signal = abort.signal
          try {
            const previous = state.data
            const first = await fetchPage(gen, signal, { sessionId, limit: PAGE_LIMIT })
            if (!alive(gen)) return
            if (!first.ok) { failureOf(first); return }
            if (first.kind === 'hidden') { hide(first.reason); return }
            const wanted = previous !== null && previous.revision === first.page.revision ? Math.max(1, loadedPages) : 1
            let pages = [first.page]
            while (pages.length < wanted) {
              const cursor = pages[pages.length - 1].nextCursor
              if (typeof cursor !== 'string' || cursor === '') break
              const next = await fetchPage(gen, signal, { sessionId, cursor, limit: PAGE_LIMIT })
              if (!alive(gen)) return
              if (!next.ok) { failureOf(next); return }
              if (next.kind === 'hidden') { hide(next.reason); return }
              if (next.page.cursorReset === true || next.page.revision !== first.page.revision) { pages = [next.page]; break }
              pages.push(next.page)
            }
            commitPages(pages)
          } finally { if (gen === lifecycle) { snapshotBusy = false; schedulePoll(gen) } }
        }
        async function loadMore() {
          if (snapshotBusy || refs <= 0 || state.phase !== 'ready' || state.data === null || state.pageLoading) return
          const cursor = state.data.nextCursor
          if (typeof cursor !== 'string' || cursor === '') return
          snapshotBusy = true
          const gen = lifecycle, signal = abort.signal
          emit({ pageLoading: true, pageError: false })
          try {
            const result = await fetchPage(gen, signal, { sessionId, cursor, limit: PAGE_LIMIT })
            if (!alive(gen)) return
            if (!result.ok) { emit({ pageLoading: false, pageError: true }); return }
            if (result.kind === 'hidden') { hide(result.reason); return }
            const page = result.page, current = state.data
            if (current === null) return
            if (page.cursorReset === true || page.revision !== current.revision) { commitPages([page]); return }
            const merged = current.missions.slice(), at = new Map(merged.map((mission, index) => [mission.id, index]))
            for (const mission of page.missions) { if (at.has(mission.id)) merged[at.get(mission.id)] = mission; else { at.set(mission.id, merged.length); merged.push(mission) } }
            loadedPages = Math.max(1, loadedPages + 1)
            emit({ data: { revision: current.revision, totals: page.totals, missions: merged, nextCursor: page.nextCursor }, pageLoading: false, pageError: false, stale: false })
          } finally { if (gen === lifecycle) snapshotBusy = false }
        }
        async function fetchMissionDetail(missionId) {
          if (!alive(lifecycle) || state.phase === 'hidden') return
          const current = state.missionDetails.get(missionId)
          if (current && (current.status === 'loading' || current.status === 'ready')) return
          state.missionDetails.set(missionId, { status: 'loading', revision: null, data: null })
          emit({})
          const gen = lifecycle
          const result = await callTowerUi('taskDetail', { sessionId, missionId }, abort.signal)
          if (!alive(gen) || state.phase === 'hidden') return
          const parsed = result.ok ? readTowerMissionResult(result.value) : null
          if (parsed === null) { state.missionDetails.set(missionId, { status: 'error', revision: null, data: null }); emit({}); return }
          if (parsed.kind === 'hidden') { hide(parsed.reason); return }
          if (parsed.kind === 'missing') { state.missionDetails.delete(missionId); state.expandedMissions.delete(missionId); state.expandedTasks.delete(missionId); state.taskDetails.delete(missionId); emit({}); return }
          state.missionDetails.set(missionId, { status: 'ready', revision: parsed.revision, data: parsed.detail })
          const present = new Set(parsed.detail.tasks.map((task) => task.index)), open = state.expandedTasks.get(missionId), cached = state.taskDetails.get(missionId)
          if (open) { for (const index of Array.from(open)) if (!present.has(index)) open.delete(index); if (open.size === 0) state.expandedTasks.delete(missionId) }
          if (cached) { for (const index of Array.from(cached.keys())) if (!present.has(index)) cached.delete(index); if (cached.size === 0) state.taskDetails.delete(missionId) }
          emit({})
          syncTaskDetails(missionId)
        }
        async function fetchTaskDetail(missionId, index) {
          if (!alive(lifecycle) || state.phase === 'hidden') return
          let cached = state.taskDetails.get(missionId)
          if (!cached) { cached = new Map(); state.taskDetails.set(missionId, cached) }
          const current = cached.get(index)
          if (current && (current.status === 'loading' || current.status === 'ready')) return
          cached.set(index, { status: 'loading', revision: null, data: null })
          emit({})
          const gen = lifecycle
          const result = await callTowerUi('taskDetail', { sessionId, missionId, taskIndex: index }, abort.signal)
          if (!alive(gen) || state.phase === 'hidden') return
          let table = state.taskDetails.get(missionId)
          if (!table) { table = new Map(); state.taskDetails.set(missionId, table) }
          const parsed = result.ok ? readTowerTaskResult(result.value) : null
          if (parsed === null) { table.set(index, { status: 'error', revision: null, data: null }); emit({}); return }
          if (parsed.kind === 'hidden') { hide(parsed.reason); return }
          if (parsed.kind === 'missing') {
            table.delete(index)
            const open = state.expandedTasks.get(missionId)
            if (open) { open.delete(index); if (open.size === 0) state.expandedTasks.delete(missionId) }
            emit({}); return
          }
          table.set(index, { status: 'ready', revision: parsed.revision, data: parsed.detail })
          emit({})
        }
        function syncDetails() {
          if (state.data === null) return
          for (const id of Array.from(state.expandedMissions)) if (state.data.missions.some((mission) => mission.id === id) && state.missionDetails.get(id) === undefined) fetchMissionDetail(id)
        }
        function syncTaskDetails(missionId) {
          const detail = state.missionDetails.get(missionId), open = state.expandedTasks.get(missionId)
          if (state.data === null || !open || open.size === 0 || !detail || detail.status !== 'ready' || detail.revision !== state.data.revision) return
          const table = state.taskDetails.get(missionId)
          for (const index of Array.from(open)) {
            if (!detail.data.tasks.some((task) => task.index === index)) continue
            const current = table && table.get(index)
            if (current && (current.status === 'loading' || current.status === 'error' || current.revision === state.data.revision)) continue
            fetchTaskDetail(missionId, index)
          }
        }
        function toggleMission(id) {
          if (refs <= 0 || state.data === null) return
          if (state.expandedMissions.has(id)) { state.expandedMissions.delete(id); emit({}); return }
          state.expandedMissions.add(id)
          emit({})
          const detail = state.missionDetails.get(id)
          if (detail === undefined || detail.status === 'error' || detail.revision !== state.data.revision) fetchMissionDetail(id)
          else if (detail.status === 'ready') syncTaskDetails(id)
        }
        function toggleTask(missionId, index) {
          if (refs <= 0 || state.data === null) return
          const detail = state.missionDetails.get(missionId)
          if (detail && detail.status === 'ready' && !detail.data.tasks.some((task) => task.index === index)) return
          let open = state.expandedTasks.get(missionId)
          if (!open) { open = new Set(); state.expandedTasks.set(missionId, open) }
          if (open.has(index)) { open.delete(index); if (open.size === 0) state.expandedTasks.delete(missionId); emit({}); return }
          open.add(index)
          emit({})
          const table = state.taskDetails.get(missionId), current = table && table.get(index)
          if (current && (current.status === 'loading' || current.status === 'error' || current.revision === state.data.revision)) return
          fetchTaskDetail(missionId, index)
        }
        controller.snapshot = function () { return state }
        controller.subscribe = function (listener) { listeners.add(listener); return function () { listeners.delete(listener) } }
        controller.retain = function () {
          refs += 1
          if (refs !== 1) return
          if (controllers.get(sessionId) !== controller) controllers.set(sessionId, controller)
          lifecycle += 1
          abort = new AbortController()
          snapshotBusy = false
          emit({ phase: 'probing', errorKind: null, stale: false })
          refreshSnapshot()
        }
        controller.release = function () {
          if (refs <= 0) return
          refs -= 1
          if (refs > 0) return
          lifecycle += 1
          clearTimer()
          if (abort !== null) { const current = abort; abort = null; try { current.abort() } catch (error) { /* already aborted */ } }
          listeners = new Set()
          state = initial()
          loadedPages = 0
          snapshotBusy = false
          if (controllers.get(sessionId) === controller) controllers.delete(sessionId)
        }
        controller.retry = function () { if (refs <= 0 || state.phase === 'hidden' || snapshotBusy) return; refreshSnapshot() }
        controller.retryMission = function (id) {
          if (!alive(lifecycle) || state.phase === 'hidden') return
          const detail = state.missionDetails.get(id)
          if (detail && detail.status === 'loading') return
          state.missionDetails.delete(id); fetchMissionDetail(id)
        }
        controller.retryTask = function (missionId, index) {
          if (!alive(lifecycle) || state.phase === 'hidden') return
          const table = state.taskDetails.get(missionId), current = table && table.get(index)
          if (current && current.status === 'loading') return
          if (table) table.delete(index); fetchTaskDetail(missionId, index)
        }
        controller.toggleMission = toggleMission
        controller.toggleTask = toggleTask
        controller.loadMore = loadMore
        return controller
      }
      function controllerFor(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return null
        let controller = controllers.get(sessionId)
        if (!controller) { controller = createController(sessionId); controllers.set(sessionId, controller) }
        return controller
      }
      function useTowerView(sessionId) {
        const [, setRevision] = React.useState(0)
        const controller = controllerFor(sessionId)
        React.useEffect(function () {
          if (controller === null) return undefined
          let live = true
          const unsubscribe = controller.subscribe(function () { if (live) setRevision(function (value) { return value + 1 }) })
          controller.retain()
          if (live) setRevision(function (value) { return value + 1 })
          return function () { live = false; unsubscribe(); controller.release() }
        }, [sessionId])
        return { controller, view: controller === null ? null : controller.snapshot() }
      }
      function labelOf(t, kind, value) {
        if (typeof value !== 'string' || value === '') return translate(t, 'card.unknown')
        const key = 'enum.' + kind + '.' + value
        const label = translate(t, key)
        return label === key ? translate(t, 'card.unknown') : label
      }
      function textRow(key, label, value, style) {
        return h('div', { key, style: ST.sectionDetailRow }, h('span', { key: 'label', style: ST.sectionDetailLabel }, label), h('span', { key: 'value', style: style || ST.sectionDetailValue }, value))
      }
      function listBlock(t, key, label, list, emptyKey) {
        const children = []
        if (list.entries.length === 0) children.push(h('div', { key: 'empty', style: ST.sectionDetailHint }, translate(t, emptyKey)))
        else for (let i = 0; i < list.entries.length; i += 1) children.push(h('div', { key: 'item' + i, style: ST.sectionDetailItem }, list.entries[i]))
        if (list.truncated) children.push(h('div', { key: 'truncated', style: ST.sectionDetailHint }, translate(t, 'section.truncated', { shown: list.entries.length, total: list.total })))
        return h('div', { key, style: ST.sectionDetailRow }, h('span', { key: 'label', style: ST.sectionDetailLabel }, label), h('div', { key: 'value', style: ST.sectionDetailList }, children))
      }
      function iconOf() { return RowIcon ? h(RowIcon, { size: 14 }) : undefined }
      function button(t, key, labelKey, action, handler) {
        return h(ActionButton, { key, type: 'button', variant: 'ghost', size: 'sm', 'data-tower-action': action, onClick: function () { handler() } }, translate(t, labelKey))
      }
      function taskDetailNode(t, controller, view, missionId, task) {
        const table = view.taskDetails.get(missionId), detail = table && table.get(task.index)
        if (!detail || detail.status === 'loading') return h('div', { key: 'task-detail', role: 'status', 'aria-live': 'polite', style: Object.assign({}, ST.sectionTaskDetail, ST.sectionDetailHint) }, translate(t, 'section.loadingDetails'))
        if (detail.status === 'error') return h('div', { key: 'task-detail', style: ST.sectionTaskDetail }, h('span', { role: 'alert', style: Object.assign({}, ST.sectionStatus, ST.sectionError) }, translate(t, 'section.detailError')), button(t, 'retry-task', 'section.retry', 'retry-task', function () { controller.retryTask(missionId, task.index) }))
        const note = detail.data.task.note
        const rows = [textRow('note', translate(t, 'section.note'), note === null ? translate(t, 'section.noNote') : note, note === null ? Object.assign({}, ST.sectionDetailValue, ST.sectionDetailHint) : ST.sectionDetailValue)]
        if (note === null) rows.push(h('div', { key: 'empty', style: ST.sectionDetailHint }, translate(t, 'section.noMoreDetails')))
        return h('div', { key: 'task-detail', style: ST.sectionTaskDetail }, rows)
      }
      function taskRow(t, controller, view, missionId, task) {
        const openSet = view.expandedTasks.get(missionId), open = openSet ? openSet.has(task.index) : false
        const busy = task.status === 'in_progress', status = labelOf(t, 'taskStatus', task.status)
        const title = truncate(task.text === '' ? translate(t, 'section.untitledTask') : task.text, 140)
        return h('div', { key: 'task:' + missionId + ':' + task.index, style: ST.sectionTaskRow, 'data-tower-task': missionId + ':' + task.index, 'data-tower-task-index': task.index, 'data-tower-task-open': open ? 'true' : 'false' },
          h(DisclosureRow, { icon: iconOf(), title, open, expandable: true, expandOnRowClick: true, keepContentWhenOpen: true, onToggle: function () { controller.toggleTask(missionId, task.index) }, collapsedContent: [h('span', { key: 'sep', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'status', style: busy ? Object.assign({}, ST.summary, ST.sectionSummaryBusy) : ST.summary }, status)], children: open ? taskDetailNode(t, controller, view, missionId, task) : undefined }))
      }
      function missionDetailNode(t, controller, view, missionId) {
        const detail = view.missionDetails.get(missionId)
        if (!detail || detail.status === 'loading') return h('div', { key: 'mission-detail', role: 'status', 'aria-live': 'polite', style: Object.assign({}, ST.sectionDetail, ST.sectionDetailHint) }, translate(t, 'section.loadingDetails'))
        if (detail.status === 'error') return h('div', { key: 'mission-detail', style: ST.sectionDetail }, h('span', { role: 'alert', style: Object.assign({}, ST.sectionStatus, ST.sectionError) }, translate(t, 'section.detailError')), button(t, 'retry-mission', 'section.retry', 'retry-mission', function () { controller.retryMission(missionId) }))
        const data = detail.data
        const nodes = [listBlock(t, 'scope', translate(t, 'section.scope'), data.mission.scope, 'section.noScope'), listBlock(t, 'blockers', translate(t, 'card.blockers'), data.mission.blockers, 'card.noBlockers')]
        const when = formatTowerTime(data.mission.updatedAt)
        if (when !== null) nodes.push(textRow('updated', translate(t, 'section.updatedLabel'), when))
        if (data.tasksTruncated) nodes.push(h('div', { key: 'tasks-truncated', style: ST.sectionDetailHint }, translate(t, 'section.tasksTruncated', { shown: data.tasks.length, total: data.mission.tasks.total })))
        if (data.tasks.length === 0) nodes.push(h('div', { key: 'no-tasks', style: Object.assign({}, ST.sectionDetailHint, ST.sectionDetailValue) }, translate(t, 'section.noTasks')))
        else nodes.push(h('div', { key: 'tasks', style: ST.sectionTasks }, data.tasks.map(function (task) { return taskRow(t, controller, view, missionId, task) })))
        return h('div', { key: 'mission-detail', style: ST.sectionDetail }, nodes)
      }
      function missionRow(t, controller, view, mission) {
        const open = view.expandedMissions.has(mission.id), tasks = mission.tasks
        const summary = [
          h('span', { key: 'sep1', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'id', style: ST.summary }, mission.id),
          h('span', { key: 'sep2', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'status', style: ST.summary }, labelOf(t, 'missionStatus', mission.status)),
          h('span', { key: 'sep3', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'owner', style: ST.summary }, mission.owner === null ? translate(t, 'section.unowned') : translate(t, 'card.owner', { owner: mission.owner })),
          h('span', { key: 'sep4', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'counts', style: ST.summary }, translate(t, 'card.tasks', { done: tasks.done, total: tasks.total })),
        ]
        if (tasks.inProgress > 0) summary.push(h('span', { key: 'sep5', 'aria-hidden': true, style: ST.sep }), h('span', { key: 'busy', style: Object.assign({}, ST.summary, ST.sectionSummaryBusy) }, translate(t, 'section.inProgress', { count: tasks.inProgress })))
        return h('div', { key: 'mission:' + mission.id, 'data-tower-mission': mission.id, 'data-tower-mission-open': open ? 'true' : 'false' }, h(DisclosureRow, { icon: iconOf(), title: truncate(mission.title, 120), open, expandable: true, expandOnRowClick: true, keepContentWhenOpen: true, onToggle: function () { controller.toggleMission(mission.id) }, collapsedContent: summary, children: open ? missionDetailNode(t, controller, view, mission.id) : undefined }))
      }
      function TowerSection(props) {
        if (!DisclosureRow) return null
        const t = seatT(props), sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
        const used = useTowerView(sessionId), controller = used.controller, view = used.view
        if (controller === null || view === null || view.phase === 'hidden' || view.phase === 'idle') return null
        const body = []
        if (view.data === null) {
          if (view.phase === 'error') {
            body.push(h('div', { key: 'error', role: 'alert', 'aria-live': 'assertive', style: Object.assign({}, ST.sectionStatus, ST.sectionError) }, translate(t, view.errorKind === 'unavailable' ? 'section.unavailable' : 'section.error')))
            body.push(h('div', { key: 'error-action', style: ST.sectionButtonRow }, button(t, 'retry', 'section.retry', 'retry', function () { controller.retry() })))
          } else body.push(h('div', { key: 'loading', role: 'status', 'aria-live': 'polite', style: ST.sectionStatus }, translate(t, 'section.loading')))
          return h('div', { 'data-tower-ui': 'tower-section', 'data-tower-state': view.phase, style: ST.section }, body)
        }
        const data = view.data
        if (view.stale) body.push(h('div', { key: 'stale', role: 'status', 'aria-live': 'polite', 'data-tower-stale': 'true', style: Object.assign({}, ST.sectionStatus, ST.sectionStale) }, translate(t, 'section.stale')))
        if (data.missions.length === 0) body.push(h('div', { key: 'empty', role: 'status', 'aria-live': 'polite', 'data-tower-empty': 'true', style: ST.sectionStatus }, translate(t, 'section.empty')))
        else for (const mission of data.missions) body.push(missionRow(t, controller, view, mission))
        if (view.pageError) {
          body.push(h('div', { key: 'page-error', role: 'alert', style: Object.assign({}, ST.sectionStatus, ST.sectionError) }, translate(t, 'section.loadMoreError')))
          body.push(h('div', { key: 'page-retry', style: ST.sectionButtonRow }, button(t, 'retry-page', 'section.retry', 'retry-page', function () { controller.loadMore() })))
        } else if (data.nextCursor !== null || view.pageLoading) {
          const labelKey = view.pageLoading ? 'section.loadingMore' : 'section.loadMore'
          body.push(h('div', { key: 'more', style: ST.sectionButtonRow }, h(ActionButton, { type: 'button', variant: 'ghost', size: 'sm', 'data-tower-action': 'load-more', 'aria-busy': view.pageLoading ? 'true' : undefined, disabled: view.pageLoading === true, onClick: function () { controller.loadMore() } }, translate(t, labelKey)), view.pageLoading ? h('span', { key: 'more-status', role: 'status', 'aria-live': 'polite', style: ST.sectionStatus }, translate(t, 'section.loadingMore')) : null))
        }
        return h('div', { 'data-tower-ui': 'tower-section', 'data-tower-state': 'ready', 'data-tower-revision': data.revision, style: ST.section }, body)
      }
      function TowerSectionActions(props) {
        if (!DisclosureRow) return null
        const t = seatT(props), sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : ''
        const view = useTowerView(sessionId).view
        if (view === null || view.phase !== 'ready' || view.data === null) return null
        const totals = view.data.totals
        const children = [h('span', { key: 'progress', 'data-tower-progress': totals.done + '/' + totals.missions }, translate(t, 'section.progress', { done: totals.done, total: totals.missions }))]
        if (totals.inProgress > 0) children.push(h('span', { key: 'busy', 'data-tower-busy': totals.inProgress, style: ST.sectionSummaryBusy }, translate(t, 'section.inProgress', { count: totals.inProgress })))
        if (view.stale) children.push(h('span', { key: 'stale', 'data-tower-stale-tag': 'true', style: ST.sectionStale }, translate(t, 'section.staleTag')))
        return h('span', { 'data-tower-ui': 'section-actions', style: ST.sectionActions, 'aria-label': translate(t, 'section.progressLabel', { done: totals.done, total: totals.missions }) }, children)
      }
      return { TowerSection, TowerSectionActions }
    }

    return { createTowerSection, POLL_MS, PAGE_LIMIT }
  },
})
