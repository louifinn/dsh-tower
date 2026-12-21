// dsh-tower — core Web Client entry.
//
// One client entry owns both halves of the Web Client surface:
//   * the core Plugins-page review-policy settings section, always registered;
//   * the Tower UI surfaces (tool cards, composer dock, denied-tool rows,
//     transient overlay status strip, mode chip, native session-panel Tower
//     section and its UI dictionary), loaded from package-local internal chunks
//     only while `ui.enabled` is true (the default).
//
// #276 (3.0.0): the separate `dsh-tower-ui` bundle/package/row is gone. The
// root `dsh-tower` package ships one client entry; its internal sibling chunks
// register for the same module id and are not exported as package identities.
// `ui.enabled` is synced from the Host's volatile `ui` Config field (default
// true). False disables every rendered UI surface and its dictionary while the
// review-policy form, config validation and Host behavior keep working.
// If a legacy `dsh-tower-ui` module is still registered beside this entry, the
// root UI is skipped so the legacy surfaces can never double-register during
// the one-minor compatibility window (doctor warns to remove the legacy row).
//
// No build step, no new dependency, no Host/Client package imports: React comes
// from the browser module table, the native primitives word is the declared
// static-table external, and theme colors use `--dsw-alias-*` tokens.
window.__ModuleLoader__.load({
  id: 'dsh-tower',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-tower'
    const HOST_ENTRY = 'tower-host'
    const MODES = ['off', 'optional', 'required']
    const DEFAULT_MODE = 'optional'
    const DIAG_KEY = '__TOWER_UI_DIAG__'
    const NOTICE_MS = 4500
    const DENIED_PRIORITY = -10
    const SURFACE_CHUNKS = [
      './client.locales.js',
      './client.styles.js',
      './client.helpers.js',
      './client.cards.js',
      './client.toolview.js',
      './client.denied.js',
      './client.mode.js',
      './client.dock.js',
      './client.overlay.js',
      './client.section.js',
    ]
    // -------------------------------------------------------------------
    // Core review-policy settings section (Host-owned settings form).
    // -------------------------------------------------------------------
    const EN = {
      'config.title': 'Review policy',
      'config.intro': 'Choose how Tower treats review for this profile. This choice is saved immediately.',
      'config.current': 'Current choice: {mode}',
      'config.loading': 'Loading the saved review policy…',
      'config.unavailable': 'The review policy cannot be changed here right now. Try again later, or open the Tower host settings.',
      'config.readonly': 'This review policy is read-only in the current profile.',
      'config.saving': 'Saving…',
      'config.saved': 'Saved.',
      'config.saveFailed': 'The new choice could not be saved; the previous policy is still in effect.',
      'config.off.label': 'Off',
      'config.off.description': 'Review is unavailable: no review can be recorded, and merges never wait for one.',
      'config.optional.label': 'Optional',
      'config.optional.description': 'Review is available, but it never blocks a merge.',
      'config.required.label': 'Required',
      'config.required.description': 'A clean review at the branch tip blocks merge; the reviewer preset is required.',
      'config.restartHint':
        'This profile started with review off, so the merge gate already uses the new choice but the review tool appears only after a restart (or a profile reload).',
    }
    const ZH = {
      'config.title': '审查策略',
      'config.intro': '选择 Tower 为此配置处理审查的方式，选择后会立即保存。',
      'config.current': '当前选择：{mode}',
      'config.loading': '正在加载已保存的审查策略…',
      'config.unavailable': '暂时无法在此修改审查策略，请稍后再试，或打开 Tower 主机设置。',
      'config.readonly': '当前配置下审查策略为只读。',
      'config.saving': '正在保存…',
      'config.saved': '已保存。',
      'config.saveFailed': '新选择未能保存，仍使用之前的审查策略。',
      'config.off.label': '关闭',
      'config.off.description': '审查不可用：无法记录审查，合并也不会等待审查。',
      'config.optional.label': '可选',
      'config.optional.description': '审查可用，但不会阻止合并。',
      'config.required.label': '必需',
      'config.required.description': '分支末端的干净审查会阻止合并；需要审查代理预设。',
      'config.restartHint':
        '此配置启动时审查为关闭状态：合并门禁已使用新的选择，但审查工具需要重启（或重新加载配置）后才会出现。',
    }
    function fill(text, params) {
      return String(text ?? '').replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) =>
        params && params[key] !== undefined ? String(params[key]) : match,
      )
    }
    function makeT(props) {
      const seat = props && typeof props.t === 'function' ? props.t : null
      return function t(key, params) {
        if (seat) {
          try {
            const value = seat(key, params)
            if (typeof value === 'string') return value
          } catch {
            /* fall back to the bundled English dictionary */
          }
        }
        return fill(EN[key] !== undefined ? EN[key] : key, params)
      }
    }
    function readForm(props) {
      return props && props.form && typeof props.form.getSnapshot === 'function' ? props.form : null
    }
    function safeSnapshot(form) {
      if (!form) return null
      try {
        return form.getSnapshot() ?? null
      } catch {
        return null
      }
    }
    // The resolved policy is exactly `review.mode`; an absent or unrecognized
    // value displays the documented default. The retired boolean alias is never
    // read (it is an unknown key since 2.8.0).
    function currentMode(snapshot) {
      const review = (snapshot && snapshot.value && snapshot.value.review) || {}
      return MODES.includes(review.mode) ? review.mode : DEFAULT_MODE
    }
    // One mutate writes the one live review policy key. The retired
    // `review.requireReview` alias is not written.
    function reviewOps(mode) {
      return [{ op: 'set', path: ['review', 'mode'], value: mode }]
    }
    function ReviewPolicySection(props) {
      const t = makeT(props)
      const form = readForm(props)
      const sectionId = 'dsh-tower-review-policy'
      const [snapshot, setSnapshot] = React.useState(function () {
        return safeSnapshot(form)
      })
      const [pending, setPending] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      // The policy this page first saw. A session whose profile started with
      // review off never registered the review tool, so switching to
      // optional/required takes effect at the merge gate immediately but needs a
      // restart (or profile reload) before the tool exists.
      const startMode = React.useRef(null)
      React.useEffect(
        function () {
          if (!form) return undefined
          const update = function () {
            const next = safeSnapshot(form)
            if (startMode.current === null && next && next.status === 'ready') {
              startMode.current = currentMode(next)
            }
            setSnapshot(next)
          }
          update()
          let unsubscribe
          try {
            unsubscribe = form.subscribe(update)
          } catch {
            unsubscribe = undefined
          }
          return function () {
            if (typeof unsubscribe === 'function') unsubscribe()
          }
        },
        [form],
      )
      const status = snapshot && typeof snapshot.status === 'string' ? snapshot.status : 'unavailable'
      const writable = status === 'ready' && snapshot.writable !== false
      const selection = currentMode(snapshot)
      const restartNeeded = notice === 'saved' && startMode.current === 'off' && selection !== 'off'
      function choose(next) {
        if (!form || !writable || pending || next === selection) return
        setPending(next)
        setNotice(null)
        let result
        try {
          result = form.mutate(reviewOps(next), snapshot ? snapshot.revision : undefined)
        } catch {
          setPending(null)
          setNotice('saveFailed')
          return
        }
        Promise.resolve(result).then(
          function (accepted) {
            setPending(null)
            setSnapshot(safeSnapshot(form))
            setNotice(accepted === false ? 'saveFailed' : 'saved')
          },
          function () {
            setPending(null)
            setSnapshot(safeSnapshot(form))
            setNotice('saveFailed')
          },
        )
      }
      const statusText =
        status === 'loading'
          ? t('config.loading')
          : status !== 'ready'
            ? t('config.unavailable')
            : snapshot && snapshot.writable === false
              ? t('config.readonly')
              : ''
      return h(
        'section',
        {
          'data-dsh-tower-review-policy': '',
          role: 'group',
          'aria-labelledby': sectionId + '-title',
          style: {
            display: 'grid',
            gap: '10px',
            padding: '16px',
            border: '1px solid var(--dsw-alias-border-l2)',
            borderRadius: '8px',
            background: 'var(--dsw-alias-bg-module-platform)',
          },
        },
        h('div', { id: sectionId + '-title', role: 'heading', 'aria-level': 2, style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 600 } }, t('config.title')),
        h('p', { id: sectionId + '-intro', style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, t('config.intro')),
        h(
          'div',
          {
            role: 'radiogroup',
            'aria-labelledby': sectionId + '-title',
            'aria-describedby': sectionId + '-intro',
            'aria-busy': pending ? 'true' : undefined,
            style: { display: 'grid', gap: '8px' },
          },
          MODES.map(function (mode) {
            const active = selection === mode
            return h(
              'label',
              {
                key: mode,
                'data-mode': mode,
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'auto 1fr',
                  gap: '8px',
                  alignItems: 'start',
                  padding: '8px',
                  borderRadius: '6px',
                  cursor: writable && !pending ? 'pointer' : 'default',
                  border: active ? '1px solid var(--dsw-alias-label-primary)' : '1px solid var(--dsw-alias-border-l2)',
                },
              },
              h('input', {
                type: 'radio',
                name: 'dsh-tower-review-policy',
                value: mode,
                checked: active,
                disabled: !writable || Boolean(pending),
                'aria-labelledby': sectionId + '-' + mode + '-label',
                'aria-describedby': sectionId + '-' + mode + '-description',
                onChange: function () {
                  choose(mode)
                },
              }),
              h(
                'span',
                { style: { display: 'grid', gap: '2px' } },
                h('span', { id: sectionId + '-' + mode + '-label', style: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } }, t(`config.${mode}.label`)),
                h('span', { id: sectionId + '-' + mode + '-description', style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, t(`config.${mode}.description`)),
              ),
            )
          }),
        ),
        statusText
          ? h('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } }, statusText)
          : null,
        h(
          'p',
          {
            id: sectionId + '-status',
            role: 'status',
            'aria-live': 'polite',
            'aria-atomic': 'true',
            style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', minHeight: '18px' },
          },
          pending ? t('config.saving') : notice ? t(`config.${notice}`) : t('config.current', { mode: t(`config.${selection}.label`) }),
        ),
        restartNeeded
          ? h(
              'p',
              {
                'data-dsh-tower-restart-hint': '',
                id: sectionId + '-restart-hint',
                role: 'note',
                'aria-live': 'polite',
                'aria-atomic': 'true',
                style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' },
              },
              t('config.restartHint'),
            )
          : null,
      )
    }
    // -------------------------------------------------------------------
    // UI diagnostics (read-only test seam; not DOM, not Host state).
    // -------------------------------------------------------------------
    const diagnostics = {
      plugin: 'dsh-tower',
      namespace: NS,
      applied: false,
      uiEnabled: false,
      legacyUi: false,
      slots: [],
      toolviews: [],
      denied: { active: false, keys: [] },
      mode: { known: false, on: null, denied: null },
      errors: [],
    }
    function recordSlot(slot, detail) {
      const duplicate = diagnostics.slots.some(
        (entry) => entry.slot === slot && entry.id === detail.id && entry.key === detail.key,
      )
      if (!duplicate) diagnostics.slots.push(Object.assign({ slot }, detail))
    }
    function guard(where, fn) {
      try {
        return fn()
      } catch (error) {
        diagnostics.errors.push({
          where,
          message: String(error && error.message ? error.message : error),
        })
        return undefined
      }
    }
    // A slot declaration can collapse and later return; its inject callback may
    // therefore run more than once. Guarding the callback body records a failed
    // registration instead of letting the declaration-lifetime effect throw
    // asynchronously into the page.
    function guardedCallback(where, fn) {
      return function () {
        try {
          return fn()
        } catch (error) {
          diagnostics.errors.push({
            where,
            message: String(error && error.message ? error.message : error),
          })
          return function () {}
        }
      }
    }
    function readUiSnapshot(value) {
      if (value === null || typeof value !== 'object') return value
      if (typeof value.get === 'function') {
        try {
          return value.get()
        } catch {
          return undefined
        }
      }
      return value
    }
    function uiEnabledFrom(source) {
      const ui = source && typeof source === 'object' ? source.ui : undefined
      const plain = readUiSnapshot(ui)
      return !(plain && typeof plain === 'object' && plain.enabled === false)
    }
    // A legacy separate UI bundle registers the module id `dsh-tower-ui`; when
    // present next to 3.0, the root entry ignores its own duplicate UI surfaces
    // so only one registration set exists until the legacy row is removed.
    function detectLegacyUi(canLoadModule) {
      if (typeof window !== 'undefined') {
        const existing = window[DIAG_KEY]
        if (existing && existing.plugin === 'dsh-tower-ui') return true
      }
      if (!canLoadModule) return false
      try {
        return require('dsh-tower-ui') !== undefined
      } catch {
        return false
      }
    }
    return {
      inject: ['slots', 'locale'],
      async apply(ctx, config) {
        diagnostics.applied = true
        const legacy = detectLegacyUi(typeof require.async === 'function')
        diagnostics.legacyUi = legacy
        if (typeof window !== 'undefined') window[DIAG_KEY] = diagnostics
        let forms
        try {
          forms = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
        } catch {
          forms = undefined
        }
        const configForm = forms && typeof forms.get === 'function' ? forms.get(HOST_ENTRY) : undefined
        function desiredUi() {
          if (legacy) return false
          if (uiEnabledFrom(config) === false) return false
          if (!config || config.ui === undefined) {
            const snap = safeSnapshot(configForm)
            if (snap && snap.status === 'ready' && snap.value && snap.value.ui !== undefined) {
              return uiEnabledFrom(snap.value)
            }
          }
          return true
        }
        // The core review-policy settings section is host code: it registers
        // for every config, including `ui.enabled:false`.
        ctx.slots.inject('plugins.bundle.config', function () {
          return ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: 'dsh-tower',
              locale: NS,
              inject: function () {
                let form
                try {
                  form = configForm
                } catch {
                  form = undefined
                }
                return { form }
              },
            },
            ReviewPolicySection,
          )
        })
        // UI lifecycle: loads package-local chunks once, registers all Tower UI
        // surfaces while enabled, and disposes every registration when false.
        let disposed = false
        let activeUi = null
        let currentDisposers = null
        let chunksPromise = null
        let uiDictionaries = null
        let localeDispose = null
        let localeWithUi = null
        let generation = 0
        let starting = null
        function registerLocale(includeUi) {
          const useUi = includeUi === true && uiDictionaries !== null
          if (localeWithUi === useUi && localeDispose) return
          if (localeDispose) {
            try {
              localeDispose()
            } catch {
              /* already disposed */
            }
            localeDispose = null
          }
          localeWithUi = useUi
          const en = useUi ? Object.assign({}, EN, uiDictionaries.en) : EN
          const zh = useUi ? Object.assign({}, ZH, uiDictionaries.zh) : ZH
          const dispose = ctx.effect(function () {
            return ctx.locale.register(NS, { en, zh })
          }, useUi ? 'dsh-tower: dictionaries' : 'dsh-tower: review policy dictionaries')
          localeDispose = typeof dispose === 'function' ? dispose : function () {}
        }
        function keep(dispose) {
          if (typeof dispose === 'function' && currentDisposers) currentDisposers.push(dispose)
          return dispose
        }
        function loadChunks() {
          if (!chunksPromise) {
            chunksPromise = Promise.all(SURFACE_CHUNKS.map(function (file) {
              return require.async(file)
            })).catch(function (error) {
              chunksPromise = null
              throw error
            })
          }
          return chunksPromise
        }
        function resetUiDiagnostics() {
          diagnostics.slots.length = 0
          diagnostics.toolviews.length = 0
          diagnostics.denied = { active: false, keys: [] }
          diagnostics.mode = { known: false, on: null, denied: null }
        }
        function stopUi() {
          generation += 1
          const disposers = activeUi
          activeUi = null
          currentDisposers = null
          if (disposers) {
            for (const dispose of disposers.slice().reverse()) {
              try {
                dispose()
              } catch (error) {
                diagnostics.errors.push({
                  where: 'ui-dispose',
                  message: String(error && error.message ? error.message : error),
                })
              }
            }
            disposers.length = 0
          }
          resetUiDiagnostics()
          if (localeWithUi === true) registerLocale(false)
        }
        async function activateUi() {
          const startedAt = generation
          const loaded = await loadChunks()
          if (disposed || legacy || generation !== startedAt || desiredUi() !== true) return false
          const [
            locales,
            styles,
            helpersModule,
            cardsModule,
            toolviewModule,
            deniedModule,
            modeModule,
            dockModule,
            overlayModule,
            sectionModule,
          ] = loaded
          const { translate, toolLabel, seatT, EN: uiEN, ZH: uiZH } = locales
          const { ST, dotStyle, STRIP_CLASS } = styles
          const helpers = helpersModule.createHelpers(translate)
          const mode = modeModule.createModeStore(diagnostics, helpers)
          const primitives = guard('primitives', function () {
            const namespace = require('@deepseek-ai/dsh-client-ui-primitives')
            if (!namespace || !namespace.DisclosureRow) {
              throw new Error('the client module table has no DisclosureRow')
            }
            return namespace
          })
          const env = { React, h, translate, toolLabel, seatT, ST, dotStyle, STRIP_CLASS, helpers, mode }
          if (primitives !== undefined) env.primitives = primitives
          env.modeModelFromLegacy = modeModule.modeModelFromLegacy
          env.cards = cardsModule.createCards(env)
          const overlay = overlayModule.createOverlay(env)
          let dismissTimer = null
          function publishNotice(notice) {
            if (!helpers.isPlainObject(notice)) return
            overlay.setNotice(Object.assign({}, notice, { seq: Date.now() }))
            if (dismissTimer !== null) clearTimeout(dismissTimer)
            dismissTimer = setTimeout(function () {
              dismissTimer = null
              overlay.setNotice(null)
            }, NOTICE_MS)
          }
          env.notice = { source: overlay.source, publish: publishNotice }
          const toolview = env.primitives !== undefined ? toolviewModule.createToolview(env) : null
          const denied = deniedModule.createDenied(env)
          const dock = dockModule.createDock(env)
          env.section = env.primitives !== undefined ? sectionModule.createTowerSection(env, ctx) : null
          const labelT = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : null
          const disposers = []
          activeUi = disposers
          currentDisposers = disposers
          resetUiDiagnostics()
          uiDictionaries = { en: uiEN, zh: uiZH }
          registerLocale(true)
          guard('timer', function () {
            return keep(ctx.effect(
              function () {
                return function () {
                  if (dismissTimer !== null) {
                    clearTimeout(dismissTimer)
                    dismissTimer = null
                  }
                }
              },
              'dsh-tower: status strip timer',
            ))
          })
          // 1. Keyed per-tool cards. A missing primitives word leaves these
          //    registrations out entirely: the host renders its native row.
          if (env.primitives !== undefined) {
            for (const tool of helpers.TOOL_NAMES) {
              guard('toolview:' + tool, function () {
                return keep(ctx.slots.inject(
                  'tool.call.toolview',
                  guardedCallback('toolview:' + tool, function () {
                    const dispose = ctx.slots.register(
                      { name: 'tool.call.toolview', key: tool, locale: NS },
                      toolview.TowerToolCard,
                    )
                    if (!diagnostics.toolviews.includes(tool)) diagnostics.toolviews.push(tool)
                    recordSlot('tool.call.toolview', { key: tool })
                    return dispose
                  }),
                ))
              })
            }
          }
          // 2. Composer dock: hint until this conversation has a Tower result.
          guard('dock', function () {
            return keep(ctx.slots.inject(
              'conversation.composer.dock',
              guardedCallback('dock', function () {
                const dispose = ctx.slots.register(
                  { name: 'conversation.composer.dock', id: 'tower-hint', order: 6, locale: NS },
                  dock.TowerDock,
                )
                recordSlot('conversation.composer.dock', { id: 'tower-hint', order: 6 })
                return dispose
              }),
            ))
          })
          // 3. Shell overlay: transient start/result strip, pointer-transparent.
          guard('overlay', function () {
            return keep(ctx.slots.inject(
              'shell.overlay',
              guardedCallback('overlay', function () {
                const dispose = ctx.slots.register(
                  {
                    name: 'shell.overlay',
                    id: 'tower-status-strip',
                    order: 20,
                    locale: NS,
                    inject: function () {
                      return { hooks: { towerNotice: overlay.source } }
                    },
                  },
                  overlay.TowerStatusStrip,
                )
                recordSlot('shell.overlay', { id: 'tower-status-strip', order: 20 })
                return dispose
              }),
            ))
          })
          // 4. Mode-aware denied-tool rows (#12).
          guard('denied-toolviews', function () {
            return keep(ctx.slots.inject(
              'tool.call.toolview',
              guardedCallback('denied-toolviews', function () {
                if (env.primitives === undefined) return undefined
                const deniedDisposers = new Map()
                let currentKey = null
                const reconcile = function () {
                  const currentMode = mode.modeSnapshot()
                  const active = currentMode.known === true && currentMode.on === true
                  const names = active ? denied.deniedNames(currentMode.denied) : []
                  const nextKey = names.join('\n')
                  if (nextKey === currentKey) return
                  currentKey = nextKey
                  for (const name of Array.from(deniedDisposers.keys())) {
                    if (names.includes(name)) continue
                    const dispose = deniedDisposers.get(name)
                    deniedDisposers.delete(name)
                    try {
                      if (typeof dispose === 'function') dispose()
                    } catch (error) {
                      diagnostics.errors.push({
                        where: 'denied-toolview-dispose:' + name,
                        message: String(error && error.message ? error.message : error),
                      })
                    }
                  }
                  for (const name of names) {
                    if (deniedDisposers.has(name)) continue
                    try {
                      deniedDisposers.set(
                        name,
                        ctx.slots.register(
                          { name: 'tool.call.toolview', key: name, priority: DENIED_PRIORITY, locale: NS },
                          denied.DeniedToolRow,
                        ),
                      )
                    } catch (error) {
                      diagnostics.errors.push({
                        where: 'denied-toolview:' + name,
                        message: String(error && error.message ? error.message : error),
                      })
                    }
                  }
                  diagnostics.denied = { active, keys: names.slice() }
                  recordSlot('tool.call.toolview', { denied: names.slice(), priority: DENIED_PRIORITY })
                }
                const unsubscribe = mode.subscribeMode(reconcile)
                reconcile()
                return function () {
                  try {
                    unsubscribe()
                  } catch {
                    /* already disposed */
                  }
                  for (const dispose of Array.from(deniedDisposers.values())) {
                    try {
                      if (typeof dispose === 'function') dispose()
                    } catch {
                      /* registration already gone */
                    }
                  }
                  deniedDisposers.clear()
                  currentKey = null
                }
              }),
            ))
          })
          // 5. Native session-panel Tower section (#269, ADR 0022).
          if (env.section !== null) {
            guard('session-panel-section', function () {
              return keep(ctx.slots.inject(
                'conversation.session.panel.section',
                guardedCallback('session-panel-section', function () {
                  const dispose = ctx.slots.register(
                    {
                      name: 'conversation.session.panel.section',
                      id: 'tower',
                      order: 150,
                      label: function () { return translate(labelT, 'section.title') },
                      locale: NS,
                    },
                    env.section.TowerSection,
                  )
                  recordSlot('conversation.session.panel.section', { id: 'tower', order: 150 })
                  return dispose
                }),
              ))
            })
            guard('session-panel-section-actions', function () {
              return keep(ctx.slots.inject(
                'conversation.session.panel.section.actions',
                guardedCallback('session-panel-section-actions', function () {
                  const dispose = ctx.slots.register(
                    { name: 'conversation.session.panel.section.actions', key: 'tower', locale: NS },
                    env.section.TowerSectionActions,
                  )
                  recordSlot('conversation.session.panel.section.actions', { key: 'tower' })
                  return dispose
                }),
              ))
            })
          }
          currentDisposers = null
          return true
        }
        async function updateUi() {
          if (disposed) return
          const want = desiredUi()
          diagnostics.uiEnabled = want
          if (!want) {
            stopUi()
            return
          }
          if (activeUi || starting) return
          if (typeof require.async !== 'function') {
            diagnostics.errors.push({
              where: 'ui',
              message: 'dsh-tower: UI requires the DSH client module system (require.async)',
            })
            return
          }
          starting = activateUi()
          try {
            await starting
          } catch (error) {
            diagnostics.errors.push({
              where: 'ui',
              message: String(error && error.message ? error.message : error),
            })
          } finally {
            starting = null
          }
        }
        // Register the core dictionaries first (synchronously), so the settings
        // form works even before the optional UI chunks resolve.
        registerLocale(false)
        diagnostics.uiEnabled = !legacy && desiredUi() === true
        if (diagnostics.uiEnabled) {
          if (typeof require.async !== 'function') {
            diagnostics.errors.push({
              where: 'ui',
              message: 'dsh-tower: UI requires the DSH client module system (require.async)',
            })
          } else {
            starting = activateUi()
            try {
              await starting
              diagnostics.uiEnabled = activeUi !== null
            } finally {
              starting = null
            }
          }
        }
        const uiRef = config && typeof config === 'object' ? config.ui : undefined
        if (uiRef && typeof uiRef.subscribe === 'function') {
          const unsubscribe = uiRef.subscribe(function () {
            void updateUi()
          })
          ctx.effect(function () {
            return function () {
              disposed = true
              if (typeof unsubscribe === 'function') unsubscribe()
              stopUi()
            }
          }, 'dsh-tower: ui.enabled subscription')
        }
      },
    }
  },
})
