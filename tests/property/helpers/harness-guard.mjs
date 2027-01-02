// #464 guard for the property-based suite.
//
// The shared `runProperty` harness owns tier seeds, run counts, replay and
// failure artifacts. Property files must not bypass it with direct
// `fc.assert`/`fc.check` calls or local `numRuns` pins. Three legacy plan-*
// files predate the rule; they are kept as a narrow, versioned allowlist so the
// existing suite and its documented input arithmetic stay unchanged. Any new
// direct call, changed legacy `numRuns`, unallowlisted harness override or
// stale documented total fails closed.
//
// This module is the single source of truth: it parses the property sources
// with the TypeScript compiler already pinned for this repository, counts the
// cases and generated inputs, and compares the literal figures in
// `tests/README.md` and `docs/architecture/hot-edit-ownership-closure.md`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** Pinned tier contract. Changing it is a deliberate runtime change, not drift. */
export const TIER_CONTRACT = Object.freeze({
  pr: Object.freeze({ seeds: 3, runsPerSeed: 100 }),
  long: Object.freeze({ seeds: 1, runsPerSeed: 2000 }),
})

/**
 * Narrow, versioned allowlist for the three legacy plan-* files that predate
 * the shared harness. `expectedRuns` is the ordered `numRuns` list of their
 * direct `fc.assert` calls. The fixed input count per tier is their sum.
 */
export const DIRECT_LEGACY_ALLOWLIST = Object.freeze([
  Object.freeze({
    version: 1,
    id: 'legacy-plan-attempts-v1',
    file: 'tests/property/plan-attempts.prop.mjs',
    ticket: 'M364/#445',
    reason: 'Predates the #464 enforcement; kept verbatim to preserve the measured 150-case suite. Migrate under a dedicated follow-up that updates the documented totals.',
    expectedRuns: Object.freeze([80, 50, 30]),
    fixedInputs: 160,
  }),
  Object.freeze({
    version: 1,
    id: 'legacy-plan-revisions-v1',
    file: 'tests/property/plan-revisions.prop.mjs',
    ticket: 'M363/#444',
    reason: 'Predates the #464 enforcement; kept verbatim to preserve the measured 150-case suite. Migrate under a dedicated follow-up that updates the documented totals.',
    expectedRuns: Object.freeze([160, 160, 120, 100, 60]),
    fixedInputs: 600,
  }),
  Object.freeze({
    version: 1,
    id: 'legacy-plan-scheduler-v1',
    file: 'tests/property/plan-scheduler.prop.mjs',
    ticket: 'M326/#263',
    reason: 'Predates the #464 enforcement; kept verbatim to preserve the measured 150-case suite. Migrate under a dedicated follow-up that updates the documented totals.',
    expectedRuns: Object.freeze([120, 150, 120, 120, 120]),
    fixedInputs: 630,
  }),
])

/**
 * Explicit harness `numRuns` overrides. Empty on purpose: every harness case
 * currently receives its run count from the tier plan. A future override must
 * add an exact `{ version, id, file, name, numRuns, reason }` entry here; the
 * inventory arithmetic then uses `numRuns` instead of the tier default.
 */
export const HARNESS_OVERRIDE_ALLOWLIST = Object.freeze([])

const FC_DIRECT_MEMBERS = new Set(['assert', 'check', 'statistics'])
const HARNESS_MODULE = /(?:^|\/)helpers\/harness\.mjs$/
const README_PAGE = 'tests/README.md'
const CLOSURE_PAGE = 'docs/architecture/hot-edit-ownership-closure.md'

/** @param {string} text */
function normalizeSpace(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ')
}

/** @param {string} text */
function parseNumberText(text) {
  return Number(text.replaceAll('_', '').replaceAll(',', ''))
}

