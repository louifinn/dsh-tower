// dsh-tower-ui 0.2.2 — the inline body styles plus the injected control CSS.
//
// Theme references are restricted to `--dsw-alias-*` tokens plus the native
// surface/focus tokens the host itself uses. Chunk (#71).
window.__ModuleLoader__.load({
  id: 'dsh-tower-ui',
  chunk: 'client.styles.js',
  factory() {
    const TONE = {
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      none: 'var(--dsw-alias-label-tertiary)',
    }
    // #197: the composer dock row is the native `StatsPills` pill. The installed
    // shell's `StatsPills.module.css` is a borderless, transparent inline-flex
    // pill: `font: inherit` from the appearance-scaled anchor type, a 20px line
    // box, 6px gap, 1px 8px padding and `--dsw-radius-sm` (reserved for a hover
    // surface the native pill only gets when it is a button). The type
    // expressions are the native anchor's, not local px values.
    const dockPill = {
      boxSizing: 'border-box',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      maxWidth: '100%',
      minWidth: 0,
      padding: '1px 8px',
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm)',
      background: '0 0',
      color: 'var(--dsw-alias-label-tertiary)',
      font: 'inherit',
      fontVariantNumeric: 'tabular-nums',
      fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
      lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
      whiteSpace: 'nowrap',
    }
    const ST = {
      // Native row summary geometry: the 2px caption dot between the title and
      // a one-line ellipsized summary whose type scales with the appearance
      // text-size setting (the live variables the native `ToolRow.module.css`
      // uses), so the row stays pixel-identical at any content font size.
      sep: {
        flex: 'none',
        width: '2px',
        height: '2px',
        margin: '0 8px',
        borderRadius: '1px',
        background: 'var(--dsw-alias-label-caption)',
      },
      summary: {
        flex: 'auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
      },
      // The mode-blocked row summary keeps the native row geometry and takes
      // the state text tokens the host uses for warning/error captions.
      summaryWarn: { color: 'var(--dsw-alias-state-warn-label)' },
      summaryError: { color: 'var(--dsw-alias-state-error-primary)' },
      // Expanded body: the native generic tool-result surface, token for token
      // from the host `ToolRow.module.css` (`bodyWrap`/`ioCard`/`ioSection`/
      // `ioLabel`/`ioText`/`ioDivider`). The open card must look like the row
      // the host renders for a generic tool result: the border, code-block
      // background and `font` shorthand are what give it the native surface and
      // type scale. Never pin a px font size or a hex/rgb colour here — the
      // `font` shorthand and the `--dsw-*` tokens follow the appearance
      // text-size setting and the light/dark theme.
      bodyWrap: { display: 'flex', flexDirection: 'column' },
      ioCard: {
        border: '.5px solid var(--dsw-alias-border-l1)',
        borderRadius: 'var(--dsw-radius-lg)',
        background: 'var(--dsw-alias-markdown-code-block)',
        font: 'var(--dsw-font-markdown-code-block-small)',
        flexDirection: 'column',
        margin: '4px 0 4px 4px',
        display: 'flex',
      },
      ioSection: {
        gridTemplateColumns: 'max-content 1fr',
        alignItems: 'baseline',
        columnGap: '14px',
        maxHeight: '150px',
        padding: '12px 16px',
        display: 'grid',
        overflowY: 'auto',
      },
      ioLabel: { color: 'var(--dsw-alias-label-caption)', alignSelf: 'start', position: 'sticky', top: 0 },
      ioText: {
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        overflowWrap: 'anywhere',
        minWidth: 0,
        color: 'var(--dsw-alias-label-secondary)',
      },
      ioTextError: { color: 'var(--dsw-alias-state-error-primary)' },
      ioDivider: { background: 'var(--dsw-alias-border-l2)', flex: 'none', height: '.5px' },
      // #195: the expanded body is one native-like scroll region (the host
      // `bodyScroll` cap) instead of a fixed row count, so a card with more
      // curated rows than fit is still complete.
      bodyScroll: { maxHeight: '260px', overflowY: 'auto' },
      // #195: an image result keeps the native image block sizing; the loader is
      // only consulted for a result that actually declares image content.
      imageBody: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 16px', minWidth: 0 },
      image: { maxWidth: '100%', maxHeight: '240px', display: 'block', objectFit: 'contain' },
      imageMeta: { color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' },
      dim: {
        color: 'var(--dsw-alias-label-tertiary)',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      rowError: { color: 'var(--dsw-alias-state-error-primary)' },
      // A non-interactive status stays a plain label (dot + text): the hint,
      // the summary and the mode chip share the native pill geometry and never
      // render a border, a fill or a hover treatment.
      hint: Object.assign({}, dockPill, { userSelect: 'none' }),
      dock: dockPill,
      dockTool: { color: 'var(--dsw-alias-label-secondary)', flex: 'none' },
      dockText: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      // #196: the shell.overlay strip is the native toast surface: top-center
      // at the native 40px offset (never over the composer), the toast
      // radius/background/label/shadow tokens, the native 14px/22px type and
      // the native `min(640px, 100vw - 48px)` width. The shell overlay layer
      // already owns the stacking order, so this surface declares no z-index.
      stripWrap: {
        position: 'fixed',
        top: '40px',
        left: '50%',
        transform: 'translateX(-50%)',
        width: 'max-content',
        maxWidth: 'min(640px, calc(100vw - 48px))',
        pointerEvents: 'none',
      },
      stripCard: {
        pointerEvents: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        maxWidth: '100%',
        minWidth: 0,
        padding: '12px 16px',
        border: 'none',
        borderRadius: 'var(--dsw-radius-lg)',
        background: 'var(--dsw-alias-toast-bg)',
        color: 'var(--dsw-alias-toast-label)',
        fontSize: '14px',
        lineHeight: '22px',
        boxShadow: 'var(--dsw-shadow-lv3)',
        overflow: 'hidden',
      },
      stripText: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      modeChip: Object.assign({}, dockPill, { userSelect: 'none' }),
      modeChipLabel: { color: 'var(--dsw-alias-label-primary)' },
      modeChipOn: { color: 'var(--dsw-alias-state-success-primary)' },
    }
    function dotStyle(tone) {
      return {
        width: '6px',
        height: '6px',
        flex: 'none',
        borderRadius: '999px',
        background: TONE[tone] || TONE.none,
      }
    }

    // #196/#254/#255: the native bundles inject their module CSS from the chunk
    // factory — a tagged <style> created at materialization, idempotent by
    // `data-plugin-css` and owned by the loader's style registry. The Module
    // Loader has no `styles` service for factory bundles (that closure is only
    // passed to dynamic cordis packages), so the factory is the native
    // injection point. Without a document (SSR/tests) both stylesheets are
    // inert: the inline layout still renders and the motion and control states
    // are enhancements, not requirements.
    function injectStyle(id, css) {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(id) + ']') !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-tower-ui'
      tag.dataset.pluginCss = id
      tag.textContent = css
      document.head.appendChild(tag)
    }
    const STRIP_CLASS = 'dsh-tower-status-strip'
    const STRIP_CSS_ID = 'dsh-tower-ui/status-strip.css'
    // Native toast motion: a 160ms rise, then the hold-then-fade exit. Under
    // `prefers-reduced-motion: reduce` the entry and its translate are dropped
    // (the native rule keeps only the opacity fade).
    const STRIP_CSS = [
      '.' + STRIP_CLASS + '{animation:dsh-tower-strip-in .16s ease-out,dsh-tower-strip-fade 1s ease var(--dsh-toast-hold, 3s) forwards}',
      '@keyframes dsh-tower-strip-in{0%{opacity:0;transform:translate(-50%,-6px)}to{opacity:1;transform:translate(-50%)}}',
      '@keyframes dsh-tower-strip-fade{to{opacity:0;visibility:hidden}}',
      '@media (prefers-reduced-motion: reduce){.' + STRIP_CLASS + '{animation:dsh-tower-strip-fade 1s ease var(--dsh-toast-hold, 3s) forwards}}',
    ].join('\n')
    // #254/#255: the expanded card's interactive controls are the one place the
    // inline table cannot reach — hover, :focus-visible and the hover:none
    // media query are states, not declarations. The selectors are scoped to the
    // wrapper the toolview already renders (`data-tower-toolview`) and to the
    // data attributes the two controls already carry, so the reveal cannot
    // drift from the rendered tree (a test pins both sides). The pill copies
    // the native `ToolRow.module.css` `.inspectButton` rules; the file target
    // copies the native `.fileLink`/`.path` affordances, correcting the two
    // drifted metrics (thickness 1px, offset 3px).
    const TOOL_CARD_CSS_ID = 'dsh-tower-ui/tool-card.css'
    const TOOL_CARD_INSPECT = '[data-tower-toolview] [data-tower-inspect]'
    const TOOL_CARD_HOVER = '[data-tower-toolview]:hover [data-tower-inspect]'
    const TOOL_CARD_FILE = '[data-tower-toolview] [data-tower-file]'
    const TOOL_CARD_CSS = [
      TOOL_CARD_INSPECT + '{display:inline-flex;align-self:flex-start;align-items:center;gap:4px;margin:4px 0 2px 4px;padding:2px 8px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:999px;corner-shape:round;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;cursor:pointer;opacity:0;transition:opacity 100ms ease}',
      TOOL_CARD_INSPECT + ':focus-visible{opacity:1}',
      '@media (hover: hover){' + TOOL_CARD_HOVER + '{opacity:1}}',
      '@media (hover: hover){' + TOOL_CARD_INSPECT + ':hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary)}}',
      '@media (hover: none){' + TOOL_CARD_INSPECT + '{opacity:1}}',
      TOOL_CARD_FILE + '{padding:0;border:none;background:none;font:inherit;text-align:left;color:var(--dsw-alias-label-secondary);cursor:pointer;min-width:0;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;text-decoration:underline dotted;text-decoration-color:currentColor;text-decoration-thickness:1px;text-underline-offset:3px}',
      '@media (hover: hover){' + TOOL_CARD_FILE + ':hover{color:var(--dsw-alias-label-primary);text-decoration:underline}}',
      TOOL_CARD_FILE + ':focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:3px}',
    ].join('\n')
    injectStyle(STRIP_CSS_ID, STRIP_CSS)
    injectStyle(TOOL_CARD_CSS_ID, TOOL_CARD_CSS)

    return { TONE, ST, dotStyle, STRIP_CLASS, STRIP_CSS, STRIP_CSS_ID, TOOL_CARD_CSS, TOOL_CARD_CSS_ID }
  },
})
