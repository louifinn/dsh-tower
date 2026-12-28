// Machine-check the CI contract for .github/workflows/test.yml (#M72).
// Run: node scripts/check-workflow.mjs [--json] [--root <dir>]
//
// The workflow is the published claim about how a change is gated. This gate
// keeps that claim tied to `npm run check`, to the runtime the package
// supports, and to the four branch-protection context names (the completed
// cutover: `mount` plus the three canonical legs, docs/operations/ci.md). It
// is deliberately string/structure based: no runtime dependency, and a
// tampered workflow text is testable in memory (tests/workflow-contract.test.mjs).
//
// Every action is pinned to a 40-hex commit SHA with a `# vX.Y.Z` comment, and
// the concurrency group is event-qualified so the nightly schedule has its own
// group. Both rules have contract tests outside this file
// (tests/workflow-contract.test.mjs, tests/mount-smoke.test.mjs,
// tests/live-harness.test.mjs), so the pin/cancellation guarantees cannot be
// weakened by editing only one side.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const WORKFLOW_FILE = '.github/workflows/test.yml'

// Branch protection on `main` requires these context strings byte for byte.
// The two-step cutover is complete (docs/operations/ci.md): the legacy
// `test (22)`-style contexts are gone, and these four are the contract.
export const MOUNT_CONTEXT = 'mount'
export const SUPPORTED_CONTEXTS = ['test (24.9)', 'test (25)', 'test (24.9, windows)']
export const REQUIRED_CONTEXTS = [MOUNT_CONTEXT, ...SUPPORTED_CONTEXTS]
export const SUPPORTED_NODES = {
  'test (24.9)': '24.9',
  'test (25)': '25',
  'test (24.9, windows)': '24.9',
}
export const SUPPORTED_OS = {
  'test (24.9)': 'ubuntu-latest',
  'test (25)': 'ubuntu-latest',
  'test (24.9, windows)': 'windows-latest',
}

const SHA = /^[0-9a-f]{40}$/
const VERSION_COMMENT = /^v\d+\.\d+\.\d+$/

// #M79: actions/checkout on a tag push fetches the tag's commit into
// refs/tags/<name> (`+<commit>:refs/tags/<name>` with fetch-tags: false), which
// replaces the annotated tag object with a lightweight ref before the release
// check runs. The canonical job must fetch the tag ref itself, force-updating
// it, so that `<repo> origin +refs/tags/<name>:refs/tags/<name>` wins over the
// checkout's commit-to-tag refspec. Tag mode then keeps refusing a genuine
// lightweight tag: the restore writes the same commit and `git cat-file -t`
// still reports `commit`.
const TAG_REFSPEC = '+refs/tags/${GITHUB_REF_NAME}:refs/tags/${GITHUB_REF_NAME}'

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Remove a trailing ` # comment`, respecting single/double quoted spans. */
function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote !== null) {
      if (ch === quote && line[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

/** A YAML scalar in the subset this file uses. */
function parseScalar(raw) {
  const value = raw.trim()
  if (value === '') return ''
  if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))) {
    return value.slice(1, -1)
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+$/.test(value)) return Number(value)
  return value
}

const linesOf = (text) => text.split(/\r?\n/)

/** Split the `jobs:` section into job id -> { id, line, lines, text }. */
function parseJobs(text) {
  const lines = linesOf(text)
  const at = lines.findIndex((line) => /^jobs:\s*$/.test(line))
  const jobs = {}
  if (at < 0) return jobs
  let current = null
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^[^\s#]/.test(line)) break
    const start = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line)
    if (start) {
      current = { id: start[1], line: i + 1, lines: [line] }
      jobs[current.id] = current
      continue
    }
    if (current) current.lines.push(line)
  }
  for (const job of Object.values(jobs)) job.text = job.lines.join('\n')
  return jobs
}

/** A job-level field at four-tab indentation (the workflow's job level). */
function jobField(job, name) {
  const match = new RegExp(`^ {4}${escapeRe(name)}:\\s*(.*)$`, 'm').exec(job.text)
  return match ? parseScalar(stripComment(match[1] ?? '')) : null
}

