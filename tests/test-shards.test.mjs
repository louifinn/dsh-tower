import './helpers/ptc-stub.mjs'
// F10: the bounded local runner (`npm run test:shards`) is only a safe fallback
// if it covers exactly the files `npm test` covers and reports failures exactly
// like it. These cases pin the contract against the live tree — the planned set
// must equal the `tests/*.test.mjs` set, batching must not lose or duplicate a
// file, and a failing batch must produce a failing run that still finishes every
// batch. The failure cases inject `runBatch`; a deliberately failing fixture is
// never placed under tests/.
//
// #302 adds the second half: a red batch is ambiguous under load, so `--isolate`
// re-runs the failed files one process each and classifies them `real` or
// `load-only`. The classifier case below runs two real fixtures in a temp tree —
// one fails only while the marker its batch creates exists, one is genuinely
// broken — and asserts the broken one is never load-only. #312 adds the stress
// lane (`scripts/stress.mjs`): the same classifier applied to known
// load-sensitive files run concurrently on purpose, and never a PR gate.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

import {
  DEFAULT_BATCH_SIZE,
  LOAD_ONLY,
  OFFLINE_TEST_GLOB,
  REAL,
  SUMMARY_VERSION,
  buildSummary,
  defaultSummaryPath,
  isolateExitCode,
  isolateFailures,
  listOfflineTests,
  main,
  normalizeBatchSize,
  parseCli,
  parseFailedFiles,
  planBatches,
  resolveGitDir,
  planShards,
  runShards,
} from '../scripts/test-shards.mjs'
import {
  DEFAULT_CONCURRENCY,
  LOAD_SENSITIVE,
  LOAD_SENSITIVE_FILES,
  StressInventoryError,
  parseCli as parseStressCli,
  runPool,
  stressLane,
} from '../scripts/stress.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Repository-relative POSIX paths, the same normalization the runner applies. */
function relative(file) {
  return file.split(path.sep).join('/')
}

/**
 * The environment for a real `node --test` child. `NODE_TEST_CONTEXT` is set to
 * `child-v8` inside a test process; an inherited value makes the nested runner
 * exit 0 without executing anything, which would make the fixture assertions
 * vacuous instead of red.
 */
function childEnv() {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
}

function readPackage() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
}

test('the npm test glob is still the one the runner mirrors', () => {
  const pkg = readPackage()
  const scripts = pkg.scripts
  assert.equal(scripts.test, `node --test ${OFFLINE_TEST_GLOB}`, 'npm test must stay the canonical full-suite command')
  assert.equal(scripts['test:shards'], 'node scripts/test-shards.mjs')
  // #312: the stress lane is scheduled-only evidence; it must stay out of the
  // required gate, which keeps running the full suite through `npm test`.
  assert.equal(scripts['test:stress'], 'node scripts/stress.mjs')
  assert.match(scripts.check, /npm test/, 'the CI gate must keep running the full suite')
  assert.doesNotMatch(scripts.check, /test:shards/)
  assert.doesNotMatch(scripts.check, /test:stress/)
  // Both runners ship the same way: excluded from the package tarball, so
  // adding them cannot change scripts/pack-manifest.txt.
  assert.ok(pkg.files.includes('!scripts/test-shards.mjs'))
  assert.ok(pkg.files.includes('!scripts/stress.mjs'))
})

