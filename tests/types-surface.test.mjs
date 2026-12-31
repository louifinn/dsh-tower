import './helpers/ptc-stub.mjs'
// Type-surface integrity (#115).
//
// The checked program is derived from the shipped program:
//
//   * `npm run types:coverage` fails when a shipped runtime `.js` file is
//     outside the tsc program (an extra program file such as a test or a
//     declaration is expected and allowed);
//   * `npm run docs:check:generated:types` fails when the generated
//     vocabulary block in types/index.d.ts drifts from the runtime constants;
//   * `npm run types:strict:check` fails when the noImplicitAny ratchet loses
//     a pinned file, grows without recording it, or misses a seed-tier file.
//
// Each rule is proven with a fixture that seeds the failure, so the gate cannot
// quietly become a no-op.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  evaluateCoverage,
  expandShipped,
  globToRegExp,
  runtimeJavaScript,
} from '../scripts/types-coverage.mjs'
import {
  END,
  START,
  injectVocabulary,
  vocabularyBlock,
  vocabularyData,
} from '../scripts/generate-types.mjs'
import { ERROR_CODES } from '../domain/errors.js'
import { MISSION_STATUSES, REVIEW_STATUSES } from '../domain/mission.js'
import { WORKTREE_FIELDS, WORKTREE_LINK_FIELDS } from '../domain/state/schema.js'
import { compareLists, invalidEntries } from '../scripts/types-strict.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(args, options = {}) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'types-coverage.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    ...options,
  })
}

function fixture(files, tsconfigInclude) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-types-coverage-'))
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  write(
    'package.json',
    JSON.stringify({ name: 'types-coverage-fixture', version: '0.0.0', files: ['index.js', 'host/*.js', 'ui-bundle/', 'scripts/', 'types/'] }, null, 2),
  )
  write(
    'tsconfig.json',
    JSON.stringify(
      {
        compilerOptions: { allowJs: true, checkJs: true, noEmit: true, types: [] },
        include: tsconfigInclude,
      },
      null,
      2,
    ),
  )
  for (const file of files) write(file, 'export {}\n')
  return dir
}

test('types coverage: the real gate derives the shipped set from package.json and passes', () => {
  const result = run([])
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /shipped runtime \.js files are in the tsc program/)
})