/** A block sequence under a job-level `needs:` (inline `[a, b]` also accepted). */
function jobList(job, name) {
  const inline = jobField(job, name)
  if (typeof inline === 'string' && inline.startsWith('[') && inline.endsWith(']')) {
    return inline
      .slice(1, -1)
      .split(',')
      .map((item) => parseScalar(stripComment(item)))
      .filter((item) => item !== '')
  }
  const at = job.lines.findIndex((line) => new RegExp(`^ {4}${escapeRe(name)}:\\s*$`).test(line))
  if (at < 0) return []
  const out = []
  for (let i = at + 1; i < job.lines.length; i++) {
    const item = /^ {6}- (.+)$/.exec(job.lines[i])
    if (!item) {
      if (job.lines[i].trim() === '' || /^\s*#/.test(job.lines[i])) continue
      break
    }
    out.push(parseScalar(stripComment(item[1])))
  }
  return out
}

/** Read a nested map at `indent + 2` below the line `indent: key` that starts at `at`. */
function readMap(lines, at, indent) {
  const map = {}
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const entry = new RegExp(`^ {${indent + 2}}([A-Za-z0-9_-]+):\\s*(.*)$`).exec(line)
    if (!entry) break
    map[entry[1]] = parseScalar(stripComment(entry[2]))
  }
  return map
}

/** A literal block scalar whose key line is at `indent`; returns the text and the next line index. */
function blockScalar(lines, at, indent) {
  const body = []
  let base = null
  let i = at + 1
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') {
      body.push('')
      continue
    }
    const lineIndent = line.length - line.trimStart().length
    if (lineIndent <= indent) break
    if (base === null) base = lineIndent
    body.push(line.slice(Math.min(base, lineIndent)))
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop()
  return { value: body.join('\n'), end: i }
}

/** Normalize `   - uses: x` so a step's keys all sit at eight-space indentation. */
function stepLines(rawLines) {
  const lines = rawLines.slice()
  lines[0] = `        ${lines[0].slice(8)}`
  return lines
}

function stepWithMap(lines, key) {
  const at = lines.findIndex((line) => new RegExp(`^ {8}${escapeRe(key)}:\\s*$`).test(line))
  if (at < 0) return {}
  const map = {}
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const entry = /^ {10}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!entry) break
    const raw = stripComment(entry[2]).trim()
    if (raw === '|' || raw === '>') {
      const block = blockScalar(lines, i, 10)
      map[entry[1]] = block.value
      i = block.end - 1
      continue
    }
    map[entry[1]] = parseScalar(raw)
  }
  return map
}

/** Parse one step: { name, uses, usesComment, run, if, with, env, line, text }. */
function parseStep(rawLines) {
  const lines = stepLines(rawLines)
  const find = (key) => {
    const at = lines.findIndex((line) => new RegExp(`^ {8}${escapeRe(key)}:\\s*(.*)$`).test(line))
    if (at < 0) return null
    const raw = new RegExp(`^ {8}${escapeRe(key)}:\\s*(.*)$`).exec(lines[at])[1] ?? ''
    return { at, raw: stripComment(raw).trim() }
  }
  const uses = find('uses')
  const name = find('name')
  const ifField = find('if')
  const run = find('run')
  let usesRef = null
  let usesComment = ''
  if (uses) {
    const match = /^(\S+)(?:\s+#\s*(.*))?$/.exec(uses.raw)
    if (match) {
      usesRef = match[1]
      usesComment = (match[2] ?? '').trim()
    }
  }
  let runValue = null
  if (run) runValue = run.raw === '|' || run.raw === '>' ? blockScalar(lines, run.at, 8).value : run.raw
  return {
    name: name ? parseScalar(name.raw) : null,
    uses: usesRef,
    usesComment,
    run: runValue,
    if: ifField ? parseScalar(ifField.raw) : null,
    with: stepWithMap(lines, 'with'),
    env: stepWithMap(lines, 'env'),
    text: lines.join('\n'),
  }
}

/** The ordered steps of a job. */
function parseSteps(job) {
  const at = job.lines.findIndex((line) => /^ {4}steps:\s*$/.test(line))
  if (at < 0) return []
  const starts = []
  for (let i = at + 1; i < job.lines.length; i++) {
    if (/^ {6}- \S/.test(job.lines[i])) starts.push(i)
  }
  const steps = []
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : job.lines.length
    steps.push(parseStep(job.lines.slice(starts[k], end)))
  }
  return steps
}