/** @param {import('typescript').Node | undefined} name */
function propertyNameText(name) {
  if (!name) return null
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

/**
 * Find a `numRuns` property in an object literal.
 * @param {import('typescript').ObjectLiteralExpression} object
 */
function numRunsInObject(object) {
  let found = null
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (propertyNameText(property.name) !== 'numRuns') continue
      const numeric = ts.isNumericLiteral(property.initializer)
      found = {
        node: property,
        value: numeric ? parseNumberText(property.initializer.text) : null,
        dynamic: !numeric,
      }
    } else if (ts.isShorthandPropertyAssignment(property)) {
      if (property.name.text !== 'numRuns') continue
      found = { node: property, value: null, dynamic: true }
    }
  }
  return found
}

/**
 * Resolve how many times a top-level registration executes. Only top-level
 * statements and `for (const x of <static top-level array>)` loops are
 * statically countable; anything else fails closed instead of undercounting.
 * @param {import('typescript').Node} node
 * @param {import('typescript').Node[]} ancestors root -> parent
 * @param {Map<string, {length: number, hasSpread: boolean}>} topLevelArrays
 */
function registrationMultiplier(node, ancestors, topLevelArrays) {
  let multiplier = 1
  const reasons = []
  for (const ancestor of ancestors) {
    if (ts.isSourceFile(ancestor) || ts.isExpressionStatement(ancestor) || ts.isBlock(ancestor)) continue
    if (ts.isForOfStatement(ancestor)) {
      let iterable = ancestor.expression
      while (ts.isParenthesizedExpression(iterable)) iterable = iterable.expression
      let info = null
      if (ts.isArrayLiteralExpression(iterable)) {
        info = { length: iterable.elements.length, hasSpread: iterable.elements.some((element) => ts.isSpreadElement(element)) }
      } else if (ts.isIdentifier(iterable)) {
        info = topLevelArrays.get(iterable.text) ?? null
      }
      if (!info) {
        reasons.push('for-of iterable is not a statically countable top-level array literal')
      } else if (info.hasSpread) {
        reasons.push('for-of iterable uses spread elements and cannot be counted statically')
      } else {
        multiplier *= info.length
      }
      continue
    }
    reasons.push(`registration is wrapped in ${ts.SyntaxKind[ancestor.kind]}; only top-level statements or for-of loops over a static top-level array are supported`)
  }
  return { multiplier, reasons }
}

/**
 * Statically analyze one `*.prop.mjs` source file.
 * @param {string} file root-relative POSIX path
 * @param {string} text source text
 */
