// File-reading wrapper around the pure concept-budget surface (#84).
//
// `domain/surface.js` owns the rules; this module owns the two files they read
// (`scripts/surface-baseline.json` and `docs/reference/surface-budget.md`) and
// the combined check used by the CLI gate and the tests.
import fs from 'node:fs'
import path from 'node:path'
import {
  SURFACE_BASELINE_FILE,
  SURFACE_CLASSIFICATION_FILE,
  parseBaseline,
  validateBaseline,
  validateClassification,
  validateDescriptionBudget,
} from '../../domain/surface.js'
import { PROFILE_IDS } from './profile-surface.mjs'

/**
 * @param {string} root repository root
 * @returns {ReturnType<typeof parseBaseline>}
 */
export function readBaseline(root) {
  const file = path.join(root, SURFACE_BASELINE_FILE)
  return parseBaseline(fs.readFileSync(file, 'utf8'))
}

/**
 * @param {string} root repository root
 */
export function readClassification(root) {
  return fs.readFileSync(path.join(root, SURFACE_CLASSIFICATION_FILE), 'utf8')
}

/**
 * Run both halves of the concept-budget gate against one repository root.
 * `current` carries the live counts and the live key/tool names.
 *
 * @param {{ root: string, current: { configKeys: number, sections: number, tools: number, liveNames: { configKeys: string[], sections: string[], tools: string[] } } }} options
 */
export function checkSurfaceBudget({ root, current }) {
  let baseline
  try {
    baseline = readBaseline(root)
  } catch (error) {
    return {
      ok: false,
      baseline: null,
      classification: null,
      findings: [
        {
          code: 'baseline-unreadable',
          level: 'error',
          message: `${SURFACE_BASELINE_FILE} is unreadable: ${String(error?.message ?? error)}`,
        },
      ],
    }
  }
  const findings = validateBaseline(baseline, current, {
    exists: (relative) => fs.existsSync(path.join(root, relative)),
  })
  findings.push(...validateDescriptionBudget(current?.descriptions ?? []))
  let classificationText
  try {
    classificationText = readClassification(root)
  } catch (error) {
    return {
      ok: false,
      baseline,
      classification: null,
      findings: [
        ...findings,
        {
          code: 'classification-unreadable',
          level: 'error',
          message: `${SURFACE_CLASSIFICATION_FILE} is unreadable: ${String(error?.message ?? error)}`,
        },
      ],
    }
  }
  const classification = validateClassification(classificationText, current.liveNames, {
    baselineDate: baseline.date,
  })
  const all = [...findings, ...classification.findings]
  return {
    ok: all.length === 0,
    baseline,
    classification,
    findings: all,
  }
}

// ---------------------------------------------------------------------------
// #340: advertised surface figures have one stored source.
//
// `scripts/surface-baseline.json` stores every measured figure: the #163 profile
// counts (`profiles.*.tools` / `inputBytes`), the #164 profile byte ladder
// (`profileBytes.profiles`) and the all-on build figure (`build.tools`, `bytes`,
// `mountedTools`). The prose paragraphs that quote those figures are generated
// blocks between `tower-surface-sync` markers in README.md, README.en.md and
// docs/reference/surface-budget.md. `surface:check` verifies every block against
// the stored figures; `surface:sync` regenerates them and never authors a
// baseline entry or a dated decision. Tests read the figures from the same JSON
// at run time instead of carrying their own copy of the numbers.
// ---------------------------------------------------------------------------

/** Format one stored figure the way the docs write it: 42058 -> "42,058". */
export function formatSurfaceFigure(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`surface figure must be a non-negative integer, got ${String(value)}`)
  }
  const digits = String(value)
  let out = ""
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ","
    out += digits[index]
  }
  return out
}

/** Read the raw baseline JSON (the parsed baseline in domain/surface.js drops profileBytes and build). */
export function readSurfaceFigures(root) {
  return JSON.parse(fs.readFileSync(path.join(root, SURFACE_BASELINE_FILE), "utf8"))
}