/** The `matrix.include` entries of a job, in order. */
function matrixEntries(job) {
  const at = job.lines.findIndex((line) => /^ {8}include:\s*$/.test(line))
  if (at < 0) return []
  const entries = []
  let current = null
  for (let i = at + 1; i < job.lines.length; i++) {
    const line = job.lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const start = /^ {10}- (.*)$/.exec(line)
    if (start) {
      if (current) entries.push(current)
      current = {}
      const key = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(start[1])
      if (key) current[key[1]] = parseScalar(stripComment(key[2]))
      continue
    }
    const continuation = /^ {12}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (continuation && current) {
      current[continuation[1]] = parseScalar(stripComment(continuation[2]))
      continue
    }
    break
  }
  if (current) entries.push(current)
  return entries
}

/** Every `uses:` reference in the workflow, with its inline comment and line number. */
function actionUses(text) {
  const out = []
  linesOf(text).forEach((line, index) => {
    const match = /^\s*(?:- )?uses:\s*(\S+)(?:\s+#\s*(.*))?\s*$/.exec(line)
    if (match) out.push({ line: index + 1, uses: match[1], comment: (match[2] ?? '').trim() })
  })
  return out
}

/** The failing-job list the nightly reporter builds from the Actions jobs API. */
function evaluateNightlyReporter(job, problems) {
  const condition = String(jobField(job, 'if') ?? '')
  if (!/always\(\)/.test(condition)) {
    problems.push('nightly failure: the reporter must use always() so it still runs after a failure')
  }
  if (!/github\.event_name == 'schedule'/.test(condition)) {
    problems.push('nightly failure: the reporter must be schedule-only (github.event_name == \'schedule\')')
  }
  if (!/contains\(needs\.\*\.result, 'failure'\)/.test(condition)) {
    problems.push('nightly failure: the reporter condition must test contains(needs.*.result, \'failure\')')
  }
  const needs = jobList(job, 'needs')
  for (const id of ['canonical', 'mount']) {
    if (!needs.includes(id)) problems.push(`nightly failure: needs must include "${id}"`)
  }
  const at = job.lines.findIndex((line) => /^ {4}permissions:\s*$/.test(line))
  const permissions = at < 0 ? {} : readMap(job.lines, at, 4)
  if (permissions.issues !== 'write') problems.push('nightly failure: the job must grant issues: write')
  if (permissions.actions !== 'read') problems.push('nightly failure: the job must grant actions: read to name failing jobs')
  if (permissions.contents !== 'read') problems.push('nightly failure: the job must keep contents: read')
  const steps = parseSteps(job)
  const text = steps.map((step) => step.text).join('\n')
  const required = [
    ['gh api', 'call the Actions jobs API'],
    ['.jobs[]', 'iterate the run jobs'],
    ['conclusion ==', 'select failed jobs'],
    ['gh issue list', 'find the existing issue'],
    ['gh issue comment', 'update the existing issue'],
    ['gh issue create', 'open the issue when absent'],
    ['github.token', 'use the workflow token'],
    ['github.run_id', 'link the run URL'],
    ['github.server_url', 'build the run URL'],
    ['Nightly test workflow failure', 'keep one stable issue title'],
  ]
  for (const [needle, why] of required) {
    if (!text.includes(needle)) problems.push(`nightly failure: reporter must ${why} (missing ${JSON.stringify(needle)})`)
  }
}

function evaluatePermissions(text, jobs, problems) {
  const lines = linesOf(text)
  const at = lines.findIndex((line) => /^permissions:\s*$/.test(line))
  if (at < 0) {
    problems.push('permissions: the workflow must declare a least-privilege top-level permissions block')
  } else {
    const permissions = readMap(lines, at, 0)
    const keys = Object.keys(permissions)
    if (keys.length !== 1 || permissions.contents !== 'read') {
      problems.push(`permissions: top-level permissions must be exactly "contents: read"; found ${JSON.stringify(permissions)}`)
    }
  }
  for (const job of Object.values(jobs)) {
    if (job.id === 'nightly-failure') continue
    const overrideAt = job.lines.findIndex((line) => /^ {4}permissions:\s*$/.test(line))
    if (overrideAt < 0) continue
    // #323: the canonical job needs the Actions API to authenticate the
    // tag-push release check with the workflow token. Job-level permissions
    // replace the workflow default, so the job must restate `contents: read`
    // and may add only `actions: read`; any other override stays rejected.
    if (job.id === 'canonical') {
      const permissions = readMap(job.lines, overrideAt, 4)
      const keys = Object.keys(permissions).sort()
      if (keys.length !== 2 || permissions.actions !== 'read' || permissions.contents !== 'read') {
        problems.push(
          'permissions: the canonical job\'s job-level permissions must be exactly "contents: read" and "actions: read"; ' +
            `found ${JSON.stringify(permissions)}`,
        )
      }
      continue
    }
    problems.push(`permissions: only the nightly failure reporter may override top-level permissions (job "${job.id}")`)
  }
}

function evaluateConcurrency(text, problems) {
  const lines = linesOf(text)
  const at = lines.findIndex((line) => /^concurrency:\s*$/.test(line))
  if (at < 0) {
    problems.push('concurrency: the workflow must declare a per-ref concurrency group')
    return
  }
  const concurrency = readMap(lines, at, 0)
  if (typeof concurrency.group !== 'string' || !concurrency.group.includes('github.ref')) {
    problems.push('concurrency: group must be per-ref (include github.ref)')
  }
  if (typeof concurrency.group !== 'string' || !concurrency.group.includes('github.event_name')) {
    problems.push(
      'concurrency: group must distinguish the schedule from pushes/PRs (include github.event_name) so a push cannot cancel an in-flight nightly run',
    )
  }
  const cancel = String(concurrency['cancel-in-progress'] ?? '')
  for (const token of ['github.event_name', "'push'", "'pull_request'"]) {
    if (!cancel.includes(token)) {
      problems.push(`concurrency: cancel-in-progress must be limited to pushes/PRs (missing ${token})`)
    }
  }
}

function evaluateActionPins(text, problems) {
  let pinned = 0
  for (const entry of actionUses(text)) {
    const at = entry.uses.lastIndexOf('@')
    if (at < 0) {
      problems.push(`action pin: ${entry.uses} (line ${entry.line}) has no ref`)
      continue
    }
    const action = entry.uses.slice(0, at)
    const ref = entry.uses.slice(at + 1)
    if (!SHA.test(ref)) {
      problems.push(
        `action pin: ${entry.uses} (line ${entry.line}) is not pinned to a 40-hex commit SHA; ` +
          `pin ${action} by commit and record its version in a "# vX.Y.Z" comment`,
      )
      continue
    }
    pinned += 1
    if (!VERSION_COMMENT.test(entry.comment)) {
      problems.push(`action pin: ${entry.uses} (line ${entry.line}) is SHA-pinned but needs a "# vX.Y.Z" version comment`)
    }
  }
  return pinned
}

function evaluateArtifacts(jobs, problems) {
  for (const job of Object.values(jobs)) {
    for (const step of parseSteps(job)) {
      if (!step.uses || !step.uses.startsWith('actions/upload-artifact@')) continue
      const days = Number(step.with['retention-days'])
      if (!Number.isInteger(days) || days < 1 || days > 14) {
        problems.push(`artifact retention: job "${job.id}" step "${step.name ?? step.uses}" must set retention-days between 1 and 14`)
      }
    }
  }
}

function evaluateNpmCache(jobs, problems) {
  for (const job of Object.values(jobs)) {
    const steps = parseSteps(job)
    const installs = steps.some((step) => typeof step.run === 'string' && /^npm ci\b/.test(step.run))
    if (!installs) continue
    const setup = steps.find((step) => step.uses && step.uses.startsWith('actions/setup-node@'))
    if (!setup) {
      problems.push(`setup-node cache: job "${job.id}" runs npm ci without an actions/setup-node step`)
    } else if (setup.with.cache !== 'npm') {
      problems.push(`setup-node cache: job "${job.id}" must set cache: npm on its setup-node step`)
    }
  }
}

function evaluateSupportedNodes(jobs, problems) {
  for (const job of Object.values(jobs)) {
    for (const step of parseSteps(job)) {
      if (!step.uses || !step.uses.startsWith('actions/setup-node@')) continue
      const node = step.with['node-version']
      if (typeof node !== 'string' || node.includes('${{')) continue
      if (!['24.9', '25'].includes(node)) {
        problems.push(`node matrix: job "${job.id}" runs on unsupported Node ${node} (supported: 24.9, 25)`)
      }
    }
  }
}

function evaluateRequiredContexts(jobs, problems) {
  if (jobs.test) {
    problems.push(
      'required context: the frozen legacy job "test" must stay deleted; the canonical job reports every required context',
    )
  }
  const mount = jobs.mount
  if (!mount || String(jobField(mount, 'name') ?? '') !== MOUNT_CONTEXT) {
    problems.push(`required context: the required "${MOUNT_CONTEXT}" job context is missing`)
  }
  const canonical = Object.values(jobs).find((job) => {
    const labels = matrixEntries(job).map((entry) => String(entry.label))
    return SUPPORTED_CONTEXTS.every((label) => labels.includes(label))
  })
  if (!canonical) {
    problems.push(`required context: the workflow must report the canonical contexts ${JSON.stringify(SUPPORTED_CONTEXTS)}`)
    return
  }
  const labels = matrixEntries(canonical).map((entry) => String(entry.label))
  if (JSON.stringify(labels) !== JSON.stringify(SUPPORTED_CONTEXTS)) {
    problems.push(
      `required context: the canonical matrix must be exactly ${JSON.stringify(SUPPORTED_CONTEXTS)}, found ${JSON.stringify(labels)}`,
    )
  }
}

/**
 * #M79: the tag push leg must restore the pushed tag ref after checkout and
 * before the release check. Keep this a hard rule: without the step the release
 * check turns a legitimately annotated release tag into `tag-lightweight`, and
 * after it the same step would be dead code.
 */
function evaluateTagPreservation(steps, releaseCheck, problems) {
  const restores = steps.filter(
    (step) => typeof step.run === 'string' && /^git fetch\s+--force\s+origin\s/.test(step.run.trim()),
  )
  if (restores.length === 0) {
    problems.push(
      `tag preservation: the canonical job must re-fetch the pushed tag ref ` +
        `(git fetch --force origin "${TAG_REFSPEC}") before "npm run release:check"; ` +
        'actions/checkout fetches the tag commit and leaves a lightweight ref that the release check refuses',
    )
    return
  }
  if (restores.length > 1) {
    problems.push(`tag preservation: expected exactly one tag restore fetch step, found ${restores.length}`)
  }
  const step = restores[0]
  if (!step.run.includes(TAG_REFSPEC)) {
    problems.push(
      `tag preservation: the restore step must fetch ${JSON.stringify(TAG_REFSPEC)} by ref, ` +
        'not a commit SHA (a commit fetch writes the lightweight tag back)',
    )
  }
  const condition = String(step.if ?? '')
  if (!/matrix\.release/.test(condition) || !/github\.ref_type == 'tag'/.test(condition)) {
    problems.push(
      "tag preservation: the restore step must be gated by matrix.release and github.ref_type == 'tag' " +
        'so it only runs on the tag-check release leg',
    )
  }
  const releaseAt = releaseCheck ? steps.indexOf(releaseCheck) : -1
  if (releaseAt < 0) {
    problems.push('tag preservation: the canonical job must run "npm run release:check" after the tag restore step')
  } else if (steps.indexOf(step) > releaseAt) {
    problems.push('tag preservation: the annotated tag restore step must run before "npm run release:check"')
  }
}

function evaluateCanonicalGate(jobs, problems) {
  const canonical = Object.values(jobs).find((job) => {
    const labels = matrixEntries(job).map((entry) => String(entry.label))
    return labels.length === SUPPORTED_CONTEXTS.length && SUPPORTED_CONTEXTS.every((label) => labels.includes(label))
  })
  if (!canonical) {
    problems.push(`canonical gate: no job carries the supported contexts ${JSON.stringify(SUPPORTED_CONTEXTS)}`)
    return false
  }
  if (!String(jobField(canonical, 'name') ?? '').includes('matrix.label')) {
    problems.push('canonical gate: the canonical job must take its context from matrix.label')
  }
  const entries = matrixEntries(canonical)
  for (const entry of entries) {
    const label = String(entry.label)
    if (SUPPORTED_NODES[label] !== undefined && String(entry.node) !== SUPPORTED_NODES[label]) {
      problems.push(`node matrix: canonical leg "${label}" must run Node ${SUPPORTED_NODES[label]}, found ${entry.node}`)
    }
    if (SUPPORTED_OS[label] !== undefined && entry.os !== SUPPORTED_OS[label]) {
      problems.push(`node matrix: canonical leg "${label}" must run on ${SUPPORTED_OS[label]}, found ${entry.os}`)
    }
    const expectsExtras = label === 'test (24.9)'
    if (entry.release !== expectsExtras) {
      problems.push(`canonical gate: canonical leg "${label}" must set release: ${expectsExtras} (the Node-24-only extras)` )
    }
  }
  const steps = parseSteps(canonical)
  const checkout = steps.find((step) => step.uses && step.uses.startsWith('actions/checkout@'))
  if (!checkout) {
    problems.push('canonical gate: the canonical job must check out the repository')
  } else if (Number(checkout.with['fetch-depth']) !== 0) {
    problems.push(
      'canonical gate: the canonical checkout must set fetch-depth: 0 so "npm run release:check" sees tags and keeps its previous-tag baseline',
    )
  }
  const runSteps = steps.filter((step) => typeof step.run === 'string')
  const exact = (command) => runSteps.filter((step) => step.run.trim() === command)
  const check = exact('npm run check')
  if (check.length !== 1) {
    problems.push(`canonical gate: the canonical job must run "npm run check" exactly once, found ${check.length}`)
  }
  const install = runSteps.filter((step) => /^npm ci\b/.test(step.run.trim()))
  if (install.length !== 1) {
    problems.push(`canonical gate: the canonical job must run "npm ci" exactly once, found ${install.length}`)
  }
  const extras = [
    { command: 'npm run release:check', text: 'Release check' },
    { command: 'npm run test:coverage', text: 'Coverage (Node 24.9)' },
  ]
  for (const extra of extras) {
    const found = exact(extra.command)
    if (found.length !== 1) {
      problems.push(`canonical gate: the canonical job must run "${extra.command}" exactly once, found ${found.length}`)
    } else if (String(found[0].if ?? '') !== 'matrix.release') {
      problems.push(`canonical gate: "${extra.command}" must be gated by matrix.release so it stays Node-24-only`)
    }
  }
  const liveCheck = runSteps.filter((step) => step.run.includes('npm run test:live -- --check'))
  if (liveCheck.length !== 1) {
    problems.push(`canonical gate: the canonical job must run the live harness check exactly once, found ${liveCheck.length}`)
  } else if (String(liveCheck[0].if ?? '') !== 'matrix.release') {
    problems.push('canonical gate: the live harness check must be gated by matrix.release so it stays Node-24-only')
  }
  evaluateTagPreservation(steps, exact('npm run release:check')[0], problems)
  const reimplemented = runSteps.filter((step) =>
    /^npm (test|run (test:property|support:check|docs:check|pack:check|surface:check|blockers:check|shape:audit|architecture:check|types:|domain:check|bench:tools|perf:gate))/.test(
      step.run.trim(),
    ),
  )
  if (reimplemented.length > 0) {
    problems.push(
      `canonical gate: the canonical job must not reimplement gate steps; found ${JSON.stringify(reimplemented.map((step) => step.run.trim()))}`,
    )
  }
  return true
}

/**
 * #348: the separate performance job. It is not one of the required canonical
 * contexts and must never live inside `npm run check`; it runs the bounded #347
 * benchmark once, then the dual gate against the committed baseline. The
 * shared-runner job enforces the coarse ceiling plus baseline-regression
 * tolerance only: it must not name the precise sync SLO target, must not pass
 * a wildcard waiver, and any waiver id may only come from the explicitly
 * referenced PERF_WAIVER_IDS repository variable. A scheduled/manual precision
 * report is advisory only and never feeds a gate in the same job.
 */
function evaluatePerfJob(jobs, problems) {
  const perf = jobs.perf
  if (!perf) {
    problems.push('perf gate: the workflow must keep a separate "perf" job that runs the benchmark and the dual perf gate')
    return false
  }
  if (String(jobField(perf, 'name') ?? '') !== 'perf') {
    problems.push('perf gate: the perf job must report the "perf" context')
  }
  const timeout = jobField(perf, 'timeout-minutes')
  if (typeof timeout !== 'number' || timeout < 1 || timeout > 60) {
    problems.push('perf gate: the perf job must stay bounded with timeout-minutes between 1 and 60')
  }
  const steps = parseSteps(perf)
  const runSteps = steps.filter((step) => typeof step.run === 'string')
  const allBench = runSteps.filter((step) => /^npm run bench:tools\b/.test(step.run.trim()))
  const bench = allBench.filter((step) => !step.if)
  if (bench.length !== 1) {
    problems.push(`perf gate: the perf job must run the ungated "npm run bench:tools" exactly once, found ${bench.length}`)
  } else {
    const command = bench[0].run.trim()
    if (!/--reps 15\b/.test(command) || !/--warmup 2\b/.test(command)) {
      problems.push(
        'perf gate: the bounded perf benchmark must use the baseline measurement configuration (--reps 15 --warmup 2) so its report matches the committed baseline measurement',
      )
    }
    if (!/--json\b/.test(command)) {
      problems.push('perf gate: the bounded perf benchmark must write a --json report for the gate')
    }
  }
  const gateSteps = runSteps.filter((step) => /^npm run perf:gate\b/m.test(step.run))
  if (gateSteps.length !== 1) {
    problems.push(`perf gate: the perf job must run "npm run perf:gate" exactly once, found ${gateSteps.length}`)
  } else {
    const gateStep = gateSteps[0]
    const gate = gateStep.run
    if (bench.length === 1 && runSteps.indexOf(gateStep) < runSteps.indexOf(bench[0])) {
      problems.push('perf gate: the perf job must run the benchmark before the gate')
    }
    if (!/^npm run perf:gate -- /m.test(gate)) {
      problems.push('perf gate: the perf gate step must invoke "npm run perf:gate -- <options>" directly')
    }
    if (!/PERF_WAIVER_IDS:\s*\$\{\{\s*vars\.PERF_WAIVER_IDS\s*\}\}/.test(gateStep.text)) {
      problems.push('perf gate: waiver ids may only come from the explicitly referenced PERF_WAIVER_IDS repository variable')
    }
    if (/--waiver\s+["']?[^\s"'$]*[*?]/.test(gate)) {
      problems.push('perf gate: wildcard or blanket waivers are not allowed in the perf job')
    }
  }
  for (const step of allBench) {
    if (step === bench[0]) continue
    const condition = String(step.if ?? '')
    if (!/github\.event_name == 'schedule'/.test(condition) || !/github\.event_name == 'workflow_dispatch'/.test(condition)) {
      problems.push('perf gate: the extra precision benchmark must be limited to schedule/manual runs as advisory evidence')
    }
    if (/perf:gate\b/.test(step.run) || /--record-latest\b/.test(step.run)) {
      problems.push('perf gate: the scheduled precision report must stay advisory and must not be gated')
    }
  }
  if (/syncP99TargetMs\b/.test(perf.text)) {
    problems.push('perf gate: the shared-runner perf job must not assert the precise sync SLO target (perf.syncP99TargetMs)')
  }
  // #417: the job's runner class is part of the committed baseline contract.
  // The benchmark must see the same runner label as the baseline capture; a
  // runner label/image change needs a deliberate baseline recapture instead of
  // silently comparing across classes. Do not assert Windows here: only the
  // recorded CI class (ubuntu-latest) has a committed CI capture.
  if (String(jobField(perf, 'runs-on') ?? '') !== 'ubuntu-latest') {
    problems.push('perf gate: the perf job must stay on the recorded CI runner class (runs-on: ubuntu-latest) so its report matches the committed same-class baseline')
  }
  if (!/^ {4}env:\s*$/m.test(perf.text) || !/DSH_PERF_RUNNER_LABEL:\s*ubuntu-latest\b/.test(perf.text)) {
    problems.push('perf gate: the perf job must declare DSH_PERF_RUNNER_LABEL: ubuntu-latest so the harness records its runner class for the committed baseline')
  }
  // Threshold policy stays in resolved config; no runner-class tolerance
  // override or hard-coded gate threshold may appear in the job.
  if (/baselineRegressionTolerancePct\s*[:=]|ciCoarseCeilingMs\s*[:=]/.test(perf.text)) {
    problems.push('perf gate: the perf job must not hard-code or override gate tolerances outside the resolved perf config')
  }
  return true
}

function evaluateTriggers(text, problems) {
  const start = text.indexOf('on:')
  const end = text.indexOf('\njobs:')
  const on = start >= 0 && end > start ? text.slice(start, end) : ''
  for (const trigger of ['push', 'pull_request', 'schedule', 'workflow_dispatch']) {
    if (!new RegExp(`^ {2}${trigger}:`, 'm').test(on)) problems.push(`triggers: the workflow must keep the ${trigger} trigger`)
  }
  if (!/cron: '\d+ \d+ \* \* \*'/.test(on)) problems.push('triggers: the schedule must keep a daily cron')
}

function evaluateName(text, problems) {
  if (!/^name: test\s*$/m.test(text)) problems.push('workflow name: the workflow must stay named "test"')
}

/**
 * Evaluate the workflow text. Returns { ok, problems, facts }.
 * `problems` is empty on success; each entry names the contract it broke.
 */
export function evaluateWorkflow(text) {
  const problems = []
  evaluateName(text, problems)
  evaluateTriggers(text, problems)
  const jobs = parseJobs(text)
  evaluatePermissions(text, jobs, problems)
  evaluateConcurrency(text, problems)
  const pinned = evaluateActionPins(text, problems)
  evaluateArtifacts(jobs, problems)
  evaluateNpmCache(jobs, problems)
  evaluateSupportedNodes(jobs, problems)
  evaluateRequiredContexts(jobs, problems)
  const canonical = evaluateCanonicalGate(jobs, problems)
  const perfJob = evaluatePerfJob(jobs, problems)
  const nightly = jobs['nightly-failure']
  if (!nightly) {
    problems.push('nightly failure: the "nightly-failure" job is missing')
  } else {
    evaluateNightlyReporter(nightly, problems)
  }
  return {
    ok: problems.length === 0,
    problems,
    facts: {
      canonicalLegs: SUPPORTED_CONTEXTS,
      requiredContexts: REQUIRED_CONTEXTS,
      pinnedActions: pinned,
      nightlyFailureJob: Boolean(nightly),
      canonicalJob: canonical,
      perfJob,
    },
  }
}

/** The package wiring: workflow:check exists and runs inside npm run check. */
export function evaluatePackageWire(pkg) {
  const problems = []
  const scripts = pkg?.scripts ?? {}
  if (scripts['workflow:check'] !== 'node scripts/check-workflow.mjs') {
    problems.push('package.json: script "workflow:check" must be "node scripts/check-workflow.mjs"')
  }
  // #348: the heavy benchmark and the perf gate are opt-in/CI-job-only, never
  // part of the canonical check or test chains.
  if (scripts['perf:gate'] !== 'node scripts/perf-gate.mjs') {
    problems.push('package.json: script "perf:gate" must be "node scripts/perf-gate.mjs"')
  }
  const chain = String(scripts.check ?? '')
    .split('&&')
    .map((step) => step.trim())
    .filter(Boolean)
  for (const heavy of ['npm run bench:tools', 'npm run perf:gate']) {
    if (chain.includes(heavy)) {
      problems.push(`package.json: "check" must not include "${heavy}" (the heavy benchmark and perf gate stay in the separate CI perf job)`)
    }
  }
  const testChain = String(scripts.test ?? '')
  if (/bench:tools|perf:gate|bench-tools|perf-gate/.test(testChain)) {
    problems.push('package.json: "test" must not include the heavy benchmark or perf gate')
  }
  const wired = chain.indexOf('npm run workflow:check')
  if (wired < 0) {
    problems.push('package.json: "check" must include "npm run workflow:check"')
  } else {
    if (chain.filter((step) => step === 'npm run workflow:check').length !== 1) {
      problems.push('package.json: "check" must include "npm run workflow:check" exactly once')
    }
    const support = chain.indexOf('npm run support:check')
    const docs = chain.indexOf('npm run docs:check')
    if (support >= 0 && wired < support) problems.push('package.json: "npm run workflow:check" must run after "npm run support:check"')
    if (docs >= 0 && wired > docs) problems.push('package.json: "npm run workflow:check" must run before "npm run docs:check"')
  }
  return { ok: problems.length === 0, problems }
}

/** Read the repository's workflow and package wiring and evaluate both. */
export function checkRepository(root = ROOT) {
  const text = fs.readFileSync(path.join(root, WORKFLOW_FILE), 'utf8')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const workflow = evaluateWorkflow(text)
  const wire = evaluatePackageWire(pkg)
  return { ok: workflow.ok && wire.ok, problems: [...workflow.problems, ...wire.problems], facts: workflow.facts }
}

function main() {
  const rootArg = process.argv.indexOf('--root')
  const root = rootArg > 0 ? path.resolve(process.argv[rootArg + 1]) : ROOT
  const json = process.argv.includes('--json')
  let result
  try {
    result = checkRepository(root)
  } catch (error) {
    console.error(`workflow check: ${String(error?.message ?? error)}`)
    process.exitCode = 1
    return
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(`workflow check: ${problem}`)
    process.exitCode = 1
    return
  }
  if (!json) {
    const { facts } = result
    console.log(
      `workflow check: ${facts.canonicalLegs.length} canonical legs run "npm run check" once; ` +
        `${facts.requiredContexts.length} required contexts (mount plus the canonical legs); ` +
        `${facts.pinnedActions} actions SHA-pinned; nightly failure issue job present; perf gate job present`,
    )
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