test('the planned file set is exactly tests/*.test.mjs, with no duplicates or silent skips', () => {
  const planned = listOfflineTests(ROOT)
  const directory = fs
    .readdirSync(path.join(ROOT, 'tests'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => `tests/${entry.name}`)
    .sort()
  assert.ok(planned.length > 0)
  assert.deepEqual(planned, directory, 'every tests/*.test.mjs file must be planned exactly once')
  assert.equal(new Set(planned).size, planned.length, 'no file may be planned twice')
  for (const file of planned) assert.equal(fs.statSync(path.join(ROOT, file)).isFile(), true, `${file} must be a real file`)
  // The reference is Node's own expansion of the npm test glob: the runner and
  // `node --test tests/*.test.mjs` must not be able to drift apart.
  assert.deepEqual(
    planned,
    fs
      .globSync(OFFLINE_TEST_GLOB, { cwd: ROOT })
      .map(relative)
      .sort(),
  )
})

test('batch planning respects the size bound and reconstructs the file order exactly', () => {
  const files = planShards({ root: ROOT }).files
  const batches = planBatches(files, 7)
  assert.ok(batches.length > 1, 'the fixture must span several batches')
  for (const batch of batches) {
    assert.ok(batch.length >= 1 && batch.length <= 7, `batch of ${batch.length} must fit the bound`)
    assert.equal(new Set(batch).size, batch.length, 'a batch must not repeat a file')
  }
  assert.deepEqual(batches.flat(), files, 'batching must not drop, duplicate or reorder a file')
  assert.equal(batches.length, Math.ceil(files.length / 7))

  // The default batches the real suite into bounded chunks as documented.
  assert.equal(DEFAULT_BATCH_SIZE, 25)
  const planned = planShards({ root: ROOT })
  assert.equal(planned.batches[0].length, Math.min(DEFAULT_BATCH_SIZE, files.length))
  assert.equal(planned.batches.length, Math.ceil(files.length / DEFAULT_BATCH_SIZE))
  assert.deepEqual(planned.batches.flat(), planned.files)

  // Edges and rejections.
  assert.deepEqual(planBatches([], 25), [])
  assert.deepEqual(planBatches(['a'], 25), [['a']])
  assert.deepEqual(planBatches(['a', 'b', 'c'], 2), [['a', 'b'], ['c']])
  assert.equal(normalizeBatchSize('10'), 10)
  for (const bad of ['0', '-1', '2.5', 'abc', '', null, 0, -3, 1.5, Number.NaN]) {
    assert.throws(() => normalizeBatchSize(bad), /--size must be a positive integer/, `must reject ${String(bad)}`)
  }
  assert.throws(() => planBatches(['a'], 0), /positive integer/)
})

test('a failing batch fails the run, and every later batch still executes', async () => {
  const calls = []
  const logs = []
  const files = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs', 'e.test.mjs']
  const outcome = await runShards(
    { files, batches: planBatches(files, 2) },
    {
      log: (line) => logs.push(line),
      runBatch: async (batch, index) => {
        calls.push({ batch, index })
        return { code: index === 2 ? 1 : 0, ms: 5 }
      },
    },
  )
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exitCode, 1)
  assert.equal(calls.length, 3, 'a failing batch must not stop the remaining batches')
  assert.deepEqual(calls.map((call) => call.batch), [['a.test.mjs', 'b.test.mjs'], ['c.test.mjs', 'd.test.mjs'], ['e.test.mjs']])
  assert.deepEqual(outcome.failed.map((batch) => batch.index), [2])
  assert.equal(outcome.failed[0].code, 1)
  assert.deepEqual(outcome.total, { files: 5, batches: 3, failed: 1 })
  const text = logs.join('\n')
  assert.match(text, /batch 2\/3 FAILED/)
  assert.match(text, /3 batch\(es\), 5 file\(s\), 1 failed: batch 2 \(exit 1\)/)
})

test('a green run reports success and the totals', async () => {
  const logs = []
  const outcome = await runShards(
    { files: ['a.test.mjs', 'b.test.mjs'], batches: planBatches(['a.test.mjs', 'b.test.mjs'], 1) },
    { log: (line) => logs.push(line), runBatch: async () => ({ code: 0, ms: 1 }) },
  )
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exitCode, 0)
  assert.deepEqual(outcome.failed, [])
  assert.deepEqual(outcome.total, { files: 2, batches: 2, failed: 0 })
  assert.match(logs.join('\n'), /2 batch\(es\), 2 file\(s\), 0 failed/)
})

test('fixture directories are enumerated exactly like the npm test glob', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-test-shards-'))
  try {
    const tests = path.join(root, 'tests')
    fs.mkdirSync(tests)
    for (const name of ['a.test.mjs', 'b.test.mjs', 'notes.md', 'c.mjs']) fs.writeFileSync(path.join(tests, name), '')
    fs.mkdirSync(path.join(tests, 'sub'))
    fs.writeFileSync(path.join(tests, 'sub', 'nested.test.mjs'), '')
    assert.deepEqual(listOfflineTests(root), ['tests/a.test.mjs', 'tests/b.test.mjs'])
    assert.deepEqual(
      fs.globSync(OFFLINE_TEST_GLOB, { cwd: root }).map(relative).sort(),
      ['tests/a.test.mjs', 'tests/b.test.mjs'],
    )
    // A nested suite is not part of `npm test` either: matching it here would
    // change the suite the shard runner measures.
    assert.equal(listOfflineTests(root).includes('tests/sub/nested.test.mjs'), false)
  } finally {
    removeTemp(root)
  }
})