export function analyzePropertySource(file, text) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const fcNamespaces = new Set()
  const fcNamedDirect = new Map()
  const testNames = new Set()
  const runPropertyNames = new Set()
  const harnessNamespaces = new Set()
  const topLevelArrays = new Map()

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text
      const clause = statement.importClause
      if (!clause) continue
      if (specifier === 'fast-check') {
        if (clause.name) fcNamespaces.add(clause.name.text)
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) fcNamespaces.add(clause.namedBindings.name.text)
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            const imported = (element.propertyName ?? element.name).text
            if (FC_DIRECT_MEMBERS.has(imported)) fcNamedDirect.set(element.name.text, imported)
          }
        }
      } else if (specifier === 'node:test') {
        if (clause.name) testNames.add(clause.name.text)
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            const imported = (element.propertyName ?? element.name).text
            if (imported === 'test') testNames.add(element.name.text)
          }
        }
      } else if (HARNESS_MODULE.test(specifier)) {
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) harnessNamespaces.add(clause.namedBindings.name.text)
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            const imported = (element.propertyName ?? element.name).text
            if (imported === 'runProperty') runPropertyNames.add(element.name.text)
          }
        }
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !ts.isArrayLiteralExpression(declaration.initializer)) continue
        const elements = declaration.initializer.elements
        topLevelArrays.set(declaration.name.text, {
          length: elements.length,
          hasSpread: elements.some((element) => ts.isSpreadElement(element)),
        })
      }
    }
  }

  /** @type {{line: number, member: string, numRuns: number | null, dynamicNumRuns: boolean, start: number, end: number}[]} */
  const directCalls = []
  /** @type {{line: number, name: string | null, multiplier: number, numRuns: number | null, dynamicNumRuns: boolean}[]} */
  const registrations = []
  /** @type {{line: number, start: number, end: number, multiplier: number}[]} */
  const testCalls = []
  /** @type {{line: number, message: string}[]} */
  const issues = []
  const consumedNumRuns = new Set()
  /** @type {{node: import('typescript').Node, line: number}[]} */
  const numRunsProperties = []

  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1

  /**
   * @param {import('typescript').Node} node
   * @param {import('typescript').Node[]} ancestors
   */
  const visit = (node, ancestors) => {
    if (ts.isPropertyAssignment(node) && propertyNameText(node.name) === 'numRuns') {
      numRunsProperties.push({ node, line: lineOf(node) })
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'numRuns') {
      numRunsProperties.push({ node, line: lineOf(node) })
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression
      let directMember = null
      let isRunProperty = false
      let isTest = false
      if (ts.isIdentifier(callee)) {
        if (fcNamedDirect.has(callee.text)) directMember = fcNamedDirect.get(callee.text)
        if (runPropertyNames.has(callee.text)) isRunProperty = true
        if (testNames.has(callee.text)) isTest = true
      } else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        const object = callee.expression.text
        const member = callee.name.text
        if (fcNamespaces.has(object) && FC_DIRECT_MEMBERS.has(member)) directMember = member
        if (harnessNamespaces.has(object) && member === 'runProperty') isRunProperty = true
      }

      if (directMember !== null) {
        const line = lineOf(node)
        const optionsIndex = directMember === 'statistics' ? 2 : 1
        const options = node.arguments[optionsIndex]
        let numRuns = null
        let dynamicNumRuns = false
        if (options) {
          if (ts.isObjectLiteralExpression(options)) {
            const found = numRunsInObject(options)
            if (found) {
              consumedNumRuns.add(found.node)
              numRuns = found.value
              dynamicNumRuns = found.dynamic
            }
            if (options.properties.some((property) => ts.isSpreadAssignment(property))) dynamicNumRuns = true
          } else {
            dynamicNumRuns = true
          }
        }
        directCalls.push({
          line,
          member: directMember,
          numRuns,
          dynamicNumRuns,
          start: node.getStart(sourceFile),
          end: node.getEnd(),
        })
      }

      if (isRunProperty) {
        const line = lineOf(node)
        const argument = node.arguments[0]
        if (!argument || !ts.isObjectLiteralExpression(argument)) {
          issues.push({ line, message: 'runProperty must be called with a static object literal so its registration can be counted' })
        } else {
          if (argument.properties.some((property) => ts.isSpreadAssignment(property))) {
            issues.push({ line, message: 'runProperty options must not use spread; registration counts and numRuns overrides must be auditable from source' })
          }
          let name = null
          for (const property of argument.properties) {
            if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === 'name') {
              if (ts.isStringLiteral(property.initializer) || ts.isNoSubstitutionTemplateLiteral(property.initializer)) name = property.initializer.text
            }
          }
          const found = numRunsInObject(argument)
          let numRuns = null
          let dynamicNumRuns = false
          if (found) {
            consumedNumRuns.add(found.node)
            numRuns = found.value
            dynamicNumRuns = found.dynamic
          }
          const { multiplier, reasons } = registrationMultiplier(node, ancestors, topLevelArrays)
          for (const reason of reasons) issues.push({ line, message: `runProperty ${reason}` })
          registrations.push({ line, name, multiplier, numRuns, dynamicNumRuns })
        }
      }

      if (isTest) {
        const { multiplier, reasons } = registrationMultiplier(node, ancestors, topLevelArrays)
        const line = lineOf(node)
        for (const reason of reasons) issues.push({ line, message: `test() ${reason}` })
        testCalls.push({ line, start: node.getStart(sourceFile), end: node.getEnd(), multiplier })
      }
    }
    ts.forEachChild(node, (child) => visit(child, [...ancestors, node]))
  }
  visit(sourceFile, [])

  const numRunsUses = []
  for (const entry of numRunsProperties) {
    if (consumedNumRuns.has(entry.node)) continue
    numRunsUses.push({ line: entry.line, context: 'stray' })
  }

  return { file, directCalls, registrations, testCalls, numRunsUses, issues }
}

/**
 * Read the tier constants that the shared harness actually exports.
 * @param {string} root repository root
 */
