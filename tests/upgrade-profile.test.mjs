// #298: the profile upgrade has to be runnable without the running plugin
// manager. These cases drive `scripts/upgrade-profile.mjs` against a temporary
// profile and a fake pnpm shim (passed through `--pnpm`; no real pnpm runs):
//
//   - dry-run is the default and is inert, byte for byte;
//   - --apply backs both files up, edits the dependency and the release-age
//     exclusion, calls pnpm once with `install --prefer-offline`, and verifies
//     the installed package version;
//   - a failing pnpm keeps the backups, leaves the edits in place, and reports
//     exactly what changed and what was not verified;
//   - #308: a broken lockfile is retried once with `--fix-lockfile`; if the
//     retry then hits a release-age policy, the report names the offending
//     package, prints the exact `minimumReleaseAgeExclude` line, adds it only
//     for a foreign dependency, and prints the manual recovery instead of the
//     script retry that would fail the same way;
//   - every refusal path names the missing piece before anything is written;
//   - an already-installed target is a no-op with exit 0 and needs no pnpm.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'upgrade-profile.mjs')

const MANIFEST = (dependency = '2.9.12') => ({
  name: 'dsh-profile-test',
  private: true,
  dependencies: { 'dsh-tower': dependency, other: '1.0.0' },
  dsh: { profile: { bundles: ['dsh-tower'] } },
})

const WORKSPACE = (exclude = 'dsh-tower@2.9.10 || 2.9.11', { key = true } = {}) =>
  [
    'packages:',
    '  - .',
    '',
    'nodeLinker: hoisted',
    'autoInstallPeers: false',
    ...(key ? ['minimumReleaseAgeExclude:', `  - dsh-context@0.86.0`, ...(exclude === null ? [] : [`  - ${exclude}`])] : []),
    '',
  ].join('\n')

/**
 * A throwaway profile plus a fake pnpm `.mjs` shim. The caller gets the paths
 * and the original bytes, so every case can compare what the script wrote.
 */
function makeFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-upgrade-profile-'))
  t.after(() => removeTemp(root))
  const profile = path.join(root, 'profile')
  fs.mkdirSync(profile)

  if (options.packageJson !== false) {
    const manifest = options.dependency === null ? { ...MANIFEST(), dependencies: { other: '1.0.0' } } : MANIFEST(options.dependency)
    fs.writeFileSync(path.join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  if (options.workspace !== false) {
    fs.writeFileSync(
      path.join(profile, 'pnpm-workspace.yaml'),
      WORKSPACE(options.exclude, { key: options.workspaceKey !== false }),
    )
  }
  if (options.installedVersion) {
    const installed = path.join(profile, 'node_modules', 'dsh-tower')
    fs.mkdirSync(installed, { recursive: true })
    fs.writeFileSync(
      path.join(installed, 'package.json'),
      `${JSON.stringify({ name: 'dsh-tower', version: options.installedVersion }, null, 2)}\n`,
    )
  }

  const shim = path.join(root, 'fake-pnpm.mjs')
  fs.writeFileSync(
    shim,
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'const log = process.env.FAKE_PNPM_LOG',
      'const argv = process.argv.slice(2)',
      "if (log) fs.appendFileSync(log, JSON.stringify({ cwd: process.cwd(), argv }) + '\\n')",
      'const brokenLockfile = [',
      "  'Error: ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY',",
      "  '',",
      "  \" Broken lockfile: no entry for 'billion-context@0.1.219(@types/node@16.9.1)' in pnpm-lock.yaml\",",
      "  '',",
      "].join('\\n')",
      "const policyOffender = process.env.FAKE_PNPM_POLICY ?? 'billion-context@0.1.219'",
      'const policyRefusal = [',
      "  'Error: ERR_PNPM_NO_MATURE_MATCHING_VERSION',",
      "  '',",
      "  '  \u00d7 installing dependencies',",
      "  '  \u2570\u2500\u25b6 1 versions do not meet the minimumReleaseAge constraint:',",
      "  '        ' + policyOffender + ' was published at 2026-10-16T13:38:59.209Z, within the minimumReleaseAge cutoff (2026-10-04T05:13:49.775Z)',",
      "  '  help: Run the install interactively to approve these picks, add them to minimumReleaseAgeExclude in pnpm-workspace.yaml, or wait for the packages to mature and retry.',",
      "  '',",
      "].join('\\n')",
      "const mode = process.env.FAKE_PNPM_FAIL ?? ''",
      "const fix = argv.includes('--fix-lockfile')",
      "let code = Number(process.env.FAKE_PNPM_EXIT ?? '0')",
      "if (mode === 'broken-once' && !fix) {",
      '  process.stderr.write(brokenLockfile)',
      '  code = 1',
      "} else if (mode === 'broken-policy' && !fix) {",
      '  process.stderr.write(brokenLockfile)',
      '  code = 1',
      "} else if (mode === 'broken-policy') {",
      '  process.stderr.write(policyRefusal)',
      '  code = 1',
      "} else if (mode === 'policy') {",
      '  process.stderr.write(policyRefusal)',
      '  code = 1',
      '}',
      'if (code === 0) {',
      '  const write = process.env.FAKE_PNPM_WRITE_VERSION',
      '  if (write) {',
      "    const target = path.join(process.cwd(), 'node_modules', 'dsh-tower')",
      '    fs.mkdirSync(target, { recursive: true })',
      "    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'dsh-tower', version: write }, null, 2) + '\\n')",
      '  }',
      '}',
      'process.exit(code)',
      '',
    ].join('\n'),
  )

  const pack = {
    root,
    profile,
    shim,
    log: path.join(root, 'pnpm-calls.log'),
    manifest: path.join(profile, 'package.json'),
    workspace: path.join(profile, 'pnpm-workspace.yaml'),
  }
  if (fs.existsSync(pack.manifest)) pack.manifestBytes = fs.readFileSync(pack.manifest)
  if (fs.existsSync(pack.workspace)) pack.workspaceBytes = fs.readFileSync(pack.workspace)
  return pack
}