test('types coverage: every root entry point and host module is in the shipped runtime set', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const all = []
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(root, relative || '.'), { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') walk(next)
      } else all.push(next)
    }
  }
  walk('')
  const shipped = expandShipped(pkg.files, all)
  const { runtime } = runtimeJavaScript(shipped)
  for (const file of ['index.js', 'worker.js', 'reviewer.js', 'skills.js']) {
    assert.ok(runtime.includes(file), `${file} must be a shipped runtime file`)
  }
  const hostModules = all.filter((file) => /^host\/[^/]+\.js$/.test(file))
  // #133/#135: capability-board.js and capability-archive.js joined host/. #148:
  // host/preset-survey.js and host/preset-survey-sandbox.js. #154: host/ownership.js.
  // host/authorization.js is the authorization kernel added at this base.
  // W5-A: the tool-registry split added host/tool-runtime.js, host/tool-capabilities.js
  // and host/tool-observers.js; the Host-entry split added host/mode-state.js,
  // host/mode-command.js and host/session-tools.js. #160 added
  // host/tasks-command.js, #164 added host/exposure.js, and #162 added
  // host/ralph-stance.js (the loop sensor) and host/ralph-release.js (the
  // activity-log record). #159: host/acceptance.js (the human acceptance
  // channel), host/capability-artifact.js and host/doctor-acceptance.js (the
  // artifact-acceptance doctor check kept out of the doctor's size ceiling).
  // #218: host/doctor-links.js (the worktree node_modules link audit).
  // #271: host/tool-timing.js (the opt-in per-call timing envelope).
  // #245/#246: host/tool-deadline.js (declared per-tool deadlines and the
  // signal-aware cancellation helpers). #309: host/tool-progress.js (the roster
  // progress sampler behind the stalled verdict). #280: host/tool-inbox.js (the
  // child inbox note wrapper). #329: host/tool-masks.js (the per-agent
  // exposure masks from ADR 0016). #285 added host/tool-cancel-record.js; #348
  // added host/doctor-perf.js (the advisory benchmark-latency doctor row). #349
  // added host/doctor-worktrees.js (bounded worktree probes) and
  // host/inspect-budget.js (shared diff/doctor budgets). #259 added
  // host/job-runtime.js (the durable job runtime and plugin boot identity).
  // #260 added host/mission-discovery.js (the shared discovery validation and
  // runner) and host/repo-code-operations.js (the shared verify/completion
  // pipelines). #262 added host/job-wake.js (pure wake message builder and the
  // guarded optional-agent-registry delivery helper). #269 added
  // host/tower-ui-service.js (the read-only towerUi projection service and its
  // Gateway SRC binding). #360 added host/dsh-go-native.js (the optional
  // read-only dshGo bridge registration and bounded feeds). #365 added host/
  // model-health.js (the bounded inference-health probe). #274 added
  // host/doctor-identity.js, host/mode-identity.js, host/repo-init.js and
  // host/repo-expectations.js (cwd-only workspace identity helpers). #275 added
  // host/git-init-authorization.js (the Host userQuestions approval dialog,
  // same-turn fail-fast memory and pending-marker adoption for autoGitInit).
  // ADR 0025 (#357) added host/auto-event-wake.js (the automatic-event wake
  // handoff and bounded flush). R414 added host/human-answer-events.js (stable
  // human-answer identities and the real question-path event drain), so the
  // live host/ directory carries 63 modules. M323 adds host/ptc-floor.js,
  // host/facade-runtime.js and host/facade-rule.js, so the 3.0.0 directory
  // carried 66. M324 adds host/model-routing.js (Host model-selection/catalog
  // adapters and live tower_script runtime context) and
  // host/doctor-model-routing.js (read-only pool/routes/legacy-key doctor row),
  // so the directory carries 68. M326 adds host/scheduler-runtime.js,
  // host/plan-review-human.js and host/doctor-plan-review.js, so the directory
  // carried 71. #408 adds host/cleanup-runtime.js (the per-plugin debounced
  // automatic cleanup runtime), so the directory carried 72 before #449 added
  // host/plan-confirm-stop.js (the Host confirmed-stop observation boundary),
  // so the directory now carries 73.
  // #451 adds host/plan-recovery.js (Host restart/unknown-liveness catalog
  // observation boundary), so the directory carried 74 modules. #454 adds
  // host/doctor-plan-ownership.js (the read-only operator discrepancy row), so
  // the directory carried 75 modules. #470 adds host/foreground-work.js (the
  // shared foreground gate wrapper for mutating calls), so the directory now
  // carries 76.
  assert.equal(hostModules.length, 76)
  for (const file of hostModules) assert.ok(runtime.includes(file), `${file} must be a shipped runtime file`)
})

test('types coverage: shipped runtime files outside the tsc program fail (fixture)', () => {
  const dir = fixture(['index.js', 'host/a.js', 'host/b.js', 'ui-bundle/client.js', 'scripts/legacy.js', 'types/index.d.ts'], ['index.js', 'host/a.js'])
  try {
    const result = run(['--root', dir])
    assert.notEqual(result.status, 0, 'host/b.js is shipped but not in the program')
    assert.match(result.stderr, /1 shipped runtime \.js file\(s\) are outside the tsc program/)
    assert.match(result.stderr, /- host\/b\.js/)
    assert.doesNotMatch(result.stderr, /ui-bundle/)
    assert.doesNotMatch(result.stderr, /scripts\/legacy\.js/)
  } finally {
    removeTemp(dir)
  }
})

test('types coverage: the program may contain files that are not shipped (fixture)', () => {
  // Extra program files are expected: tests/*.ts, types/*.d.ts and fixtures are
  // checked but never published. Only the missing direction is a failure.
  const dir = fixture(['index.js', 'host/a.js', 'host/b.js'], ['index.js', 'host/a.js', 'host/b.js', 'extra.js'])
  try {
    const result = run(['--root', dir])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /3\/3 shipped runtime \.js files/)
  } finally {
    removeTemp(dir)
  }
})

test('types coverage: an empty tsc program is a configuration failure, not a pass', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-types-empty-'))
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ files: ['index.js'] }))
    fs.writeFileSync(path.join(dir, 'index.js'), 'export {}\n')
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { allowJs: true }, include: ['missing.js'] }))
    const result = run(['--root', dir])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /types coverage: /)
  } finally {
    removeTemp(dir)
  }
})