export function readHarnessTierPlan(root) {
  const relative = 'tests/property/helpers/harness.mjs'
  const absolute = path.join(root, relative)
  if (!fs.existsSync(absolute)) return { tier: null, problems: [`${relative} is missing; cannot validate the property tier plan`] }
  const text = fs.readFileSync(absolute, 'utf8')
  const seeds = /export const PR_SEEDS\s*=\s*\[([^\]]*)\]/.exec(text)
  const prRuns = /export const PR_RUNS\s*=\s*(\d[\d_]*)/.exec(text)
  const longRuns = /export const LONG_RUNS\s*=\s*(\d[\d_]*)/.exec(text)
  if (!seeds || !prRuns || !longRuns) {
    return { tier: null, problems: [`${relative} must export literal PR_SEEDS, PR_RUNS and LONG_RUNS constants for the #464 tier arithmetic`] }
  }
  const prSeeds = seeds[1].split(',').map((part) => part.trim()).filter(Boolean).length
  return {
    tier: {
      pr: { seeds: prSeeds, runsPerSeed: parseNumberText(prRuns[1]) },
      long: { seeds: 1, runsPerSeed: parseNumberText(longRuns[1]) },
    },
    problems: [],
  }
}

/**
 * List every property file under tests/property recursively, root-relative.
 * @param {string} root repository root
 */
export function listPropertyFiles(root) {
  const base = path.join(root, 'tests', 'property')
  if (!fs.existsSync(base)) return []
  const files = []
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === '.artifacts' || entry.name === 'node_modules') continue
        walk(path.join(directory, entry.name))
      } else if (entry.isFile() && entry.name.endsWith('.prop.mjs')) {
        files.push(path.relative(root, path.join(directory, entry.name)).split(path.sep).join('/'))
      }
    }
  }
  walk(base)
  return files.sort()
}

/**
 * Evaluate analyzed property files against the allowlists and tier contract.
 * @param {ReturnType<typeof analyzePropertySource>[]} analyses
 * @param {{tier?: typeof TIER_CONTRACT, tierContract?: typeof TIER_CONTRACT, directAllowlist?: readonly any[], overrideAllowlist?: readonly any[]}} [options]
 */