/** The measured figures with the prose formatting already applied. */
export function storedSurfaceFigures(raw) {
  const profile = (name) => {
    const entry = raw?.profiles?.[name]
    const tools = entry?.tools?.value
    const bytes = entry?.inputBytes?.value
    if (!Number.isInteger(tools) || !Number.isInteger(bytes)) {
      throw new Error(`${SURFACE_BASELINE_FILE} needs integer profiles.${name}.tools.value and profiles.${name}.inputBytes.value`)
    }
    return { tools, bytes }
  }
  const profileBytes = (name) => {
    const entry = raw?.profileBytes?.profiles?.[name]
    if (!Number.isInteger(entry?.tools) || !Number.isInteger(entry?.bytes)) {
      throw new Error(`${SURFACE_BASELINE_FILE} needs integer profileBytes.profiles.${name}.tools and .bytes`)
    }
    return { tools: entry.tools, bytes: entry.bytes }
  }
  const build = raw?.build
  for (const key of ["tools", "bytes", "mountedTools"]) {
    if (!Number.isInteger(build?.[key]) || build[key] < 0) {
      throw new Error(`${SURFACE_BASELINE_FILE} needs an integer build.${key}`)
    }
  }
  return {
    build: { tools: build.tools, bytes: build.bytes, mountedTools: build.mountedTools },
    tower: profile("tower"),
    worker: profile("worker"),
    reviewer: profile("reviewer"),
    profileBytes: Object.fromEntries(PROFILE_IDS.map((name) => [name, profileBytes(name)])),
  }
}

function renderReadmeZhRolePhase(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  const survey = f.profileBytes["preset:survey"]
  const sandbox = f.profileBytes["preset:survey-sandbox"]
  const surveyClause = survey.tools === sandbox.tools ? `survey/survey-sandbox 各 ${survey.tools} 个` : `survey ${survey.tools} 个，survey-sandbox ${sandbox.tools} 个`
  return `**角色 × 阶段暴露（#164）。** 会话看到的工具是角色契约与宿主阶段的步时投影。Tower 模式关闭的塔会话只暴露 \`tower_mode\`（${n(f.profileBytes["host:mode-off"].bytes)} B）；模式开启但仓库尚无状态文件时加上 \`tower_script\`（${n(f.profileBytes["host:idle"].bytes)} B）；状态存在后暴露默认宿主准入的 ${f.profileBytes["host:active"].tools} 个工具（${n(f.profileBytes["host:active"].bytes)} B；即 \`tower_mode\` + \`tower_script\`，3.0 不再按角色专属旧工具做减法）。${f.build.tools} 个工具 / ${n(f.build.bytes)} B 是全部可选行开启时的构建表面（默认关闭的 \`tower-hmr\` 行开启时多出直接工具 \`tower_reload\`），不是任何会话的基线。派生的角色 preset 不受阶段梯子影响，继续使用各自的显式 allow-list（worker ${f.worker.tools} 个塔工具，reviewer ${f.reviewer.tools} 个，${surveyClause}）。允许集合每个模型步解析一次并冻结，所以被隐藏的工具与不存在的工具完全一样（\`UNKNOWN_TOOL\`）；门禁只做减法且失败时放开。逐 profile 的字节基线与门禁规则见[表面预算](docs/reference/surface-budget.md)，设计记录见 [ADR 0009](docs/adr/0009-role-phase-exposure.md)。`
}