function run(args, { env = {}, cwd = ROOT } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

/** An environment without pnpm on PATH, so the refusal cannot find the real one. */
function withoutPnpm(fixture) {
  const empty = path.join(fixture.root, 'empty-path')
  fs.mkdirSync(empty, { recursive: true })
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key]
  }
  env.PATH = empty
  return env
}

function backupBytes(fixture) {
  return {
    manifest: fs.readFileSync(`${fixture.manifest}.bak-2.9.13`),
    workspace: fs.readFileSync(`${fixture.workspace}.bak-2.9.13`),
  }
}

function calls(fixture) {
  if (!fs.existsSync(fixture.log)) return []
  return fs
    .readFileSync(fixture.log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function combined(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
}

test('dry-run prints the five steps and the exact edits, and changes no byte', (t) => {
  const fixture = makeFixture(t)
  const result = run(['--profile', fixture.profile, '--version', '2.9.13', '--pnpm', fixture.shim])

  assert.equal(result.status, 0, result.stderr)
  for (const step of ['1.', '2.', '3.', '4.', '5.']) {
    assert.match(result.stdout, new RegExp(`^  ${step} `, 'm'), `the plan must print step ${step}`)
  }
  assert.match(result.stdout, /dependencies\.dsh-tower: "2\.9\.12" -> "2\.9\.13"/)
  assert.match(result.stdout, /dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13/)
  assert.match(result.stdout, /pnpm install --prefer-offline/)
  assert.match(result.stdout, /dry run: no files were changed/)

  // The red proof: the two files the apply path edits are byte-identical after
  // a dry run, and nothing ran the package manager.
  const afterManifest = fs.readFileSync(fixture.manifest)
  const afterWorkspace = fs.readFileSync(fixture.workspace)
  const identical =
    fixture.manifestBytes.equals(afterManifest) && fixture.workspaceBytes.equals(afterWorkspace)
  console.log(
    `#298 dry-run byte proof: package.json ${fixture.manifestBytes.length} -> ${afterManifest.length} bytes, ` +
      `pnpm-workspace.yaml ${fixture.workspaceBytes.length} -> ${afterWorkspace.length} bytes, identical=${identical}`,
  )
  assert.equal(identical, true, 'dry-run must not change a byte')
  assert.equal(fs.existsSync(`${fixture.manifest}.bak-2.9.13`), false)
  assert.equal(fs.existsSync(`${fixture.workspace}.bak-2.9.13`), false)
  assert.equal(fs.existsSync(path.join(fixture.profile, 'node_modules')), false)
  assert.deepEqual(calls(fixture), [])
})

test('--apply edits the pin and the exclusion, backs both files up, and calls pnpm once', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.9.13' } },
  )

  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  const workspace = fs.readFileSync(fixture.workspace, 'utf8')
  assert.match(workspace, /- dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13/)
  assert.match(workspace, /- dsh-context@0\.86\.0/, 'other exclusions keep their bytes')
  const backups = backupBytes(fixture)
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true, 'package.json backup is the original bytes')
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml backup is the original bytes')

  const recorded = calls(fixture)
  assert.equal(recorded.length, 1, '--apply calls pnpm exactly once')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'], 'no string interpolation reaches pnpm')
  assert.equal(path.resolve(recorded[0].cwd), path.resolve(fixture.profile), 'pnpm runs in the profile')

  assert.match(result.stdout, /installed: node_modules\/dsh-tower\/package\.json version 2\.9\.13/)
  assert.match(result.stdout, /expected tower_mode\.pluginVersion after reload: 2\.9\.13/)
  assert.match(result.stdout, /upgrade-profile: applied dsh-tower@2\.9\.13/)
})