test('parseCli keeps the node --test arguments after a bare -- and validates --size', () => {
  const defaults = { help: false, size: DEFAULT_BATCH_SIZE, isolate: false, summary: null, forwarded: [] }
  assert.deepEqual(parseCli([]), defaults)
  assert.deepEqual(parseCli(['--size', '10']), { ...defaults, size: 10 })
  assert.deepEqual(parseCli(['--size=3', '--help']), { ...defaults, help: true, size: 3 })
  assert.deepEqual(parseCli(['--isolate', '--summary', 'out.json']), { ...defaults, isolate: true, summary: 'out.json' })
  assert.deepEqual(parseCli(['--isolate', '--summary=logs/run.json']), { ...defaults, isolate: true, summary: 'logs/run.json' })
  const forwarded = ['--test-name-pattern', 'state-lock', '--test-timeout', '60000']
  assert.deepEqual(parseCli(['--size', '4', '--', ...forwarded]), { ...defaults, size: 4, forwarded })
  assert.deepEqual(parseCli(['--', ...forwarded]), { ...defaults, forwarded })
  for (const bad of [['--size', '0'], ['--size=2.5'], ['--size', 'x'], ['--size']]) {
    assert.throws(() => parseCli(bad), /positive integer|needs a value/, `must reject ${bad.join(' ')}`)
  }
  assert.throws(() => parseCli(['--bogus']), /unknown argument/)
  // --isolate reads the default reporter; a forwarded reporter would hide the
  // `test at <file>` lines the classifier depends on.
  assert.throws(() => parseCli(['--isolate', '--', '--test-reporter', 'tap']), /default node --test reporter/)
  assert.throws(() => parseCli(['--isolate', '--', '--test-reporter=tap']), /default node --test reporter/)
})

test('the parsed spec output names every failed file, including a file that crashes at import', () => {
  const files = ['tests/loaded-only.test.mjs', 'tests/broken.test.mjs', 'tests/ok.test.mjs']
  const spec = [
    '✖ loaded-only returns a stale record (0.9ms)',
    'test at tests/loaded-only.test.mjs:12:3',
    '✖ broken fails on purpose (0.4ms)',
    'test at tests/broken.test.mjs:5:1',
    '✖ failing tests:',
    'test at tests/loaded-only.test.mjs:12:3',
  ].join('\n')
  assert.deepEqual(parseFailedFiles(spec, { knownFiles: files, root: ROOT }), [
    'tests/loaded-only.test.mjs',
    'tests/broken.test.mjs',
  ])
  // file:/// and absolute paths are both what node --test can print.
  assert.deepEqual(
    parseFailedFiles(
      `test at ${pathToFileURL(path.join(ROOT, 'tests', 'broken.test.mjs')).href}:1:1\n` +
        `test at ${path.join(ROOT, 'tests', 'loaded-only.test.mjs')}:3:1\n`,
      { knownFiles: files, root: ROOT },
    ),
    files.slice(0, 2),
  )
  // A path outside the batch (a helper named in a stack) never enters the classifier.
  assert.deepEqual(parseFailedFiles('test at tests/helpers/util.mjs:1:1\n', { knownFiles: files, root: ROOT }), [])
  // A crash at import prints the file-level line instead of a `test at` line.
  assert.deepEqual(
    parseFailedFiles('✖ tests/broken.test.mjs (135.8089ms)\n', { knownFiles: files, root: ROOT }),
    ['tests/broken.test.mjs'],
  )
  // No file at all is the caller's signal to fail closed, not a clean batch.
  assert.deepEqual(parseFailedFiles('', { knownFiles: files, root: ROOT }), [])
})

test('#302 R292: a mixed batch unions the test-at line with the reporter line', () => {
  // A batch can name one file in a `test at …` line and leave a crash-at-import
  // file only in the reporter's ✖ line. The old fallback was gated on the primary
  // parse finding nothing, so that second file stayed unclassified and the batch
  // exited 0.
  const files = ['tests/one.test.mjs', 'tests/two.test.mjs', 'tests/three.test.mjs']
  const output = ['✖ tests/three.test.mjs (4.1ms)', 'test at tests/one.test.mjs:3:1', 'not ok 1 - tests/two.test.mjs'].join('\n')
  assert.deepEqual(parseFailedFiles(output, { knownFiles: files, root: ROOT }), [
    'tests/one.test.mjs',
    'tests/two.test.mjs',
    'tests/three.test.mjs',
  ])
})

test('#302 R292: the summary carries the confirmation evidence, not only the verdict', () => {
  const failure = {
    file: 'tests/flaky.test.mjs',
    verdict: LOAD_ONLY,
    isolatedDurationMs: 41,
    isolatedCommand: 'node --test tests/flaky.test.mjs',
    exitCode: 1,
    firstLines: ['✖ flaky'],
    attempts: 2,
    confirmed: false,
    confirmation: { exitCode: 0, durationMs: 12 },
  }
  const summary = buildSummary(
    {
      total: { files: 1, batches: 1, failed: 1 },
      batches: [{ index: 0, files: ['tests/flaky.test.mjs'], code: 1, ok: false, failures: [] }],
      isolation: { failures: [failure], real: [], loadOnly: [failure], unparsed: 0 },
    },
    { isolate: true },
  )
  assert.equal(summary.outcome, 'green-after-isolate')
  assert.equal(summary.isolated[0].attempts, 2, 'the summary keeps how many samples the verdict took')
  assert.equal(summary.isolated[0].confirmed, false)
  assert.deepEqual(summary.isolated[0].confirmation, { exitCode: 0, durationMs: 12 })
})