function renderReadmeEnRolePhase(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  const survey = f.profileBytes["preset:survey"]
  const sandbox = f.profileBytes["preset:survey-sandbox"]
  const surveyClause = survey.tools === sandbox.tools ? `survey/survey-sandbox ${survey.tools} each` : `survey ${survey.tools}, survey-sandbox ${sandbox.tools}`
  return `**Role × phase exposure (#164).** What a session sees is a step-time projection of the role contract and the host phase. A tower session with mode off advertises only \`tower_mode\` (${n(f.profileBytes["host:mode-off"].bytes)} B); mode on with no state file adds \`tower_script\` (${n(f.profileBytes["host:idle"].bytes)} B); once state exists it advertises the default host-admitted set — ${f.profileBytes["host:active"].tools} tools, ${n(f.profileBytes["host:active"].bytes)} B (\`tower_mode\` + \`tower_script\`; the 3.0 facade has no per-role direct-tool subtraction). The ${f.build.tools}-tool / ${n(f.build.bytes)} B figure is the all-on build surface, which adds the optional direct \`tower_reload\` from the shipped-off \`tower-hmr\` row; it is not a session baseline. Spawned role presets are exempt from the ladder and keep their explicit allow-lists (worker ${f.worker.tools} tower ${f.worker.tools === 1 ? 'tool' : 'tools'}, reviewer ${f.reviewer.tools}, ${surveyClause}). The admitted set is resolved once per model step, so a hidden tool resolves exactly like a missing one (\`UNKNOWN_TOOL\`); the gate fails open and only subtracts. Per-profile byte baselines and the gate rules are in [surface budget](docs/reference/surface-budget.md), and the design record is [ADR 0009](docs/adr/0009-role-phase-exposure.md).`
}

function renderBudgetLadder(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  const off = f.profileBytes["host:mode-off"]
  const idle = f.profileBytes["host:idle"]
  const active = f.profileBytes["host:active"]
  const plural = (count) => (count === 1 ? "tool" : "tools")
  return [
    `- \`off\` — Tower mode off: \`tower_mode\` only, **${n(off.bytes)} B / ${off.tools} ${plural(off.tools)}**.`,
    `- \`idle\` — mode on, no state for the repository: adds \`tower_script\`,`,
    `  **${n(idle.bytes)} B / ${idle.tools} ${plural(idle.tools)}**.`,
    `- \`active\` — mode on, state exists: the default host-admitted set, **${n(active.bytes)} B /`,
    `  ${active.tools} ${plural(active.tools)}** (the shipped default host-admitted \`tower_mode\` + \`tower_script\`;`,
    "  the optional direct `tower_reload` belongs to the shipped-off `tower-hmr` row).",
  ].join("\n")
}

function renderBudgetBuild(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  return [
    "The host ladder therefore measures the surface a session actually admits, not",
    "the all-on build surface: with every optional capability row on the build is",
    `**${n(f.build.bytes)} B / ${f.build.tools} tools**, and that figure is a build-surface statement, never a`,
    "session baseline.",
  ].join("\n")
}

function renderBudgetPresets(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  const worker = f.profileBytes["preset:worker"]
  const reviewer = f.profileBytes["preset:reviewer"]
  const survey = f.profileBytes["preset:survey"]
  const sandbox = f.profileBytes["preset:survey-sandbox"]
  const unit = (entry) => `${entry.tools} ${entry.tools === 1 ? 'tool' : 'tools'}`
  const surveyLine = survey.bytes === sandbox.bytes && survey.tools === sandbox.tools
    ? `\`preset:survey\` and \`preset:survey-sandbox\` **${n(survey.bytes)} B / ${unit(survey)}** each (the`
    : `\`preset:survey\` **${n(survey.bytes)} B / ${unit(survey)}**, \`preset:survey-sandbox\` **${n(sandbox.bytes)} B / ${unit(sandbox)}** (the`
  return [
    "Spawned role presets are not gated by the ladder: their `restrict` allow-list",
    "is the contract; per-method role ownership is enforced inside the facade ACL.",
    "Measured over the tower tools each preset advertises:",
    `\`preset:worker\` **${n(worker.bytes)} B / ${unit(worker)}**, \`preset:reviewer\` **${n(reviewer.bytes)} B / ${unit(reviewer)}**,`,
    surveyLine,
    "non-Tower names in their allow-lists are not part of this budget). The source",
    "of truth for all four lists is `domain/exposure.js` (`PRESET_ALLOWS`), which",
    "`host/tool-profiles.js` re-exports for the role predicates and the preset",
    "modules import directly — one table, not a copy per consumer.",
  ].join("\n")
}