test('types coverage: glob expansion keeps globs and the non-Node tiers honest', () => {
  const files = ['index.js', 'host/a.js', 'host/nested/b.js', 'domain/x.js', 'domain/deep/y.js', 'ui-bundle/c.js', 'scripts/tool.js']
  assert.deepEqual(expandShipped(['index.js', 'host/*.js', 'domain/**/*.js'], files), [
    'domain/deep/y.js',
    'domain/x.js',
    'host/a.js',
    'index.js',
  ])
  assert.equal(globToRegExp('host/*.js').test('host/nested/b.js'), false)
  assert.equal(globToRegExp('domain/**/*.js').test('domain/x.js'), true)
  const { runtime, excluded } = runtimeJavaScript(files)
  assert.deepEqual(runtime, ['domain/deep/y.js', 'domain/x.js', 'host/a.js', 'host/nested/b.js', 'index.js'])
  assert.deepEqual(excluded.map((entry) => entry.file), ['ui-bundle/c.js', 'scripts/tool.js'])
})

test('types coverage: evaluateCoverage fails only for a shipped file outside the program', () => {
  assert.deepEqual(evaluateCoverage({ runtime: ['a.js', 'b.js'], program: ['a.js', 'test.ts'] }), {
    ok: false,
    missing: ['b.js'],
    checked: 1,
    total: 2,
  })
  assert.deepEqual(evaluateCoverage({ runtime: ['a.js'], program: ['a.js', 'extra.js', 'tests/x.ts'] }), {
    ok: true,
    missing: [],
    checked: 1,
    total: 1,
  })
})

// ---------------------------------------------------------------------------
// #115 step 3: the published vocabulary is generated from the runtime tables.
// ---------------------------------------------------------------------------

function runGenerator(args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'generate-types.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  })
}

test('generated types: the real gate matches the runtime constants', () => {
  const result = runGenerator(['--check'])
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /type vocabulary: 11 aliases \(\d+ error codes\) in sync/)
})

test('generated types: a new ERROR_CODES entry makes the block stale (fixture)', () => {
  const source = fs.readFileSync(path.join(root, 'types', 'index.d.ts'), 'utf8')
  const base = vocabularyData()
  const current = injectVocabulary(source, vocabularyBlock(base))
  assert.equal(current, source, 'the shipped block must match the current catalogs')

  const grown = { ...base, errorCodes: [...base.errorCodes, 'brand-new-code'] }
  const stale = injectVocabulary(source, vocabularyBlock(grown))
  assert.notEqual(stale, source, 'adding an error code must change the generated block')
  assert.match(stale, /'brand-new-code'/)
  // Every runtime code is present in the generated union, not a hand-picked subset.
  for (const code of Object.keys(ERROR_CODES)) assert.ok(stale.includes(`'${code}'`), `${code} must be generated`)
})

test('generated types: vocabulary aliases are derived from the runtime tables', () => {
  const data = vocabularyData()
  const block = vocabularyBlock(data)
  assert.ok(block.includes(START) === false && block.includes(END) === false)
  for (const status of MISSION_STATUSES) assert.ok(block.includes(`'${status}'`), `${status} must be generated`)
  for (const status of REVIEW_STATUSES) assert.ok(block.includes(`'${status}'`), `${status} must be generated`)
  assert.match(block, /export type MissionStatus = /)
  assert.match(block, /export type ReviewStatus =\n {2}\| 'clean'/)
  // Only ERROR_CODES are tool error codes; a blocker code such as
  // `merge-intent-pending` lives in Blocker.code (string), not in ErrorCode.
  assert.ok(!block.includes("'merge-intent-pending'"))
})

// ---------------------------------------------------------------------------
// F103: the persisted worktree record has two publishers — the schema/validator
// side (domain/state/schema.js, enforced by domain/state/semantics.js) and the
// shipped declaration (types/index.d.ts). A field that exists on one side only
// either survives validation while TS cannot see it (the original bug) or is
// promised to consumers while a corrupt record still passes. This gate compares
// the field *names* declared in the interfaces with the exported field lists;
// it deliberately does not hash files, so an unrelated edit never reddens it.
// ---------------------------------------------------------------------------

function interfaceFields(source, name) {
  const match = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(source)
  assert.ok(match, `types/index.d.ts must declare interface ${name}`)
  const body = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const fields = []
  for (const line of body.split('\n')) {
    const member = /^\s*([A-Za-z_$][\w$]*)\??:/.exec(line)
    if (member) fields.push(member[1])
  }
  return fields.sort()
}

function fieldDrift(declared, persisted) {
  return {
    missing: persisted.filter((field) => !declared.includes(field)),
    extra: declared.filter((field) => !persisted.includes(field)),
  }
}