test('a Windows .cmd pnpm shim in a path with spaces goes through cmd', { skip: process.platform !== 'win32' }, (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const spaced = path.join(fixture.root, 'spaced dir')
  fs.mkdirSync(spaced)
  const shim = path.join(spaced, 'fake pnpm.cmd')
  fs.writeFileSync(
    shim,
    [
      '@echo off',
      `"%NODE%" "${path.join(fixture.root, 'fake-pnpm.mjs')}" %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'),
  )

  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', shim],
    {
      env: {
        NODE: process.execPath,
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_WRITE_VERSION: '2.9.13',
      },
    },
  )

  assert.equal(result.status, 0, combined(result))
  assert.deepEqual(calls(fixture)[0]?.argv, ['install', '--prefer-offline'])
  assert.match(result.stdout, /installed: node_modules\/dsh-tower\/package\.json version 2\.9\.13/)
})

test('a failing pnpm keeps the backups and the edits, and never claims success', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_EXIT: '5' } },
  )

  assert.notEqual(result.status, 0)
  const output = combined(result)
  assert.match(output, /pnpm install failed \(5\)/)
  assert.match(output, /were NOT rolled back/)
  assert.match(output, /not verified: node_modules\/dsh-tower\/package\.json/)
  assert.match(output, /package\.json\.bak-2\.9\.13/)
  assert.match(output, /pnpm-workspace\.yaml\.bak-2\.9\.13/)
  assert.match(output, /roll back: copy/)

  // The edits stay (no silent rollback) and the backups still hold the old bytes.
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  assert.match(fs.readFileSync(fixture.workspace, 'utf8'), /\|\| 2\.9\.13/)
  const backups = backupBytes(fixture)
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true)
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true)
  assert.equal(calls(fixture).length, 1)
  assert.doesNotMatch(output, /expected tower_mode\.pluginVersion after reload/)
  assert.doesNotMatch(output, /upgrade-profile: applied/)
})

test('#308 a broken lockfile is retried once with --fix-lockfile and the upgrade then completes', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'broken-once',
        FAKE_PNPM_WRITE_VERSION: '2.9.13',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY/)
  assert.match(output, /Broken lockfile/)
  assert.match(output, /retrying the install once with --fix-lockfile/)

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2, 'one plain install, then one lockfile repair')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'])
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--fix-lockfile'])
  assert.equal(path.resolve(recorded[1].cwd), path.resolve(fixture.profile))

  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  assert.match(fs.readFileSync(fixture.workspace, 'utf8'), /dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13/)
  assert.equal(backupBytes(fixture).workspace.equals(fixture.workspaceBytes), true)
  assert.match(output, /upgrade-profile: applied dsh-tower@2\.9\.13/)
})

test('#308 a release-age refusal after the retry names the foreign package, adds its exclude line and prints the manual recovery', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_FAIL: 'broken-policy' } },
  )

  assert.equal(result.status, 1)
  const output = combined(result)
  assert.match(output, /pnpm install failed \(1\) after retrying with --fix-lockfile/)
  assert.match(output, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/)
  assert.match(
    output,
    /offending package: billion-context@0\.1\.219 \(foreign dependency, not dsh-tower\)/,
    'the report must name the package and version that blocked the install',
  )
  assert.match(output, /added this line under minimumReleaseAgeExclude in pnpm-workspace\.yaml \(printed, not silent\)/)
  assert.match(output, /^  - billion-context@0\.1\.219$/m, 'the exact exclude line is printed')

  // The foreign exclusion is added, in the list, right after the last item, and
  // the other entries keep their bytes.
  const workspace = fs.readFileSync(fixture.workspace, 'utf8')
  assert.match(workspace, /^  - billion-context@0\.1\.219$/m)
  assert.match(workspace, /dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13\n {2}- billion-context@0\.1\.219\n/)
  assert.match(workspace, /^  - dsh-context@0\.86\.0$/m)
  assert.equal(backupBytes(fixture).workspace.equals(fixture.workspaceBytes), true, 'the backup is still the pre-upgrade bytes')

  // The advice is the manual recovery, never the script retry that would fail
  // the same way.
  assert.match(output, /manual recovery/)
  assert.match(output, /pnpm install --prefer-offline --fix-lockfile/)
  assert.match(output, /verify node_modules\/dsh-tower\/package\.json reports 2\.9\.13/)
  assert.doesNotMatch(output, /retry: node scripts\/upgrade-profile\.mjs/)
  assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/)
  assert.equal(calls(fixture).length, 2, 'the policy refusal is reported from the retry, not a third install')
})

test('#308 a policy exclusion appends to a foreign package entry and is not retried without a broken lockfile', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'policy',
        FAKE_PNPM_POLICY: 'dsh-context@0.86.1',
      },
    },
  )

  assert.equal(result.status, 1)
  const output = combined(result)
  assert.match(output, /offending package: dsh-context@0\.86\.1 \(foreign dependency, not dsh-tower\)/)
  assert.match(output, /^  - dsh-context@0\.86\.0 \|\| 0\.86\.1$/m)
  assert.match(fs.readFileSync(fixture.workspace, 'utf8'), /^  - dsh-context@0\.86\.0 \|\| 0\.86\.1$/m)
  assert.equal(calls(fixture).length, 1, 'a policy refusal with an intact lockfile is not retried')
  assert.match(output, /manual recovery/)
})

test('#308 the script never adds a release-age exclusion for dsh-tower itself', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'policy',
        FAKE_PNPM_POLICY: 'dsh-tower@2.9.14',
      },
    },
  )

  assert.equal(result.status, 1)
  const output = combined(result)
  assert.match(output, /offending package: dsh-tower@2\.9\.14 \(the package this script upgrades, not a foreign dependency\)/)
  assert.match(output, /not added: dsh-tower is the package this script upgrades/)
  assert.match(output, /^  - dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13 \|\| 2\.9\.14$/m)
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /2\.9\.14/, 'dsh-tower is never excluded automatically')
  assert.match(output, /manual recovery \(add the exclude line above first\)/)
  assert.equal(calls(fixture).length, 1)
})

test('an existing backup is kept instead of overwritten', (t) => {
  const fixture = makeFixture(t)
  const original = fs.readFileSync(fixture.manifest)
  fs.writeFileSync(`${fixture.manifest}.bak-2.9.13`, 'sentinel-backup\n')
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.9.13' } },
  )

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /existing backup kept/)
  assert.equal(fs.readFileSync(`${fixture.manifest}.bak-2.9.13`, 'utf8'), 'sentinel-backup\n')
  assert.notEqual(fs.readFileSync(fixture.manifest).equals(original), true)
})

test('an already-installed target is a no-op with exit 0 and needs no pnpm', (t) => {
  const fixture = makeFixture(t, {
    dependency: '2.9.13',
    exclude: 'dsh-tower@2.9.12 || 2.9.13',
    installedVersion: '2.9.13',
  })
  const result = run(['--profile', fixture.profile, '--version', '2.9.13'], { env: withoutPnpm(fixture) })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /nothing to do/)
  assert.match(result.stdout, /expected tower_mode\.pluginVersion after reload: 2\.9\.13/)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true)
  assert.equal(fs.existsSync(`${fixture.manifest}.bak-2.9.13`), false)
  assert.deepEqual(calls(fixture), [])
})

test('refuses a missing profile and a bad version before reading the profile', (t) => {
  const missingOption = run(['--version', '2.9.13'])
  assert.equal(missingOption.status, 2)
  assert.match(missingOption.stderr, /--profile <dir> is required/)
  assert.match(missingOption.stderr, /usage:/)

  const fixture = makeFixture(t)
  const missingProfile = run(['--profile', path.join(fixture.root, 'absent'), '--version', '2.9.13'])
  assert.equal(missingProfile.status, 1)
  assert.match(missingProfile.stderr, /does not exist/)

  const notDirectory = path.join(fixture.root, 'plain-file')
  fs.writeFileSync(notDirectory, 'not a directory\n')
  const notDir = run(['--profile', notDirectory, '--version', '2.9.13'])
  assert.equal(notDir.status, 1)
  assert.match(notDir.stderr, /is not a directory/)

  const missingVersion = run(['--profile', fixture.profile])
  assert.equal(missingVersion.status, 2)
  assert.match(missingVersion.stderr, /--version <version> is required/)

  const badVersion = run(['--profile', fixture.profile, '--version', 'latest'])
  assert.equal(badVersion.status, 1)
  assert.match(badVersion.stderr, /exact release version like 2\.9\.13/)
})

test('refuses a profile with no package.json or no dsh-tower dependency', (t) => {
  const noManifest = makeFixture(t, { packageJson: false })
  const missing = run(['--profile', noManifest.profile, '--version', '2.9.13'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /package\.json not found/)
  assert.match(missing.stderr, /DSH profile/)

  const noDependency = makeFixture(t, { dependency: null })
  const absent = run(['--profile', noDependency.profile, '--version', '2.9.13'])
  assert.equal(absent.status, 1)
  assert.match(absent.stderr, /has no dsh-tower dependency/)
  assert.match(absent.stderr, /dsh plugin --profile <name> add dsh-tower/)
  assert.equal(fs.readFileSync(noDependency.manifest).equals(noDependency.manifestBytes), true)
})

test('refuses a profile with no minimumReleaseAgeExclude entry for dsh-tower', (t) => {
  const noEntry = makeFixture(t, { exclude: null })
  const absent = run(['--profile', noEntry.profile, '--version', '2.9.13'])
  assert.equal(absent.status, 1)
  assert.match(absent.stderr, /minimumReleaseAgeExclude has no dsh-tower@\.\.\. entry/)
  assert.equal(fs.readFileSync(noEntry.workspace).equals(noEntry.workspaceBytes), true)

  const noKey = makeFixture(t, { workspaceKey: false })
  const missing = run(['--profile', noKey.profile, '--version', '2.9.13'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /has no minimumReleaseAgeExclude list/)

  const noWorkspace = makeFixture(t, { workspace: false })
  const gone = run(['--profile', noWorkspace.profile, '--version', '2.9.13'])
  assert.equal(gone.status, 1)
  assert.match(gone.stderr, /pnpm-workspace\.yaml not found/)
})

test('refuses when pnpm is not on PATH, before any file changes', (t) => {
  const fixture = makeFixture(t)
  const result = run(['--profile', fixture.profile, '--version', '2.9.13'], { env: withoutPnpm(fixture) })

  assert.equal(result.status, 1)
  assert.match(result.stderr, /pnpm not found on PATH/)
  assert.match(result.stderr, /corepack enable pnpm/)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true)
  assert.equal(fs.existsSync(`${fixture.manifest}.bak-2.9.13`), false)
})