function renderBudgetExposureGate(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  const active = f.profileBytes["host:active"]
  return [
    "`scripts/surface-baseline.json` carries these as a top-level `profileBytes`",
    "block, measured as the UTF-8 bytes of the advertised `name`, `description` and",
    "`parameters` fields in fixed key order, over the surface each profile actually",
    "sees: the host ladder over the default host-admitted session surface (the",
    `${f.build.mountedTools} default registered tools minus the #163/#202 role tools), the presets over`,
    "their allow-lists intersected with the mounted surface, all from the same",
    "shipped-surface load `surface:check` already uses, and printed as the",
    "`surface: profile bytes:` line. The all-on build surface and the default-mounted",
    "count are stored top-level under `build` (`tools`, `bytes`, `mountedTools`) and",
    "validated against the same live measurement; they are build-surface facts, not",
    "session profiles. Any drift needs a dated decision in the `profileBytes` block",
    "(or an updated `build` entry when the build figure moves); growth additionally",
    "needs one that names an existing ADR under `docs/adr/` (`profile-bytes-growth`).",
    "`tests/exposure.test.mjs` also enforces that every registered tool has a phase",
    "row (\"no implicit all\"), that every legal mission transition's driving tool is",
    "exposed to the profile that owns it, and that the host ladder stays on the",
    `default host-admitted surface (${active.tools} tools / ${n(active.bytes)} B) rather than the ${f.build.tools}-tool build`,
    "surface (review R103).",
  ].join("\n")
}

function renderBudgetScannedSpelling(raw) {
  const f = storedSurfaceFigures(raw)
  const n = (value) => formatSurfaceFigure(value)
  return [
    "The scanned spelling is exact, because a prose gate is only honest about the forms",
    "it actually reads. A byte count is read as the number, an optional thousands",
    `separator, then \`B\`, \`input bytes\` or \`bytes\` (\`${n(f.build.bytes)} B\`, \`${n(f.tower.bytes)} input bytes\`,`,
    `\`${n(f.reviewer.bytes)} bytes\`). A tool total is read as \`N tools\`, \`N mounted tools\`, \`N 个工具\``,
    "or `N-tool`, and as the verb-first `mounts N` / `mounted N` / `mounting N`,",
    "`registers N` / `registered N` / `registering N` and `advertises N` /",
    "`advertised N` / `advertising N`; those verbs are read as a",
    "tool count in every inflection they take, because in these pages they never mean",
    "anything else — a page that means something else by them fails and is reworded,",
    "which is the safe direction. Numbers that only look like a figure are not figures",
    "and stay unscanned: `45 tool error codes`, `45 个工具错误码`, `21 个工具形别名`,",
    "`28/28`, and a bare Chinese `N 个` with no 工具 after it (`21 个之中`).",
  ].join("\n")
}

function renderBudgetMountedCount(raw) {
  const f = storedSurfaceFigures(raw)
  return [
    "One count is recorded alongside the build surface: **how many tools the default",
    "profile mounts**. `scripts/surface-baseline.json` stores it as `build.mountedTools`",
    "and `npm run surface:check` compares it with the live measurement, so the one live",
    `figure (\`mounts ${f.build.mountedTools}\`) is checked like any other. Where the count`,
    `matters, the derivation is also written out (\`mounted all of the ${f.build.tools} except those`,
    `${f.build.tools - f.build.mountedTools} optional rows\`), which is why the prose repeats it instead of hiding it.`,
  ].join("\n")
}

/** The derived prose blocks: each is regenerated from stored baseline figures only. */
export const SURFACE_DOC_BLOCKS = Object.freeze([
  { id: "readme-zh-role-phase", file: "README.md", render: renderReadmeZhRolePhase },
  { id: "readme-en-role-phase", file: "README.en.md", render: renderReadmeEnRolePhase },
  { id: "surface-budget-ladder", file: "docs/reference/surface-budget.md", render: renderBudgetLadder },
  { id: "surface-budget-build", file: "docs/reference/surface-budget.md", render: renderBudgetBuild },
  { id: "surface-budget-presets", file: "docs/reference/surface-budget.md", render: renderBudgetPresets },
  { id: "surface-budget-exposure-gate", file: "docs/reference/surface-budget.md", render: renderBudgetExposureGate },
  { id: "surface-budget-scanned-spelling", file: "docs/reference/surface-budget.md", render: renderBudgetScannedSpelling },
  { id: "surface-budget-mounted-count", file: "docs/reference/surface-budget.md", render: renderBudgetMountedCount },
])