export function evaluatePropertySuite(analyses, options = {}) {
  const tier = options.tier ?? TIER_CONTRACT
  const tierContract = options.tierContract ?? TIER_CONTRACT
  const directAllowlist = options.directAllowlist ?? DIRECT_LEGACY_ALLOWLIST
  const overrideAllowlist = options.overrideAllowlist ?? HARNESS_OVERRIDE_ALLOWLIST
  const problems = []

  if (JSON.stringify(tier) !== JSON.stringify(tierContract)) {
    problems.push(`shared harness tier plan ${JSON.stringify(tier)} does not match the enforced contract ${JSON.stringify(tierContract)}; do not weaken PR/long runtime silently`)
  }

  const allowByFile = new Map(directAllowlist.map((entry) => [entry.file, entry]))
  const seenFiles = new Set(analyses.map((analysis) => analysis.file))
  for (const entry of directAllowlist) {
    if (!seenFiles.has(entry.file)) problems.push(`direct legacy allowlist entry ${entry.id} names ${entry.file}, which is not present under tests/property`)
  }

  let harnessCases = 0
  let harnessPrInputs = 0
  let harnessLongInputs = 0
  let directCallsTotal = 0
  let directFixedInputs = 0
  let deterministicChecks = 0
  let overrides = 0
  const direct = []
  const files = []
  const usedOverrides = new Set()

  for (const analysis of analyses) {
    const { file } = analysis
    for (const issue of analysis.issues) problems.push(`${file}:${issue.line}: ${issue.message}`)
    for (const use of analysis.numRunsUses) {
      problems.push(`${file}:${use.line}: stray numRuns usage; only allowlisted legacy direct fc.assert calls may pin numRuns (use runProperty tiers)`)
    }

    const allowed = allowByFile.get(file)
    if (analysis.directCalls.length > 0 && !allowed) {
      for (const call of analysis.directCalls) {
        const runs = call.numRuns === null ? (call.dynamicNumRuns ? 'dynamic' : 'default') : String(call.numRuns)
        problems.push(`${file}:${call.line}: direct fc.${call.member} (numRuns ${runs}) bypasses the shared runProperty harness; register through tests/property/helpers/harness.mjs or request a versioned legacy allowlist entry`)
      }
    }
    if (allowed) {
      if (analysis.directCalls.length === 0) {
        problems.push(`${file}: direct legacy allowlist entry ${allowed.id} is stale; no direct fc.assert calls remain, so remove it and update the documented counts`)
      }
      for (let index = 0; index < analysis.directCalls.length; index += 1) {
        const call = analysis.directCalls[index]
        if (call.member !== 'assert') problems.push(`${file}:${call.line}: legacy allowlist ${allowed.id} covers only direct fc.assert, found fc.${call.member}`)
        if (call.numRuns === null || call.dynamicNumRuns) {
          problems.push(`${file}:${call.line}: allowlisted legacy fc.assert must use a literal numRuns so fixed-run arithmetic is exact`)
        }
        const expected = allowed.expectedRuns[index]
        if (expected === undefined) {
          problems.push(`${file}:${call.line}: unexpected extra direct fc.assert (numRuns ${call.numRuns ?? 'dynamic'}); allowlist ${allowed.id} permits only [${allowed.expectedRuns.join(', ')}]`)
        } else if (call.numRuns !== expected) {
          problems.push(`${file}:${call.line}: direct fc.assert numRuns ${call.numRuns ?? 'dynamic'} does not match versioned allowlist ${allowed.id} expected ${expected}; update the allowlist and documented totals deliberately if intended`)
        }
      }
      if (analysis.directCalls.length < allowed.expectedRuns.length) {
        problems.push(`${file}: allowlist ${allowed.id} expects ${allowed.expectedRuns.length} direct fc.assert calls, found ${analysis.directCalls.length}`)
      }
      for (const call of analysis.directCalls) {
        const containers = analysis.testCalls.filter((testCall) => call.start >= testCall.start && call.end <= testCall.end)
        if (containers.length !== 1) {
          problems.push(`${file}:${call.line}: allowlisted direct fc.assert must belong to exactly one node:test case (found ${containers.length})`)
        }
      }
      for (const testCall of analysis.testCalls) {
        const inside = analysis.directCalls.filter((call) => call.start >= testCall.start && call.end <= testCall.end)
        if (inside.length > 1) problems.push(`${file}:${testCall.line}: one test case contains ${inside.length} direct fc.assert calls; keep one legacy property per test case so the inventory stays exact`)
      }
    }

    let fileHarness = 0
    let fileDirect = analysis.directCalls.length
    let fileDeterministic = 0
    let fileFixed = 0
    let filePr = 0
    let fileLong = 0

    for (const call of analysis.directCalls) {
      if (typeof call.numRuns === 'number') {
        fileFixed += call.numRuns
        directFixedInputs += call.numRuns
      }
    }
    directCallsTotal += fileDirect
    if (fileDirect > 0) {
      direct.push({ file, calls: fileDirect, numRuns: analysis.directCalls.map((call) => call.numRuns), fixedInputs: fileFixed })
    }

    for (const registration of analysis.registrations) {
      harnessCases += registration.multiplier
      fileHarness += registration.multiplier
      const overrideRuns = registration.numRuns
      if (overrideRuns !== null || registration.dynamicNumRuns) {
        overrides += registration.multiplier
        if (registration.dynamicNumRuns) {
          problems.push(`${file}:${registration.line}: runProperty numRuns override must be a numeric literal so it can be explicitly allowlisted and counted`)
        } else {
          const entry = overrideAllowlist.find((candidate) => candidate.file === file && candidate.name === registration.name && candidate.numRuns === overrideRuns)
          if (!entry) {
            problems.push(`${file}:${registration.line}: runProperty "${registration.name ?? '<dynamic name>'}" numRuns override ${overrideRuns} is not explicitly allowlisted; harness cases must use tier counts (PR ${tier.pr.seeds} seeds × ${tier.pr.runsPerSeed}, long ${tier.long.seeds} × ${tier.long.runsPerSeed})`)
          } else {
            usedOverrides.add(entry)
          }
        }
      }
      const prRuns = overrideRuns ?? tier.pr.runsPerSeed
      const longRuns = overrideRuns ?? tier.long.runsPerSeed
      const contributionPr = registration.multiplier * prRuns * tier.pr.seeds
      const contributionLong = registration.multiplier * longRuns * tier.long.seeds
      harnessPrInputs += contributionPr
      harnessLongInputs += contributionLong
      filePr += contributionPr
      fileLong += contributionLong
    }

    for (const testCall of analysis.testCalls) {
      const inside = analysis.directCalls.filter((call) => call.start >= testCall.start && call.end <= testCall.end)
      if (inside.length === 0) {
        deterministicChecks += testCall.multiplier
        fileDeterministic += testCall.multiplier
      }
    }

    files.push({
      file,
      harnessCases: fileHarness,
      directLegacyCases: fileDirect,
      deterministicChecks: fileDeterministic,
      directFixedInputs: fileFixed,
      harnessPrInputs: filePr,
      harnessLongInputs: fileLong,
    })
  }

  for (const entry of overrideAllowlist) {
    if (!usedOverrides.has(entry)) problems.push(`harness override allowlist entry ${entry.id ?? `${entry.file}:${entry.name}`} is stale; no matching runProperty override was found`)
  }

  const cases = harnessCases + directCallsTotal + deterministicChecks
  const prInputs = harnessPrInputs + directFixedInputs
  const longInputs = harnessLongInputs + directFixedInputs
  return {
    inventory: {
      files,
      direct,
      tier,
      tierContract,
      totals: {
        files: analyses.length,
        cases,
        harnessCases,
        directLegacyCases: directCallsTotal,
        deterministicChecks,
        overrides,
        directFixedInputs,
        harnessPrInputs,
        harnessLongInputs,
        prInputs,
        longInputs,
      },
    },
    problems,
  }
}