test('the classifier calls a loaded-only fixture load-only and a genuinely broken one real', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-isolate-'))
  const flag = path.join(root, 'loaded.flag')
  const loadedOnly = 'tests/loaded-only.test.mjs'
  const broken = 'tests/genuinely-broken.test.mjs'
  try {
    fs.mkdirSync(path.join(root, 'tests'))
    // The load-sensitive fixture fails only while the marker its batch creates
    // exists. Real load is not reproducible in a unit test; the marker is the
    // documented simulation, and the classifier removes it before the alone run.
    fs.writeFileSync(
      path.join(root, loadedOnly),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import fs from 'node:fs'",
        "import path from 'node:path'",
        "import { fileURLToPath } from 'node:url'",
        '',
        "const flag = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'loaded.flag')",
        '',
        "test('a timing assertion that only fails under load', () => {",
        "  assert.equal(fs.existsSync(flag), false, 'the file was running under load')",
        '})',
        '',
      ].join('\n'),
    )
    // The genuinely broken fixture never passes, so it can never be load-only.
    fs.writeFileSync(
      path.join(root, broken),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        '',
        "test('genuinely broken', () => {",
        '  assert.equal(1, 2)',
        '})',
        '',
      ].join('\n'),
    )
    const files = [loadedOnly, broken]
    fs.writeFileSync(flag, 'concurrent load')
    const batch = spawnSync(process.execPath, ['--test', ...files], { cwd: root, encoding: 'utf8', env: childEnv() })
    assert.notEqual(batch.status, 0, 'the batch must be red before the classifier runs')
    const output = `${batch.stdout ?? ''}${batch.stderr ?? ''}`
    assert.deepEqual(parseFailedFiles(output, { knownFiles: files, root }), files, 'both fixtures must be parsed')

    const alone = []
    const result = await isolateFailures({
      files,
      output,
      root,
      log: () => {},
      runFile: async (file) => {
        // The alone run happens after the concurrent batch exits: the load the
        // fixture reacts to is gone once the marker is removed.
        if (file === loadedOnly) fs.rmSync(flag, { force: true })
        alone.push(file)
        const run = spawnSync(process.execPath, ['--test', file], { cwd: root, encoding: 'utf8', env: childEnv() })
        return { code: run.status ?? 1, ms: 1, output: `${run.stdout ?? ''}${run.stderr ?? ''}` }
      },
    })
    assert.deepEqual(
      alone,
      [loadedOnly, broken, broken],
      'every failed file is re-run alone in batch order, and a red one gets a confirmation run',
    )
    assert.equal(result.unparsed, false)
    const byFile = Object.fromEntries(result.failures.map((failure) => [failure.file, failure]))
    assert.equal(byFile[loadedOnly].verdict, LOAD_ONLY, 'a file that passes alone is load-only')
    assert.equal(byFile[loadedOnly].exitCode, 0)
    assert.equal(byFile[broken].verdict, REAL, 'a file that still fails alone is real')
    assert.notEqual(byFile[broken].verdict, LOAD_ONLY, 'the broken fixture must never be waved through as load-only')
    assert.equal(byFile[broken].attempts, 2, 'a red alone run is confirmed before it is called real')
    assert.equal(byFile[broken].confirmed, true)
    assert.notEqual(byFile[broken].confirmation?.exitCode, 0)
    assert.equal(byFile[loadedOnly].attempts, 1, 'a file that passes alone needs no confirmation')
    for (const failure of result.failures) {
      assert.equal(typeof failure.isolatedDurationMs, 'number')
      assert.ok(failure.isolatedCommand.includes(failure.file), 'the summary records the exact isolated command')
      assert.ok(Array.isArray(failure.firstLines))
    }
    assert.equal(isolateExitCode({ real: [], loadOnly: [byFile[loadedOnly]], unparsed: 0 }), 0)
    assert.equal(isolateExitCode({ real: [byFile[broken]], loadOnly: [byFile[loadedOnly]], unparsed: 0 }), 1)
    assert.equal(isolateExitCode({ real: [], loadOnly: [], unparsed: 1 }), 1, 'an unparsed failure must fail closed')
  } finally {
    removeTemp(root)
  }
})