function syncStartMarker(id) {
  return `<!-- tower-surface-sync:start ${id} -->`
}

function syncEndMarker(id) {
  return `<!-- tower-surface-sync:end ${id} -->`
}

function groupedBlocks() {
  const groups = new Map()
  for (const block of SURFACE_DOC_BLOCKS) {
    if (!groups.has(block.file)) groups.set(block.file, [])
    groups.get(block.file).push(block)
  }
  return groups
}

function blockBounds(lines, id) {
  const start = lines.findIndex((line) => line.trim() === syncStartMarker(id))
  const end = lines.findIndex((line) => line.trim() === syncEndMarker(id))
  if (start < 0 || end < 0 || end <= start) return null
  return { start, end }
}

/** Widen a changed character range to the whole token, so a wrong figure reads as "31,214" not "1,21". */
function expandChangedToken(line, start, end) {
  const tokenChar = /[A-Za-z0-9,._-]/
  let left = start
  let right = end
  while (left > 0 && tokenChar.test(line[left - 1])) left -= 1
  while (right < line.length && tokenChar.test(line[right])) right += 1
  return line.slice(left, right)
}
function lineDifferences(expectedLines, actualLines) {
  const differences = []
  const max = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < max; index += 1) {
    const expected = expectedLines[index]
    const actual = actualLines[index]
    if (expected === actual) continue
    if (expected === undefined) {
      differences.push({ lineOffset: index, expected: "<no line>", actual })
      continue
    }
    if (actual === undefined) {
      differences.push({ lineOffset: index, expected, actual: "<no line>" })
      continue
    }
    let prefix = 0
    while (prefix < expected.length && prefix < actual.length && expected[prefix] === actual[prefix]) prefix += 1
    let suffix = 0
    while (suffix < expected.length - prefix && suffix < actual.length - prefix && expected[expected.length - 1 - suffix] === actual[actual.length - 1 - suffix]) suffix += 1
    differences.push({
      lineOffset: index,
      expected: expandChangedToken(expected, prefix, expected.length - suffix),
      actual: expandChangedToken(actual, prefix, actual.length - suffix),
    })
  }
  return differences
}

/**
 * Check every generated prose block against the figures stored in the baseline.
 * A stale or hand-edited figure is named with its file, line, expected and actual text.
 * @returns {Array<{ code: string, level: string, file: string, line: number, expected: string, actual: string, block: string, message: string }>}
 */
export function checkDerivedSurfaceCopies(root, baseline = readSurfaceFigures(root)) {
  const findings = []
  for (const [file, blocks] of groupedBlocks()) {
    const absolute = path.join(root, file)
    let lines
    try {
      lines = fs.readFileSync(absolute, "utf8").split(/\r?\n/)
    } catch (error) {
      findings.push({
        code: "derived-copy-unreadable", level: "error", file, line: 1, block: "*", expected: "readable file", actual: String(error?.message ?? error),
        message: `${file}: derived surface figures are unreadable: ${String(error?.message ?? error)}`,
      })
      continue
    }
    for (const block of blocks) {
      let expected
      try {
        expected = block.render(baseline)
      } catch (error) {
        findings.push({
          code: "derived-copy-baseline-invalid", level: "error", file, line: 1, block: block.id, expected: "stored figures", actual: String(error?.message ?? error),
          message: `${file}: cannot derive ${block.id} from ${SURFACE_BASELINE_FILE}: ${String(error?.message ?? error)}`,
        })
        continue
      }
      const bounds = blockBounds(lines, block.id)
      if (!bounds) {
        findings.push({
          code: "derived-copy-markers", level: "error", file, line: 1, block: block.id,
          expected: `${syncStartMarker(block.id)} ... ${syncEndMarker(block.id)}`, actual: "missing markers",
          message: `${file}: expected surface figure block "${block.id}" between ${syncStartMarker(block.id)} and ${syncEndMarker(block.id)}, but the markers are missing`,
        })
        continue
      }
      const actualLines = lines.slice(bounds.start + 1, bounds.end)
      const differences = lineDifferences(expected.split("\n"), actualLines)
      for (const difference of differences) {
        const line = bounds.start + 2 + difference.lineOffset
        findings.push({
          code: "derived-copy-stale", level: "error", file, line, block: block.id,
          expected: difference.expected, actual: difference.actual,
          message: `${file}:${line}: surface figure block "${block.id}" disagrees with ${SURFACE_BASELINE_FILE}: expected ${JSON.stringify(difference.expected)} but found ${JSON.stringify(difference.actual)}`,
        })
      }
    }
  }
  return findings
}