test('schema sync: persisted worktree fields and the declaration agree', () => {
  const source = fs.readFileSync(path.join(root, 'types', 'index.d.ts'), 'utf8')
  assert.deepEqual(fieldDrift(interfaceFields(source, 'MissionWorktree'), WORKTREE_FIELDS), {
    missing: [],
    extra: [],
  })
  assert.deepEqual(fieldDrift(interfaceFields(source, 'MissionWorktreeLink'), WORKTREE_LINK_FIELDS), {
    missing: [],
    extra: [],
  })
  // The gate must redden in both directions; a no-op comparison would let the
  // next persisted field repeat F103 silently.
  const declaredOnly = interfaceFields(
    'export interface MissionWorktree {\n  path: string\n  surprise: string\n}\n',
    'MissionWorktree',
  )
  assert.deepEqual(fieldDrift(declaredOnly, ['path']), { missing: [], extra: ['surprise'] })
  const persistedOnly = interfaceFields('export interface MissionWorktree {\n  path: string\n}\n', 'MissionWorktree')
  assert.deepEqual(fieldDrift(persistedOnly, ['path', 'nodeModulesLink']), { missing: ['nodeModulesLink'], extra: [] })
})

test('generated types: missing markers are a configuration error, not a no-op', () => {
  assert.throws(() => injectVocabulary('export type X = 1\n', 'export type X = 2'), /missing the .* markers/)
})

// ---------------------------------------------------------------------------
// #115 step 4: the noImplicitAny ratchet is explicit and may only grow.
// ---------------------------------------------------------------------------

function runStrict(args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'types-strict.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
  })
}

function strictFixture({ include, manifest, files = [], noImplicitAny = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-types-strict-'))
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  write(
    'tsconfig.strict.json',
    JSON.stringify({ compilerOptions: { noImplicitAny }, include }, null, 2),
  )
  write('scripts/types-strict-manifest.txt', `${manifest.join('\n')}\n`)
  for (const file of new Set([...include, ...files])) write(file, 'export {}\n')
  return dir
}

test('strict ratchet: both configs typecheck and the real gate passes', () => {
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')
  const strict = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.strict.json'], { cwd: root, encoding: 'utf8' })
  assert.equal(strict.status, 0, strict.stdout || strict.stderr)
  const result = runStrict([])
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /12 files pinned, noImplicitAny over domain\/contracts\/\*\*/)
})

test('strict ratchet: the pinned list matches the explicit include list', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'tsconfig.strict.json'), 'utf8'))
  assert.equal(config.compilerOptions.noImplicitAny, true)
  const manifest = fs
    .readFileSync(path.join(root, 'scripts', 'types-strict-manifest.txt'), 'utf8')
    .split('\n')
    .filter(Boolean)
  assert.deepEqual(manifest, [...config.include].sort())
})

test('strict ratchet: losing a pinned file fails even when the list changes (fixture)', () => {
  const dir = strictFixture({ include: ['domain/contracts/a.js'], manifest: ['domain/contracts/a.js', 'domain/contracts/b.js'] })
  try {
    const result = runStrict(['--root', dir])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /domain\/contracts\/b\.js: pinned in scripts\/types-strict-manifest\.txt but no longer checked/)
    assert.match(result.stderr, /the ratchet must not shrink/)
  } finally {
    removeTemp(dir)
  }
})

test('strict ratchet: growing the list without recording it fails (fixture)', () => {
  const dir = strictFixture({ include: ['domain/contracts/a.js', 'domain/contracts/b.js'], manifest: ['domain/contracts/a.js'] })
  try {
    const result = runStrict(['--root', dir])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /domain\/contracts\/b\.js: newly checked but not pinned/)
  } finally {
    removeTemp(dir)
  }
})

test('strict ratchet: a new seed-tier file must be listed (fixture)', () => {
  const dir = strictFixture({ include: ['domain/contracts/a.js'], manifest: ['domain/contracts/a.js'], files: ['domain/contracts/new.js'] })
  try {
    const result = runStrict(['--root', dir])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /domain\/contracts\/new\.js: in the seed tier but not in tsconfig\.strict\.json include/)
  } finally {
    removeTemp(dir)
  }
})

