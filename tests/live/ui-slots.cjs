// Opt-in live check for the root dsh-tower Web Client entry and its internal
// UI chunks (shipped in the main package since 3.0.0, #276).
//
// Read-only: this script never installs anything and never opens the live
// desktop profile. Point DSH_TEST_URL at an isolated DSH Web server that you
// booted yourself (see tests/README.md, "Real Web runtime"), for example:
//
//   dsh --profile towertest --from-default-profile web --dump-config
//   dsh plugin --profile towertest add <repo-root>
//   dsh --profile towertest --port 59001 --no-open
//   $env:DSH_LIVE='1'
//   $env:DSH_HOME=(New-Item -ItemType Directory "$env:TEMP\dsh-live").FullName
//   $env:DSH_TEST_URL='http://127.0.0.1:59001/?token=<token printed at boot>'
//   node tests/live/run.cjs --script ui-slots
//
// Optional environment:
//   DSH_TEST_CHROME     force a browser executable (Playwright browser by default)
//   DSH_TEST_EXPECT_HINT=1
//                       require the bundle to be installed: fail when the
//                       bundle's dock entry (static hint, latest summary, or
//                       the Tower-mode chip) or the
//                       `window.__TOWER_UI_DIAG__` registration report is
//                       missing. Without it the script still passes on an
//                       empty dock (bundle not installed).
//   DSH_TEST_EXPECT_MODE=1
//                       fail when the session-bound `/tower` bind step did not
//                       produce the history-derived `Tower · on` dock chip
//                       (#11). Otherwise a missing chip is only a warning,
//                       because the bind step is best-effort across DSH UIs.
//
// When the bundle is installed, the client module exposes a read-only
// diagnostic object (window.__TOWER_UI_DIAG__) naming every slot registration
// it applied; this script asserts the toolview keys, dock id and overlay id.
// The expected toolview keys are derived from the bundle's own `TOOL_NAMES`
// literal in client.helpers.js (#F85) instead of a second hardcoded list, so
// this check cannot fall behind a bundle that adds or removes a key;
// tests/ui-bundle.test.mjs requires the derivation and proves the mismatch
// path reddens when the bundle and the expectation drift.
// The script binds a fresh session with a bare `/tower` host command when one
// is available; once bound and the bundle is installed, the history-derived
// Tower-mode chip (`Tower · on`, #11) must be rendered in the dock.
//
// The script prints SKIP and exits 0 when DSH_TEST_URL is missing. A missing
// Playwright install prints the two setup commands and exits 2. It always
// requires the isolated live environment first (#47), so run it through
// `node tests/live/run.cjs --script ui-slots` with DSH_LIVE=1 and a temp DSH_HOME.
//
// Artifacts (gitignored): tests/live/ui-slots.png and tests/live/ui-slots.log.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const BUNDLE_DIR = path.resolve(__dirname, '..', '..')

/**
 * Read the one authoritative key table — `TOOL_NAMES` in the bundle's
 * client.helpers.js — and return the keys sorted the way the comparison below
 * sorts the keys reported by the loaded client. The live script is CommonJS and
 * cannot import the browser chunk, so it parses the literal; the shape is
 * strict (a plain array of single-quoted strings) and anything else throws
 * loudly rather than silently comparing against a wrong list (#F85).
 */
function readBundleToolNames(dir) {
  const bundleDir = dir || BUNDLE_DIR
  const source = fs.readFileSync(path.join(bundleDir, 'client.helpers.js'), 'utf8')
  const match = /const\s+TOOL_NAMES\s*=\s*\[([\s\S]*?)\]/.exec(source)
  if (!match) throw new Error('client.helpers.js must declare const TOOL_NAMES = [...]')
  const body = match[1]
  // The array must be data only: single-quoted strings, commas and whitespace.
  // Anything else (an expression, a comment, a template) is rejected so this
  // parser cannot silently pick up a computed or partial key table.
  const remainder = body.replace(/'[^'\n]+'/g, '').replace(/[\s,]/g, '')
  if (remainder !== '') {
    throw new Error(`TOOL_NAMES must be a plain array of single-quoted strings (unexpected ${JSON.stringify(remainder.slice(0, 40))})`)
  }
  const names = Array.from(body.matchAll(/'([^'\n]+)'/g), (entry) => entry[1]).sort()
  if (names.length === 0) throw new Error('TOOL_NAMES must not be empty')
  if (new Set(names).size !== names.length) throw new Error('TOOL_NAMES must not repeat a key')
  for (const name of names) {
    if (!/^tower_[a-z][a-z0-9_]*$/.test(name)) throw new Error(`TOOL_NAMES holds an unexpected key ${JSON.stringify(name)}`)
  }
  return names
}