test('a single alone failure is confirmed before it is called real', async () => {
  const files = ['flaky.test.mjs', 'broken.test.mjs']
  const runs = new Map()
  const logs = []
  const plan = new Map([
    ['flaky.test.mjs', [1, 0]],
    ['broken.test.mjs', [1, 1]],
  ])
  const result = await isolateFailures({
    files,
    output: files.map((file) => `not ok 1 - ${file}`).join('\n'),
    root: process.cwd(),
    log: (line) => logs.push(line),
    runFile: async (file) => {
      const attempt = (runs.get(file) ?? 0) + 1
      runs.set(file, attempt)
      const code = plan.get(file)[attempt - 1] ?? 1
      return { code, ms: 7, output: code === 0 ? 'ok' : 'not ok 1' }
    },
  })
  const byFile = Object.fromEntries(result.failures.map((failure) => [failure.file, failure]))
  assert.equal(byFile['flaky.test.mjs'].verdict, LOAD_ONLY, 'a failure that passes on the confirmation run is load-only')
  assert.equal(byFile['flaky.test.mjs'].attempts, 2)
  assert.equal(byFile['flaky.test.mjs'].confirmed, false)
  assert.equal(byFile['flaky.test.mjs'].exitCode, 1, 'the receipt keeps the first exit code')
  assert.equal(byFile['broken.test.mjs'].verdict, REAL, 'two failures keep it real')
  assert.equal(byFile['broken.test.mjs'].confirmed, true)
  assert.ok(
    logs.some((line) => line.includes('passed on the confirmation run')),
    'the classification is explained in the log',
  )
})

test('--isolate makes load-only failures loud but lets them exit 0, and real ones exit 1', async () => {
  const files = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']
  const loadOnly = {
    file: 'a.test.mjs',
    verdict: LOAD_ONLY,
    isolatedDurationMs: 3,
    isolatedCommand: 'node --test a.test.mjs',
    exitCode: 0,
    firstLines: ['ok'],
  }
  const real = {
    file: 'c.test.mjs',
    verdict: REAL,
    isolatedDurationMs: 4,
    isolatedCommand: 'node --test c.test.mjs',
    exitCode: 1,
    firstLines: ['not ok 1 - broken'],
  }
  const run = async (failures, unparsed = false) => {
    const logs = []
    const outcome = await runShards(
      { files, batches: planBatches(files, 1) },
      {
        isolate: true,
        log: (line) => logs.push(line),
        runBatch: async (batch, index) => ({ code: index === 2 ? 1 : 0, ms: 2, output: `test at ${batch[0]}:1:1` }),
        isolateBatch: async () => ({ failures, unparsed }),
      },
    )
    return { outcome, logs: logs.join('\n') }
  }

  const loadOnlyRun = await run([loadOnly])
  assert.equal(loadOnlyRun.outcome.exitCode, 0, 'load-only failures must not fail the run')
  assert.equal(loadOnlyRun.outcome.ok, true)
  assert.equal(loadOnlyRun.outcome.total.failed, 1, 'the batch still counts as failed')
  assert.equal(loadOnlyRun.outcome.isolation.loadOnly.length, 1)
  assert.equal(loadOnlyRun.outcome.isolation.real.length, 0)
  assert.match(loadOnlyRun.logs, /!!! LOAD-ONLY a\.test\.mjs/)
  assert.match(loadOnlyRun.logs, /isolate: 0 real, 1 load-only/)

  const mixedRun = await run([loadOnly, real])
  assert.equal(mixedRun.outcome.exitCode, 1, 'a real failure must fail the run')
  assert.equal(mixedRun.outcome.ok, false)
  assert.equal(mixedRun.outcome.isolation.real.length, 1)
  assert.match(mixedRun.logs, /REAL c\.test\.mjs/)
  assert.match(mixedRun.logs, /isolate: 1 real, 1 load-only/)

  const unparsedRun = await run([], true)
  assert.equal(unparsedRun.outcome.exitCode, 1, 'a batch failure without a named file must fail closed')
  assert.match(unparsedRun.logs, /failed without naming a test file/)

  const clean = await runShards(
    { files: ['a.test.mjs'], batches: [['a.test.mjs']] },
    { isolate: true, log: () => {}, runBatch: async () => ({ code: 0, ms: 1 }) },
  )
  assert.equal(clean.exitCode, 0)
  assert.equal(clean.isolation.real.length, 0)
  assert.equal(clean.isolation.loadOnly.length, 0)
})