/**
 * Analyze the real property tree under a repository root.
 * @param {string} [root]
 * @param {{tier?: typeof TIER_CONTRACT}} [options]
 */
export function analyzePropertySuite(root = PACKAGE_ROOT, options = {}) {
  const analyses = listPropertyFiles(root).map((file) => analyzePropertySource(file, fs.readFileSync(path.join(root, file), 'utf8')))
  let tier = options.tier
  let tierProblems = []
  if (!tier) {
    const read = readHarnessTierPlan(root)
    tier = read.tier ?? TIER_CONTRACT
    tierProblems = read.problems
  }
  const result = evaluatePropertySuite(analyses, { ...options, tier })
  result.problems.unshift(...tierProblems)
  return result
}

/**
 * Check the literal property inventory figures in the two docs that record
 * them against the source-derived inventory. A missing or reworded sentence is
 * a problem, not a skipped check.
 * @param {string} [root]
 * @param {ReturnType<typeof analyzePropertySuite>['inventory']} inventory
 * @param {{readmeText?: string, closureText?: string}} [overrides]
 */
export function documentedFigureProblems(root = PACKAGE_ROOT, inventory, overrides = {}) {
  const problems = []
  const totals = inventory.totals
  const tier = inventory.tier
  const read = (relative, override) => {
    if (override !== undefined) return override
    const absolute = path.join(root, relative)
    if (!fs.existsSync(absolute)) {
      problems.push(`${relative} is missing; the property inventory figures cannot be verified`)
      return null
    }
    return fs.readFileSync(absolute, 'utf8')
  }
  const compare = (file, label, match, expected) => {
    if (!match) {
      problems.push(`${file}: missing or reworded property inventory figure for ${label}; keep the sentence so #464 can verify it against source`)
      return
    }
    for (let index = 0; index < expected.length; index += 1) {
      const raw = match[index + 1]
      const actual = parseNumberText(raw)
      if (actual !== expected[index]) {
        problems.push(`${file}: ${label} says ${raw}, source inventory is ${expected[index]}`)
      }
    }
  }

  const readmeText = read(README_PAGE, overrides.readmeText)
  if (readmeText !== null) {
    const text = normalizeSpace(readmeText)
    compare(README_PAGE, 'files/cases', /\*\*(\d+) property files carry (\d+) cases\.\*\*/.exec(text), [totals.files, totals.cases])
    compare(README_PAGE, 'harness-registered cases', /(\d+) register through the shared `runProperty` harness/.exec(text), [totals.harnessCases])
    compare(README_PAGE, 'PR tier runs × seeds × inputs', /([\d,]+) generated inputs per seed × (\d+) fixed PR seeds \(([\d,]+) inputs\)/.exec(text), [tier.pr.runsPerSeed, tier.pr.seeds, totals.harnessPrInputs])
    compare(README_PAGE, 'long tier runs × seeds × inputs', /([\d,]+) inputs on (\d+) long-tier seed(?:s)? \(([\d,]+)\)/.exec(text), [tier.long.runsPerSeed, tier.long.seeds, totals.harnessLongInputs])
    compare(README_PAGE, 'legacy direct cases and fixed inputs', /The (\d+) older `plan-\*` cases call `fc\.assert` directly with fixed run counts totalling ([\d,]+) per run/.exec(text), [totals.directLegacyCases, totals.directFixedInputs])
    compare(README_PAGE, 'deterministic checks', /The remaining (\d+) checks are deterministic/.exec(text), [totals.deterministicChecks])
    compare(README_PAGE, 'full-run totals', /\*\*([\d,]+) inputs\*\*, and a full green long-tier run \*\*([\d,]+) inputs\*\*/.exec(text), [totals.prInputs, totals.longInputs])
  }

  const closureText = read(CLOSURE_PAGE, overrides.closureText)
  if (closureText !== null) {
    const text = normalizeSpace(closureText)
    compare(CLOSURE_PAGE, 'files/cases', /\*\*(\d+) files \/ (\d+) cases\*\*/.exec(text), [totals.files, totals.cases])
    compare(CLOSURE_PAGE, 'harness-registered cases', /(\d+) register through `runProperty`/.exec(text), [totals.harnessCases])
    compare(CLOSURE_PAGE, 'legacy direct cases and fixed inputs', /the (\d+) older `plan-\*` cases call `fc\.assert` directly with fixed run counts totalling ([\d,]+) per run/.exec(text), [totals.directLegacyCases, totals.directFixedInputs])
    compare(CLOSURE_PAGE, 'deterministic checks', /the remaining (\d+) are deterministic static\/frozen assertions/.exec(text), [totals.deterministicChecks])
    compare(CLOSURE_PAGE, 'PR tier arithmetic', /PR-tier run generates (\d+) × (\d+) seeds × ([\d,]+) runs \+ ([\d,]+) = \*\*([\d,]+) inputs\*\*/.exec(text), [totals.harnessCases, tier.pr.seeds, tier.pr.runsPerSeed, totals.directFixedInputs, totals.prInputs])
    compare(CLOSURE_PAGE, 'long tier arithmetic', /long-tier run (\d+) × ([\d,]+) \+ ([\d,]+) = \*\*([\d,]+) inputs\*\*/.exec(text), [totals.harnessCases, tier.long.runsPerSeed, totals.directFixedInputs, totals.longInputs])
  }

  return problems
}

/** Compact one-line inventory report used by the guard test diagnostics. */
export function formatInventory(inventory) {
  const totals = inventory.totals
  return [
    `${totals.files} files / ${totals.cases} cases =`,
    `${totals.harnessCases} harness (PR ${inventory.tier.pr.seeds} seeds × ${inventory.tier.pr.runsPerSeed} runs = ${totals.harnessPrInputs}; long ${inventory.tier.long.seeds} × ${inventory.tier.long.runsPerSeed} = ${totals.harnessLongInputs})`,
    `+ ${totals.directLegacyCases} direct legacy fixed-run cases (${totals.directFixedInputs} inputs per tier)`,
    `+ ${totals.deterministicChecks} deterministic checks;`,
    `PR total ${totals.prInputs}, long total ${totals.longInputs}`,
  ].join(' ')
}