// Keys root client.js registers with the Chat tool-call tree, derived from
// the bundle instead of duplicated here. tests/ui-bundle.test.mjs compares this
// list with the keys the loaded client actually registers.
const EXPECTED_TOOLVIEWS = readBundleToolNames()

/**
 * Compare the derived expectation with the toolview keys reported by the loaded
 * client. Returns null on a match and a failure line on drift; the offline test
 * calls this same function with a mutated copy of the bundle to prove the live
 * check reddens (#F85).
 */
function toolviewMismatch(expected, actual) {
  const left = Array.isArray(expected) ? [...expected].sort() : []
  const right = Array.isArray(actual) ? [...actual].sort() : []
  if (JSON.stringify(left) === JSON.stringify(right)) return null
  const missing = left.filter((name) => !right.includes(name))
  const extra = right.filter((name) => !left.includes(name))
  const detail = []
  if (missing.length > 0) detail.push(`expected but not registered: ${JSON.stringify(missing)}`)
  if (extra.length > 0) detail.push(`registered but not expected: ${JSON.stringify(extra)}`)
  const suffix = detail.length > 0 ? ` (${detail.join('; ')})` : ''
  return `dsh-tower toolview keys mismatch: expected ${JSON.stringify(left)}, got ${JSON.stringify(right)}${suffix}`
}

const OUT = __dirname
const LOG = path.join(OUT, 'ui-slots.log')
const URL = process.env.DSH_TEST_URL
const EXPECT_HINT = process.env.DSH_TEST_EXPECT_HINT === '1'
const EXPECT_MODE = process.env.DSH_TEST_EXPECT_MODE === '1'

function skip(reason) {
  console.log(`SKIP ui-slots: ${reason}`)
  process.exit(0)
}

const log = (message) => {
  const line = `[${new Date().toISOString()}] ${message}`
  fs.appendFileSync(LOG, `${line}\n`)
  console.log(line)
}

// Console noise that is unrelated to the slot registration: an isolated
// throwaway server may log asset/stream aborts while a turn is idle.
const BENIGN_CONSOLE = [/favicon/i, /ResizeObserver loop/i, /net::ERR_ABORTED/i]