test('the run summary separates green, green-after-isolate and red', async () => {
  const files = ['a.test.mjs', 'b.test.mjs']
  const batchOk = async () => ({ code: 0, ms: 1 })
  const loadOnly = {
    file: 'a.test.mjs',
    verdict: LOAD_ONLY,
    isolatedDurationMs: 7,
    isolatedCommand: 'node --test a.test.mjs',
    exitCode: 0,
    firstLines: ['ok'],
  }
  const real = { ...loadOnly, file: 'b.test.mjs', verdict: REAL, exitCode: 1, firstLines: ['not ok'] }
  const green = await runShards(
    { files, batches: [['a.test.mjs'], ['b.test.mjs']] },
    { log: () => {}, runBatch: batchOk },
  )
  const greenSummary = buildSummary(green, { isolate: true, size: 10, root: ROOT, now: new Date('2026-01-02T03:04:05.000Z') })
  assert.equal(greenSummary.version, SUMMARY_VERSION)
  assert.equal(greenSummary.outcome, 'green')
  assert.equal(greenSummary.generatedAt, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(greenSummary.command, { size: 10, isolate: true, forwarded: [] })
  assert.deepEqual(greenSummary.totals, {
    files: 2,
    batches: 2,
    failedBatches: 0,
    failedFiles: 0,
    real: 0,
    loadOnly: 0,
    unparsedBatches: 0,
  })

  const afterIsolate = await runShards(
    { files, batches: [['a.test.mjs'], ['b.test.mjs']] },
    {
      isolate: true,
      log: () => {},
      runBatch: async (batch, index) => ({ code: index === 1 ? 1 : 0, ms: 1 }),
      isolateBatch: async () => ({ failures: [loadOnly], unparsed: false }),
    },
  )
  const afterIsolateSummary = buildSummary(afterIsolate, { isolate: true, root: ROOT })
  assert.equal(afterIsolateSummary.outcome, 'green-after-isolate', 'a green after isolate is not a plain green')
  assert.equal(afterIsolateSummary.totals.loadOnly, 1)
  assert.equal(afterIsolateSummary.batches[0].failures[0].verdict, LOAD_ONLY)
  assert.deepEqual(afterIsolateSummary.isolated.map((failure) => failure.file), ['a.test.mjs'])
  assert.equal(afterIsolateSummary.isolated[0].isolatedCommand, 'node --test a.test.mjs')
  assert.deepEqual(afterIsolateSummary.isolated[0].firstLines, ['ok'])

  const red = await runShards(
    { files, batches: [['a.test.mjs'], ['b.test.mjs']] },
    {
      isolate: true,
      log: () => {},
      runBatch: async (batch, index) => ({ code: index === 1 ? 1 : 0, ms: 1 }),
      isolateBatch: async () => ({ failures: [real], unparsed: false }),
    },
  )
  assert.equal(buildSummary(red, { isolate: true }).outcome, 'red')
  // Without --isolate the old shape is unchanged: a failed batch is red.
  const plainRed = await runShards(
    { files, batches: [['a.test.mjs']] },
    { log: () => {}, runBatch: async () => ({ code: 1, ms: 1 }) },
  )
  assert.equal(buildSummary(plainRed).outcome, 'red')
})

test('the default summary path is the git directory, never the working tree root', () => {
  const summary = defaultSummaryPath(ROOT, new Date('2026-01-02T03:04:05.678Z'))
  assert.match(path.basename(summary), /^test-shards-2026-01-02T03-04-05-678Z\.json$/)
  const directory = path.dirname(summary)
  assert.equal(fs.existsSync(directory), true, 'the git directory must exist for the default destination')
  // In a normal checkout the git directory is ROOT/.git and inside the tree; in a
  // worktree it is outside it. The invariant that holds in both is the destination
  // itself, not a prefix of ROOT — the old assertion passed in a worktree only.
  assert.equal(directory, resolveGitDir(ROOT), 'the default destination is the git directory')
  assert.notEqual(directory, ROOT, 'the summary never lands in the working tree root')
})

test('main writes the requested summary and reports where it went', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-shard-summary-'))
  const output = path.join(root, 'nested', 'run.json')
  const logs = []
  try {
    fs.mkdirSync(path.join(root, 'tests'))
    fs.writeFileSync(path.join(root, 'tests', 'a.test.mjs'), '')
    const code = await main(['--isolate', '--summary', output], {
      root,
      log: (line) => logs.push(line),
      runShards: async () => ({
        exitCode: 0,
        ok: true,
        total: { files: 1, batches: 1, failed: 0 },
        batches: [{ index: 1, files: ['tests/a.test.mjs'], code: 0, signal: null, ms: 1, ok: true }],
        isolation: { applied: true, failures: [], real: [], loadOnly: [], unparsed: 0 },
      }),
    })
    assert.equal(code, 0)
    const summary = JSON.parse(fs.readFileSync(output, 'utf8'))
    assert.equal(summary.version, SUMMARY_VERSION)
    assert.equal(summary.outcome, 'green')
    assert.deepEqual(summary.totals, {
      files: 1,
      batches: 1,
      failedBatches: 0,
      failedFiles: 0,
      real: 0,
      loadOnly: 0,
      unparsedBatches: 0,
    })
    assert.match(logs.join('\n'), /test-shards: summary: /)
    assert.match(logs[0], /isolate: on/)
  } finally {
    removeTemp(root)
  }
})