/**
 * Regenerate every marked prose block from the stored figures. Never edits the
 * baseline JSON and never invents a decision: the mission that moves a figure
 * authors the baseline entry first, then runs this to propagate it.
 * @returns {Array<{ file: string, block: string }>} the blocks that changed
 */
export function syncDerivedSurfaceCopies(root, baseline = readSurfaceFigures(root)) {
  const changed = []
  for (const [file, blocks] of groupedBlocks()) {
    const absolute = path.join(root, file)
    const original = fs.readFileSync(absolute, "utf8")
    const newline = original.includes("\r\n") ? "\r\n" : "\n"
    const lines = original.split(/\r?\n/)
    let mutated = false
    for (const block of blocks) {
      const bounds = blockBounds(lines, block.id)
      if (!bounds) throw new Error(`${file} needs ${syncStartMarker(block.id)} and ${syncEndMarker(block.id)} around the derived surface figures`)
      const expected = block.render(baseline).split("\n")
      const actual = lines.slice(bounds.start + 1, bounds.end)
      if (actual.join("\n") === expected.join("\n")) continue
      lines.splice(bounds.start + 1, bounds.end - bounds.start - 1, ...expected)
      mutated = true
      changed.push({ file, block: block.id })
    }
    if (mutated) fs.writeFileSync(absolute, lines.join(newline))
  }
  return changed
}

// The all-on build surface is not a profile, but it is an advertised surface figure:
// store it with the baseline (build.tools, build.bytes, build.mountedTools) so the
// docs and the tests derive it from one place and `surface:check` refuses drift.
/**
 * @param {any} entry the `build` object from surface-baseline.json
 * @param {{ tools: number, bytes: number, mountedTools: number }} live measured build surface
 * @returns {Array<{ code: string, level: string, message: string }>}
 */
export function validateBuildSurface(entry, live) {
  const findings = []
  const record = (code, message) => findings.push({ code, level: "error", message })
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    record("build-surface-missing", `surface baseline needs a top-level "build" object with tools, bytes, mountedTools and date`)
    return findings
  }
  if (typeof entry.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date)) {
    record("build-surface-date", "surface baseline build.date must be YYYY-MM-DD: the mission that moves the build figure authors the dated entry")
  }
  for (const key of ["tools", "bytes", "mountedTools"]) {
    if (!Number.isInteger(entry[key]) || entry[key] < 0) {
      record("build-surface-missing", `surface baseline build.${key} must be a non-negative integer`)
      continue
    }
    if (!live || !Number.isInteger(live[key])) {
      record("build-surface-missing", `live build.${key} measurement is unavailable`)
      continue
    }
    if (entry[key] !== live[key]) {
      record(
        "build-surface-stale",
        `build.${key} differs from the live build surface: baseline stores ${entry[key]}, measured ${live[key]}; update the dated "build" entry in ${SURFACE_BASELINE_FILE}`,
      )
    }
  }
  return findings
}