async function main() {
  // Requiring the shared environment is the opt-in guard (#47); keeping it
  // inside main() lets the offline test require this file for its derivation
  // without DSH_LIVE/DSH_HOME set or a live server.
  const env = require('./_env.cjs')
  env.announce()

  if (!URL) skip('set DSH_TEST_URL to the isolated test server URL printed at boot')

  const { chromium } = require('./resolve-playwright.cjs').loadOrExit().playwright

  fs.writeFileSync(LOG, '')
  log('launch')
  let browser
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.DSH_TEST_CHROME,
    })
  } catch (error) {
    // Missing browser binaries are an environment gap, not a bundle failure:
    // keep the offline/opt-in contract and skip cleanly.
    skip(
      `cannot launch a browser (${String(error && error.message ? error.message : error).split('\n')[0]}); ` +
        'install Playwright browsers or set DSH_TEST_CHROME',
    )
  }
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.setDefaultTimeout(15000)

  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (error) => {
    pageErrors.push(error.message)
    log(`pageerror: ${error.message}`)
  })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (BENIGN_CONSOLE.some((pattern) => pattern.test(text))) return
    consoleErrors.push(text)
    log(`console:error: ${text}`)
  })

  log(`goto ${URL}`)
  await page.goto(URL, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(5000)
  await page.screenshot({ path: path.join(OUT, 'ui-slots.png') })
  log('screenshot:ui-slots.png')

  // A first-run preview notice is a modal with a 继续 button; dismiss it.
  const continueButton = page.getByRole('button', { name: '继续', exact: true })
  if (await continueButton.count()) {
    log('dismiss-notice')
    await continueButton.first().click({ timeout: 10000 })
    await page.waitForTimeout(800)
  }

  // The dock only renders for an active composer (variant=composer plus a
  // bound Session), so open a fresh Session in this throwaway profile.
  const newSession = page.getByText('新会话', { exact: true }).first()
  if (await newSession.count()) {
    log('new-session')
    await newSession.click({ timeout: 15000 })
    await page.waitForTimeout(2500)
    await page.screenshot({ path: path.join(OUT, 'ui-slots-dock.png') })
    log('screenshot:ui-slots-dock.png')
  } else {
    log('new-session:not-found (continuing with the current view)')
  }

  // On DSH 0.2.1-rc.2 a brand-new Session mounts the hero composer and the
  // session-scoped dock outlet stays hidden until a session-bound conversation
  // exists. Bind one with a host-handled command (no model turn) before probing
  // the dock; the bundle's own registration report does not depend on this.
  // The bare `/tower` command also turns Tower mode on (host semantics), which
  // is the live signal for the history-derived `Tower · on` chip (#11).
  let sessionBound = false
  try {
    const composer = page.locator('div[role="textbox"][contenteditable="true"]').first()
    await composer.waitFor({ state: 'visible', timeout: 10000 })
    await composer.click({ timeout: 10000 })
    await composer.pressSequentially('/tower', { delay: 20 })
    await page.waitForTimeout(400)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(3000)
    await page.waitForFunction(() => {
      const nodes = [...document.querySelectorAll('[data-composer-dock]')]
      return nodes.some((node) => {
        const rect = node.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    }, { timeout: 8000 })
    sessionBound = true
    log('session-bound-by-command')
    await page.screenshot({ path: path.join(OUT, 'ui-slots-bound.png') })
    log('screenshot:ui-slots-bound.png')
  } catch (error) {
    log(`session-bind:not-confirmed (${String(error && error.message ? error.message : error).split('\n')[0]})`)
  }

  // `conversation.composer.dock` hosts a session-scoped list slot; the
  // ui-conversation Client renders its outlet as div[data-composer-dock].
  const dock = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-composer-dock]')]
    const visible = nodes.filter((node) => {
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
    return {
      count: nodes.length,
      visible: visible.length,
      text: nodes.map((node) => node.innerText.trim()).join('\n'),
      childCounts: nodes.map((node) => node.childElementCount),
    }
  })
  log(`dock: ${JSON.stringify(dock)}`)

  const hintRendered = dock.text.includes('/tower')
  log(`hint:/tower rendered=${hintRendered}`)

  // The bundle exposes a read-only registration report (not DOM, not Host
  // state). Present means the Client half applied; absent means the bundle is
  // not installed in this isolated profile.
  const ui = await page.evaluate(() => {
    let diag = null
    try {
      diag = window.__TOWER_UI_DIAG__ ? JSON.parse(JSON.stringify(window.__TOWER_UI_DIAG__)) : null
    } catch (error) {
      diag = { errors: [{ where: 'read-diagnostics', message: String(error) }] }
    }
    return {
      diag,
      dockHints: document.querySelectorAll('[data-tower-ui="dock-hint"]').length,
      dockSummaries: document.querySelectorAll('[data-tower-ui="dock"]').length,
      dockModes: document.querySelectorAll('[data-tower-ui="dock-mode"]').length,
      dockModesOn: document.querySelectorAll('[data-tower-ui="dock-mode"][data-tower-mode="on"]').length,
      deniedRows: document.querySelectorAll('[data-tower-denied-view]').length,
      statusStrips: document.querySelectorAll('[data-tower-ui="status-strip"]').length,
      toolviewCards: document.querySelectorAll('[data-tower-toolview]').length,
    }
  })
  log(`ui: ${JSON.stringify(ui)}`)

  await browser.close()
  log('closed')

  console.log('')
  console.log('Manual dsh-tower install/remove (isolated profile ONLY; never the desktop profile):')
  console.log('  install:')
  console.log('    dsh --profile towertest --from-default-profile web --dump-config')
  console.log('    dsh plugin --profile towertest add <absolute path to this repo>')
  console.log('    dsh --profile towertest --port 59001 --no-open   # note the tokenized URL')
  console.log('    $env:DSH_TEST_URL=\'http://127.0.0.1:59001/?token=<token>\'')
  console.log('    $env:DSH_TEST_EXPECT_HINT=\'1\'; node tests/live/ui-slots.cjs')
  console.log('    # From a session in that profile, plugin_manager({action:"install_bundle",')
  console.log('    # target:"<absolute path to this repo>"}) performs the same add + enable;')
  console.log('    # since 3.0.0 the one dsh-tower client entry ships the Tower UI.')
  console.log('  remove:')
  console.log('    dsh plugin --profile towertest remove dsh-tower')
  console.log('    dsh plugin --profile towertest remove dsh-tower' + '-ui   # remove any legacy separate UI package')
  console.log('    # or remove the throwaway profile entirely:')
  console.log('    Remove-Item -Recurse -Force "$env:USERPROFILE\\.dsh\\profiles\\towertest"')
  console.log('')

  const failures = []
  if (pageErrors.length > 0) failures.push(`${pageErrors.length} page error(s)`)
  if (consoleErrors.length > 0) failures.push(`${consoleErrors.length} console error(s)`)
  if (dock.count === 0) failures.push('no [data-composer-dock] outlet in the page')
  if (dock.count > 0 && EXPECT_HINT && dock.visible === 0) failures.push('composer dock outlet is not visible')

  const dockEntryRendered = ui.dockHints + ui.dockSummaries + ui.dockModes > 0

  // Full registration assertions only when the bundle actually loaded.
  if (ui.diag === null) {
    if (EXPECT_HINT) {
      failures.push('Tower UI client module did not load (window.__TOWER_UI_DIAG__ missing)')
    }
  } else {
    log('dsh-tower:diagnostics-present')
    if (ui.diag.applied !== true) failures.push('dsh-tower diagnostics: apply() did not run')
    if (Array.isArray(ui.diag.errors) && ui.diag.errors.length > 0) {
      failures.push(`dsh-tower registration error(s): ${JSON.stringify(ui.diag.errors).slice(0, 400)}`)
    }
    const toolviews = Array.isArray(ui.diag.toolviews) ? [...ui.diag.toolviews].sort() : []
    const mismatch = toolviewMismatch(EXPECTED_TOOLVIEWS, toolviews)
    if (mismatch !== null) failures.push(mismatch)
    const slots = Array.isArray(ui.diag.slots) ? ui.diag.slots : []
    for (const required of ['tool.call.toolview', 'conversation.composer.dock', 'shell.overlay']) {
      if (!slots.some((entry) => entry && entry.slot === required)) {
        failures.push(`dsh-tower missing ${required} registration`)
      }
    }
    if (!dockEntryRendered) failures.push('dsh-tower dock entry did not render')
    if (ui.dockHints > 0) log('dsh-tower:dock-hint-rendered')
    if (ui.dockSummaries > 0) log('dsh-tower:dock-summary-rendered (conversation already has a Tower tool result)')
    if (ui.dockModes > 0) log(`dsh-tower:mode-chip-rendered modeOn=${ui.dockModesOn}`)
    if (ui.deniedRows > 0) log(`dsh-tower:denied-rows-rendered count=${ui.deniedRows}`)
    if (ui.statusStrips > 0) log('dsh-tower:status-strip-rendered')
    // The bind step runs a bare `/tower`, which turns the Host mode on; the
    // bundle must then derive the stance from that durable command and show the
    // chip instead of the static hint (#11).
    if (sessionBound && ui.dockModesOn === 0) {
      if (EXPECT_MODE) {
        failures.push('Tower-mode chip not rendered after the /tower bind command (DSH_TEST_EXPECT_MODE=1, #11)')
      } else {
        console.warn('WARN ui-slots: Tower-mode chip not observed after the /tower bind step (set DSH_TEST_EXPECT_MODE=1 to require it)')
      }
    }
  }
  if (EXPECT_HINT && !dockEntryRendered) failures.push('bundle dock entry not rendered (DSH_TEST_EXPECT_HINT=1)')

  if (failures.length > 0) {
    console.error(`FAIL ui-slots: ${failures.join('; ')}`)
    process.exitCode = 1
    return
  }
  if (ui.diag !== null) {
    console.log('PASS ui-slots (dock present, dsh-tower registrations verified, mode chip checked, no page/console errors)')
    return
  }
  if (!hintRendered) {
    console.log('PASS ui-slots (dock present, no page/console errors; hint absent — dsh-tower UI disabled here)')
    return
  }
  console.log('PASS ui-slots (dock present, /tower hint rendered, no page/console errors)')
}

module.exports = { BUNDLE_DIR, EXPECTED_TOOLVIEWS, readBundleToolNames, toolviewMismatch }

if (require.main === module) {
  main().catch((error) => {
    log(`FATAL ${error && error.stack ? error.stack : error}`)
    process.exitCode = 1
  })
}