test('the stress lane clears load-sensitive failures and keeps real ones', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-stress-classifier-'))
  try {
    fs.mkdirSync(path.join(root, 'tests'))
    // runFile is injected, so the scenario only needs real files to pass the
    // inventory check before the simulated load and alone runs.
    const files = ['tests/ok.test.mjs', 'tests/loaded.test.mjs', 'tests/broken.test.mjs']
    for (const file of files) fs.writeFileSync(path.join(root, file), '// fixture: runFile is injected\n')
    const run = async (withBroken) => {
      const counts = new Map()
      const runs = []
      const logs = []
      const result = await stressLane({
        files: withBroken ? files : files.slice(0, 2),
        concurrency: 2,
        root,
        log: (line) => logs.push(line),
        runFile: async (file) => {
          runs.push(file)
          const count = (counts.get(file) ?? 0) + 1
          counts.set(file, count)
          if (file === 'tests/loaded.test.mjs') {
            return count === 1
              ? { file, code: 1, ms: 9, output: 'under load' }
              : { file, code: 0, ms: 2, output: 'passes alone' }
          }
          if (file === 'tests/broken.test.mjs') return { file, code: 1, ms: 8, output: 'not ok 1 - broken' }
          return { file, code: 0, ms: 1, output: 'ok' }
        },
      })
      return { result, runs, logs: logs.join('\n') }
    }

    const loadSensitiveOnly = await run(false)
    assert.equal(loadSensitiveOnly.result.exitCode, 0, 'a load-sensitive failure must not fail the lane')
    assert.equal(loadSensitiveOnly.result.failures.length, 1)
    assert.equal(loadSensitiveOnly.result.failures[0].verdict, LOAD_SENSITIVE)
    // The alone run is sequential and happens after every concurrent child exited.
    assert.equal(loadSensitiveOnly.runs.at(-1), 'tests/loaded.test.mjs')
    assert.match(loadSensitiveOnly.logs, /LOAD-SENSITIVE/)
    assert.match(loadSensitiveOnly.logs, /exit 0 \(driven by real, not by load-sensitive\)/)

    const withReal = await run(true)
    assert.equal(withReal.result.exitCode, 1, 'a real failure must fail the lane')
    const byFile = Object.fromEntries(withReal.result.failures.map((failure) => [failure.file, failure.verdict]))
    assert.equal(byFile['tests/loaded.test.mjs'], LOAD_SENSITIVE)
    assert.equal(byFile['tests/broken.test.mjs'], REAL)
    assert.match(withReal.logs, /tests\/broken\.test\.mjs !!! REAL/)
  } finally {
    removeTemp(root)
  }
})

test('#398 every default stress inventory file exists and the stale wait entry is gone', () => {
  assert.ok(LOAD_SENSITIVE_FILES.length > 0)
  assert.equal(
    LOAD_SENSITIVE_FILES.includes('tests/wait.test.mjs'),
    false,
    'the removed wait surface took tests/wait.test.mjs; it must not stay in the default inventory',
  )
  assert.equal(new Set(LOAD_SENSITIVE_FILES).size, LOAD_SENSITIVE_FILES.length, 'no default file may be listed twice')
  for (const file of LOAD_SENSITIVE_FILES) {
    const resolved = path.join(ROOT, file)
    assert.equal(fs.existsSync(resolved), true, `${file} is in LOAD_SENSITIVE_FILES but does not exist`)
    assert.equal(fs.statSync(resolved).isFile(), true, `${file} is in LOAD_SENSITIVE_FILES but is not a regular file`)
  }
  assert.deepEqual(parseStressCli([]).files, LOAD_SENSITIVE_FILES, 'the CLI default is exactly the validated inventory')
})