test('strict ratchet: shrinking needs an explicit --allow-shrink (fixture)', () => {
  const dir = strictFixture({ include: ['domain/contracts/a.js'], manifest: ['domain/contracts/a.js', 'domain/contracts/b.js'] })
  try {
    let result = runStrict(['--root', dir, '--write'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /pass --allow-shrink to record a deliberate removal/)

    result = runStrict(['--root', dir, '--write', '--allow-shrink'])
    assert.equal(result.status, 0, result.stderr || result.stdout)
    result = runStrict(['--root', dir])
    assert.equal(result.status, 0, result.stderr || result.stdout)
  } finally {
    removeTemp(dir)
  }
})

test('strict ratchet: the config must set noImplicitAny and stay explicit', () => {
  const dir = strictFixture({ include: ['domain/contracts/a.js'], manifest: ['domain/contracts/a.js'], noImplicitAny: false })
  try {
    const result = runStrict(['--root', dir])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /must set compilerOptions\.noImplicitAny: true explicitly/)
  } finally {
    removeTemp(dir)
  }
  assert.deepEqual(invalidEntries(['domain/**/*.js']), ['domain/**/*.js: the strict list must name explicit files, not a glob'])
  // Absolute on every platform: path.isAbsolute('C:/abs/a.js') is false on POSIX, so build the
  // fixture with the platform's own path module instead of hard-coding a Windows drive path.
  const absoluteFixture = path.resolve('abs/a.js')
  assert.deepEqual(invalidEntries([absoluteFixture]), [`${absoluteFixture}: use a repo-relative path with forward slashes`])
  assert.deepEqual(compareLists({ include: ['a'], manifest: ['a', 'b'] }), { lost: ['b'], grew: [] })
  assert.deepEqual(compareLists({ include: ['a', 'b'], manifest: ['a'] }), { lost: [], grew: ['b'] })
})

// ---------------------------------------------------------------------------
// F12: the published declaration is checked with skipLibCheck off.
//
// tsconfig.json keeps `skipLibCheck: true`, so it never reports an error
// *inside* types/index.d.ts: a bad reference there only surfaces at a
// consumer's tsc, or never. `tsconfig.types.json` narrows the program to that
// declaration (plus the domain modules its aliases name) and turns the check
// on; `npm run types:check` runs it, so the static gate chain does too.
// ---------------------------------------------------------------------------

const TSC = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')

function runDeclarationCheck(args = ['-p', 'tsconfig.types.json']) {
  return spawnSync(process.execPath, [TSC, ...args], { cwd: root, encoding: 'utf8' })
}

test('declarations: the published types/index.d.ts is checked with skipLibCheck off', () => {
  // Resolve the config through tsc itself: it is JSONC, and --showConfig also
  // proves the project resolves (extended base include replaced, not merged).
  const shown = spawnSync(process.execPath, [TSC, '-p', 'tsconfig.types.json', '--showConfig'], { cwd: root, encoding: 'utf8' })
  assert.equal(shown.status, 0, shown.stderr || shown.stdout)
  const config = JSON.parse(shown.stdout)
  assert.equal(config.compilerOptions.skipLibCheck, false)
  assert.equal(config.compilerOptions.noEmit, true)
  assert.deepEqual(config.include, ['types/index.d.ts'])
  // Why the gate exists: the main program trusts declaration files.
  const base = JSON.parse(fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8'))
  assert.equal(base.compilerOptions.skipLibCheck, true)
  // It must not be silenced from inside the file it checks.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'types', 'index.d.ts'), 'utf8'), /@ts-nocheck/)
  const result = runDeclarationCheck()
  assert.equal(result.status, 0, result.stdout || result.stderr)
})

test('declarations: types:check runs the declaration gate', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
  assert.match(scripts['types:check'], /types:check:declarations/)
  assert.match(scripts['types:check:declarations'], /tsconfig\.types\.json/)
})

test('declarations: a semantic error in the published declaration fails the check (fixture)', () => {
  const source = fs.readFileSync(path.join(root, 'types', 'index.d.ts'), 'utf8')
  const stamp = `${process.pid}-${Date.now()}`
  // tests/ is outside every tsconfig include, so this copy cannot race the
  // repo's own tsc runs while the fixture exists.
  const copyName = `declaration-check-${stamp}.d.ts`
  const copy = path.join(root, 'tests', copyName)
  const config = path.join(root, `tsconfig.declaration-check-${stamp}.json`)
  try {
    fs.writeFileSync(copy, source)
    fs.writeFileSync(config, JSON.stringify({ extends: './tsconfig.types.json', include: [`tests/${copyName}`] }, null, 2))
    // Control: the copy resolves its imports exactly like the original.
    const clean = runDeclarationCheck(['-p', config])
    assert.equal(clean.status, 0, clean.stdout || clean.stderr)
    // A duplicate identifier is a semantic error the base config would skip.
    fs.writeFileSync(copy, `${source}\nexport type DuplicateDeclaration = 1\nexport type DuplicateDeclaration = 2\n`)
    const broken = runDeclarationCheck(['-p', config])
    assert.notEqual(broken.status, 0, 'a broken declaration must fail the gate')
    assert.match(broken.stdout, /Duplicate identifier 'DuplicateDeclaration'/)
  } finally {
    fs.rmSync(copy, { force: true })
    fs.rmSync(config, { force: true })
  }
})
