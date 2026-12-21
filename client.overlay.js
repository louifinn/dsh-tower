// dsh-tower — internal Web Client chunk: the transient shell.overlay status strip.
//
// Root-scoped (no chat hooks), so the toolview publishes a notice into this
// observable and the strip injects it; the timer is owned by apply's ctx.effect.
// Package-local chunk (#71).
window.__ModuleLoader__.load({
  id: 'dsh-tower',
  chunk: 'client.overlay.js',
  factory() {
    function createOverlay(env) {
      const { h, translate, toolLabel, seatT, ST, dotStyle, helpers, STRIP_CLASS } = env
      const { isPlainObject, copyText } = helpers
      // Mutable state lives in this closure; the module has no top-level state.
      const state = { value: null }
      const listeners = new Set()

      function snapshot() {
        return state.value
      }
      function subscribe(listener) {
        listeners.add(listener)
        return function () {
          listeners.delete(listener)
        }
      }
      function setNotice(next) {
        if (Object.is(next, state.value)) return
        state.value = next
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch (error) {
            /* a broken subscriber must not break the strip */
          }
        }
      }
      const source = { getSnapshot: snapshot, subscribe: subscribe }

      function TowerStatusStrip(props) {
        const t = seatT(props)
        if (!props || typeof props.useTowerNotice !== 'function') return null
        const notice = props.useTowerNotice(function (value) {
          return value
        })
        if (!isPlainObject(notice)) return null
        const running = notice.running === true
        const failed = notice.ok === false
        const tone = running ? 'idle' : failed ? 'error' : 'ok'
        const text = typeof notice.textKey === 'string'
          ? translate(t, notice.textKey, notice.params)
          : translate(t, running ? 'strip.started' : failed ? 'strip.failed' : 'strip.finished', {
              tool: toolLabel(t, notice.tool),
            })
        // #256: the native Toast action shape. The banner surface stays
        // click-through; only the action buttons take the pointer. Dismiss
        // unmounts this notice now; Copy re-publishes a localized confirmation.
        function copyNotice() {
          return copyText(env.primitives, text).then(function (ok) {
            if (env.notice && typeof env.notice.publish === 'function') {
              env.notice.publish({ ok: ok === true, textKey: ok === true ? 'strip.copiedNotice' : 'strip.copyFailed' })
            }
            return ok === true
          })
        }
        function action(key, label, handler) {
          return h('button', { key, type: 'button', 'data-tower-action': key, 'aria-label': label, style: ST.stripAction, onClick: handler }, label)
        }
        return h(
          'div',
          { 'data-tower-ui': 'status-strip', className: STRIP_CLASS, role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true', 'aria-label': text, style: ST.stripWrap },
          h(
            'div',
            { style: ST.stripCard },
            h('span', { 'aria-hidden': true, style: dotStyle(tone) }, null),
            h('span', { style: ST.stripText }, text),
            action('copy', translate(t, 'strip.copy'), copyNotice),
            action('dismiss', translate(t, 'strip.dismiss'), function () { setNotice(null) }),
          ),
        )
      }
      return { source, setNotice, TowerStatusStrip }
    }

    return { createOverlay }
  },
})