test('#398 a missing inventory entry is a named configuration error and starts nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-stress-inventory-'))
  try {
    fs.mkdirSync(path.join(root, 'tests'))
    const present = 'tests/present.test.mjs'
    fs.writeFileSync(path.join(root, present), '// fixture: runFile is injected\n')
    const directory = 'tests/directory.test.mjs'
    fs.mkdirSync(path.join(root, directory))
    const runs = []
    const logs = []
    const runFile = async (file) => {
      runs.push(file)
      return { file, code: 0, ms: 1, output: 'ok' }
    }

    // A --files override with one missing path must reject before any child
    // starts, name the path, and never enter the load/alone classifier.
    await assert.rejects(
      stressLane({
        files: [present, 'tests/missing.test.mjs'],
        root,
        log: (line) => logs.push(line),
        runFile,
      }),
      (error) => {
        assert.ok(error instanceof StressInventoryError, 'a missing inventory entry is a configuration error class')
        assert.match(error.message, /tests\/missing\.test\.mjs/)
        assert.match(error.message, /missing/)
        assert.match(error.message, /nothing was run/)
        assert.doesNotMatch(error.message, /present\.test\.mjs/)
        return true
      },
    )
    assert.deepEqual(runs, [], 'no test process may start when an inventory entry is missing')
    assert.deepEqual(logs, [], 'the lane must fail before announcing or classifying a run')

    // A directory with a test-like name is not a runnable inventory entry, and
    // every bad entry is named, not only the first.
    await assert.rejects(
      stressLane({
        files: [directory, 'tests/missing-two.test.mjs'],
        root,
        log: (line) => logs.push(line),
        runFile,
      }),
      (error) => {
        assert.ok(error instanceof StressInventoryError)
        assert.match(error.message, /tests\/directory\.test\.mjs \(not a file\)/)
        assert.match(error.message, /tests\/missing-two\.test\.mjs \(missing\)/)
        return true
      },
    )
    assert.deepEqual(runs, [])
    assert.deepEqual(logs, [])

    // The default inventory is validated against its root too: on a tree that
    // has none of the listed files it names them all and still starts nothing.
    await assert.rejects(stressLane({ root, log: (line) => logs.push(line), runFile }), (error) => {
      assert.ok(error instanceof StressInventoryError)
      for (const file of LOAD_SENSITIVE_FILES) {
        assert.match(error.message, new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(missing\\)`))
      }
      assert.doesNotMatch(error.message, /tests\/wait\.test\.mjs/)
      return true
    })
    assert.deepEqual(runs, [], 'the default inventory must also fail before any run')
    assert.deepEqual(logs, [])
  } finally {
    removeTemp(root)
  }
})

test('the stress lane runs files concurrently and the CLI defaults are pinned', () => {
  const defaults = parseStressCli([])
  assert.equal(defaults.concurrency, DEFAULT_CONCURRENCY)
  assert.equal(DEFAULT_CONCURRENCY, 4)
  assert.deepEqual(defaults.files, LOAD_SENSITIVE_FILES)
  assert.equal(LOAD_SENSITIVE_FILES.includes('tests/wait.test.mjs'), false, '#398 removed the stale wait entry')
  assert.ok(LOAD_SENSITIVE_FILES.includes('tests/doctor-ownership.test.mjs'), 'F164 was a real red and must stay in the lane')
  assert.deepEqual(parseStressCli(['--concurrency=2', '--files=a.test.mjs,b.test.mjs']), {
    help: false,
    concurrency: 2,
    files: ['a.test.mjs', 'b.test.mjs'],
  })
  assert.equal(parseStressCli(['--help']).help, true)
  for (const bad of [['--concurrency', '0'], ['--concurrency', 'x'], ['--files', ','], ['--bogus']]) {
    assert.throws(() => parseStressCli(bad), /concurrency|files|unknown argument/, `must reject ${bad.join(' ')}`)
  }
})

test('runPool bounds the concurrency and preserves the input order', async () => {
  let active = 0
  let maxActive = 0
  const result = await runPool([1, 2, 3, 4, 5], {
    concurrency: 2,
    worker: async (value) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return value * 2
    },
  })
  assert.deepEqual(result, [2, 4, 6, 8, 10])
  assert.equal(maxActive, 2, 'the pool must use the requested concurrency, no more and no less')
})

test('main prints usage for --help and propagates the runner exit code', async (t) => {
  const usage = t.mock.method(console, 'log', () => {})
  assert.equal(
    await main(['--help'], {
      runShards: () => {
        throw new Error('--help must not run a batch')
      },
    }),
    0,
  )
  assert.match(String(usage.mock.calls[0]?.arguments[0]), /usage: node scripts\/test-shards\.mjs/)
  usage.mock.restore()

  const logs = []
  const code = await main(['--size', '7'], {
    log: (line) => logs.push(line),
    runShards: async (plan, options) => {
      assert.equal(plan.batches[0].length, 7)
      assert.deepEqual(plan.batches.flat(), plan.files)
      assert.equal(typeof options.runBatch, 'function')
      return { exitCode: 1 }
    },
  })
  assert.equal(code, 1)
  assert.match(logs[0], /sequential batch\(es\) of at most 7/)
})

test('main fails when the test directory has no matching files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-test-shards-empty-'))
  const error = t.mock.method(console, 'error', () => {})
  try {
    const code = await main([], { root, log: () => {}, runShards: () => ({ exitCode: 0 }) })
    assert.equal(code, 1, 'an empty plan must not be a silent green run')
    assert.match(String(error.mock.calls[0]?.arguments[0]), /no tests\/\*\.test\.mjs files/)
  } finally {
    removeTemp(root)
  }
})
