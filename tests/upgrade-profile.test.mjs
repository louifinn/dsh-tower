import './helpers/ptc-stub.mjs'
// #298: the profile upgrade has to be runnable without the running plugin
// manager. These cases drive `scripts/upgrade-profile.mjs` against a temporary
// profile and a fake pnpm shim (passed through `--pnpm`; no real pnpm runs):
//
//   - dry-run is the default and is inert, byte for byte;
//   - --apply backs both files up, edits the dependency and the release-age
//     exclusion, calls pnpm once with `install --prefer-offline`, and verifies
//     the installed package version;
//   - a failing or refused pnpm restores the pre-run bytes of package.json,
//     pnpm-workspace.yaml and pnpm-lock.yaml, keeps the backups, and reports
//     exactly what was restored and what was not verified (#335);
//   - #308: a broken lockfile is retried once with `--fix-lockfile`; if the
//     retry then hits a release-age policy, the report names the offending
//     package and prints the exact `minimumReleaseAgeExclude` line as manual
//     advice. A refused install is rolled back completely, so neither a
//     foreign line nor a dsh-tower exclude is left written;
//   - #308/F356: the broken-lockfile retry keeps `--fix-lockfile` with the
//     inherited pnpm environment; its success summary, verification-failure
//     note and exhausted-retry manual remedy report only the flags and
//     environment that actually ran (never CI=true or --no-frozen-lockfile);
//   - #416: ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY and
//     ERR_PNPM_OUTDATED_LOCKFILE are recovered by the same one bounded retry
//     with explicit `--no-frozen-lockfile` and CI=true in the pnpm child
//     environment (also on rc.N real-profile fixtures whose lockfile pins the
//     old prerelease); a release-age refusal after that retry is never
//     bypassed and rollback is still byte-exact, while an exhausted retry
//     reports the flags/environment actually used and a manual remedy instead
//     of printing the identical failing command alone;
//   - #335: a wrapped plain YAML exclude item is parsed and folded as a whole
//     and appended on its last continuation line; already-present versions on
//     a continuation line are detected; shapes that cannot be edited exactly
//     are refused before any write;
//   - #328: after pnpm exits 0 the installed manifest is polled for a bounded
//     window before reporting a false verification failure;
//   - #390: an upgraded legacy profile still listing dsh-tower-ui/tower-ui
//     (dependency, dsh.profile.bundles entry, profile cordis.patch.yml loader
//     row and a stale node_modules package) gets an explicit PENDING LEGACY UI
//     MIGRATION warning on dry-run and, on --apply, an editable cleanup with
//     .bak backups plus a verified root-UI state; an uneditable legacy row
//     refuses success with the exact manual remediation and writes nothing;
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

// #390: legacy upgraded profiles can still list the retired separate UI
// package in package.json, in dsh.profile.bundles and as a legacy loader row.
const LEGACY_MANIFEST = (dependency = '3.0.0-rc.1') => ({
  name: 'dsh-profile-test',
  private: true,
  dependencies: { 'dsh-tower': dependency, 'dsh-tower-ui': '0.3.0', other: '1.0.0' },
  devDependencies: { 'tower-ui': '0.3.0' },
  dsh: { profile: { bundles: ['dsh-tower-ui', 'tower-ui', 'dsh-tower'] } },
})

const LEGACY_PATCH = [
  '# profile overlay',
  '- insert:',
  '    - id: tower-ui',
  "      name: 'dsh-tower-ui'",
  '      disabled: false',
  '    - id: another-row',
  '      name: another-plugin',
  '',
].join('\n')

const UNEDITABLE_LEGACY_PATCH = [
  '# profile overlay',
  '- insert:',
  '    - { id: tower-ui, name: dsh-tower-ui }',
  '',
].join('\n')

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

// #335: the wrapped entry from the real 2.11.1 profile failure: one plain YAML
// list item across three physical lines, plus two neighbours that must keep
// their exact bytes (one with a trailing comment).
const WRAPPED_WORKSPACE = [
  'packages:',
  '  - .',
  '',
  'nodeLinker: hoisted',
  'autoInstallPeers: false',
  'minimumReleaseAgeExclude:',
  '  - dsh-context@0.86.0',
  '  - dsh-tower@2.3.0 || 2.4.0 || 2.5.0 || 2.6.0 || 2.7.0 ||',
  '    2.8.0 || 2.8.1 || 2.9.0 || 2.9.6 ||',
  '    2.9.7 || 2.10.0 || 2.10.1 || 2.11.0',
  '  - other-pkg@1.0.0 || 1.0.1 # keep this trailing comment',
  '',
].join('\n')

const WRAPPED_WORKSPACE_AT_2_11_1 = WRAPPED_WORKSPACE.replace(
  '    2.9.7 || 2.10.0 || 2.10.1 || 2.11.0\n',
  '    2.9.7 || 2.10.0 || 2.10.1 || 2.11.0 || 2.11.1\n',
)

const LOCKFILE = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dsh-tower:\n        specifier: 2.11.0\n        version: 2.11.0\n"

// #416: the real 3.0.0-rc.3 desktop profile shape: the manifest was on rc.3
// and pnpm-lock.yaml still pinned that specifier when the upgrade to rc.4 ran.
const RC_MANIFEST = (dependency = '3.0.0-rc.3') => ({
  name: 'dsh-profile-test',
  private: true,
  dependencies: { 'dsh-tower': dependency, other: '1.0.0' },
  dsh: { profile: { bundles: ['dsh-tower'] } },
})

const RC_LOCKFILE = "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dsh-tower:\n        specifier: 3.0.0-rc.3\n        version: 3.0.0-rc.3\n"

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
    const manifest = options.manifest !== undefined
      ? options.manifest
      : options.dependency === null ? { ...MANIFEST(), dependencies: { other: '1.0.0' } } : MANIFEST(options.dependency)
    fs.writeFileSync(path.join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  if (options.workspace !== false) {
    fs.writeFileSync(
      path.join(profile, 'pnpm-workspace.yaml'),
      options.workspaceText !== undefined ? options.workspaceText : WORKSPACE(options.exclude, { key: options.workspaceKey !== false }),
    )
  }
  if (options.lockfile !== undefined) {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), options.lockfile)
  }
  if (options.patchText !== undefined) {
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), options.patchText)
  }
  if (options.staleLegacyPackage) {
    const legacy = path.join(profile, 'node_modules', options.staleLegacyPackage)
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(
      path.join(legacy, 'package.json'),
      `${JSON.stringify({ name: options.staleLegacyPackage, version: '0.3.0' }, null, 2)}\n`,
    )
    fs.writeFileSync(path.join(legacy, 'client.js'), '// stale legacy separate UI package fixture\n')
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
      "import { spawn } from 'node:child_process'",
      'const log = process.env.FAKE_PNPM_LOG',
      'const argv = process.argv.slice(2)',
      "const env = { CI: process.env.CI ?? null, npm_config_frozen_lockfile: process.env.npm_config_frozen_lockfile ?? null }",
      "if (log) fs.appendFileSync(log, JSON.stringify({ cwd: process.cwd(), argv, env }) + '\\n')",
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
      "const nonTtyRefusal = [",
      "  'ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY  Aborted removal of modules directory due to no TTY',",
      "  'If you are running pnpm in CI, set the CI environment variable to \"true\".',",
      "  '',",
      "].join('\\n')",
      "const outdatedLockfile = [",
      "  'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with <ROOT>/package.json',",
      "  '',",
      "  '* 1 dependencies are mismatched:',",
      "  '  - dsh-tower (lockfile: 3.0.0-rc.3, manifest: 3.0.0-rc.4)',",
      "  '',",
      "].join('\\n')",
      "const mode = process.env.FAKE_PNPM_FAIL ?? ''",
      "const fix = argv.includes('--fix-lockfile')",
      "const noFrozen = argv.includes('--no-frozen-lockfile')",
      "const nonInteractive = noFrozen && process.env.CI === 'true'",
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
      "} else if (mode === 'broken-always') {",
      '  process.stderr.write(brokenLockfile)',
      '  code = 1',
      "} else if (mode === 'policy') {",
      '  process.stderr.write(policyRefusal)',
      '  code = 1',
      "} else if (mode === 'non-tty-once') {",
      '  if (!nonInteractive) {',
      "    process.stderr.write(process.env.CI === 'true' ? outdatedLockfile : nonTtyRefusal)",
      '    code = 1',
      '  }',
      "} else if (mode === 'outdated-once') {",
      '  if (!noFrozen) {',
      '    process.stderr.write(outdatedLockfile)',
      '    code = 1',
      '  }',
      "} else if (mode === 'non-tty-always') {",
      '  process.stderr.write(nonTtyRefusal)',
      '  code = 1',
      "} else if (mode === 'outdated-always') {",
      '  process.stderr.write(outdatedLockfile)',
      '  code = 1',
      "} else if (mode === 'non-tty-policy') {",
      '  if (!nonInteractive) {',
      '    process.stderr.write(nonTtyRefusal)',
      '    code = 1',
      '  } else {',
      '    process.stderr.write(policyRefusal)',
      '    code = 1',
      '  }',
      "} else if (mode === 'outdated-policy') {",
      '  if (!noFrozen) {',
      '    process.stderr.write(outdatedLockfile)',
      '    code = 1',
      '  } else {',
      '    process.stderr.write(policyRefusal)',
      '    code = 1',
      '  }',
      '}',
      'if (code !== 0 && process.env.FAKE_PNPM_MUTATE_LOCK_ON_FAIL) {',
      "  fs.writeFileSync(path.join(process.cwd(), 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\\n# rewritten by the refused install\\n')",
      '}',
      'if (code === 0) {',
      '  const writeLock = process.env.FAKE_PNPM_WRITE_LOCK_VERSION',
      '  if (writeLock) {',
      "    fs.writeFileSync(path.join(process.cwd(), 'pnpm-lock.yaml'), \"lockfileVersion: '9.0'\\nimporters:\\n  .:\\n    dependencies:\\n      dsh-tower:\\n        specifier: \" + writeLock + \"\\n        version: \" + writeLock + \"\\n\")",
      '  }',
      '  const write = process.env.FAKE_PNPM_WRITE_VERSION',
      '  if (write) {',
      "    const delay = Number(process.env.FAKE_PNPM_WRITE_DELAY_MS ?? '0')",
      '    if (delay > 0) {',
      '      const child = spawn(process.execPath, [process.env.FAKE_PNPM_WRITER, process.cwd(), write, String(delay)], { detached: true, stdio: "ignore", windowsHide: true })',
      '      child.unref()',
      '    } else {',
      "      const target = path.join(process.cwd(), 'node_modules', 'dsh-tower')",
      '      fs.mkdirSync(target, { recursive: true })',
      "      fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'dsh-tower', version: write }, null, 2) + '\\n')",
      '    }',
      '  }',
      '}',
      'process.exit(code)',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(root, 'delayed-write.mjs'),
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'const [directory, version, delay] = process.argv.slice(2)',
      'setTimeout(() => {',
      "  const target = path.join(directory, 'node_modules', 'dsh-tower')",
      '  fs.mkdirSync(target, { recursive: true })',
      "  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'dsh-tower', version }, null, 2) + '\\n')",
      '}, Number(delay))',
      '',
    ].join('\n'),
  )

  const pack = {
    root,
    profile,
    shim,
    writer: path.join(root, 'delayed-write.mjs'),
    log: path.join(root, 'pnpm-calls.log'),
    manifest: path.join(profile, 'package.json'),
    workspace: path.join(profile, 'pnpm-workspace.yaml'),
    lockfile: path.join(profile, 'pnpm-lock.yaml'),
    patch: path.join(profile, 'cordis.patch.yml'),
  }
  if (fs.existsSync(pack.manifest)) pack.manifestBytes = fs.readFileSync(pack.manifest)
  if (fs.existsSync(pack.workspace)) pack.workspaceBytes = fs.readFileSync(pack.workspace)
  if (fs.existsSync(pack.lockfile)) pack.lockfileBytes = fs.readFileSync(pack.lockfile)
  if (fs.existsSync(pack.patch)) pack.patchBytes = fs.readFileSync(pack.patch)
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

function backupBytes(fixture, version = '2.9.13') {
  return {
    manifest: fs.readFileSync(fixture.manifest + '.bak-' + version),
    workspace: fs.readFileSync(fixture.workspace + '.bak-' + version),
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

test('a failing pnpm restores the pre-run bytes, keeps the backups, and never claims success', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_EXIT: '5', FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1' } },
  )

  assert.notEqual(result.status, 0)
  const output = combined(result)
  assert.match(output, /pnpm install failed \(5\)/)
  assert.match(output, /restored to their pre-run state/)
  assert.doesNotMatch(output, /were NOT rolled back/)
  assert.match(output, /not verified: node_modules\/dsh-tower\/package\.json/)
  assert.match(output, /restored: package\.json \(/)
  assert.match(output, /restored: pnpm-workspace\.yaml \(/)
  assert.match(output, /package\.json\.bak-2\.9\.13/)
  assert.match(output, /pnpm-workspace\.yaml\.bak-2\.9\.13/)
  assert.match(output, /retry: node scripts\/upgrade-profile\.mjs/)

  // Every file the run edited is back to its pre-run bytes, while the backups
  // still hold those same pre-run bytes and the installed package is untouched.
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'package.json is byte-identical')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml is byte-identical')
  assert.equal(fs.existsSync(fixture.lockfile), false, 'no lockfile is invented or left behind')
  const backups = backupBytes(fixture)
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true)
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version, '2.9.12')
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
        CI: 'false',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY/)
  assert.match(output, /Broken lockfile/)
  assert.match(output, /retrying the install once with --fix-lockfile/)
  assert.match(output, /^  install recovery: one bounded retry succeeded with pnpm install --prefer-offline --fix-lockfile$/m)
  const recoveryLine = output.split(/\r?\n/).find((line) => line.startsWith('  install recovery:'))
  assert.doesNotMatch(recoveryLine, /CI=true|child environment/i, 'the #308 broken-lockfile retry keeps the inherited environment and must not claim CI=true in its success summary')

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2, 'one plain install, then one lockfile repair')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'])
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--fix-lockfile'])
  assert.equal(recorded[1].env.CI, 'false', 'the #308 retry inherits the parent environment unchanged')
  assert.equal(path.resolve(recorded[1].cwd), path.resolve(fixture.profile))

  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  assert.match(fs.readFileSync(fixture.workspace, 'utf8'), /dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13/)
  assert.equal(backupBytes(fixture).workspace.equals(fixture.workspaceBytes), true)
  assert.match(output, /upgrade-profile: applied dsh-tower@2\.9\.13/)
})

// F356-1: the #308 retry never sets CI=true, so the post-install
// verification-failure note must name only the command/env it actually used.
test('#308/F356-1 broken-lockfile retry verification failure reports the actual command without a CI=true claim', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'broken-once',
        CI: 'false',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 1, output)
  assert.match(output, /^upgrade-profile: pnpm install finished \(recovered with pnpm install --prefer-offline --fix-lockfile\), but after waiting up to 3s node_modules\/dsh-tower\/package\.json reports 2\.9\.12, expected 2\.9\.13$/m)
  const verificationFailureLine = output.split(/\r?\n/).find((line) => line.startsWith('upgrade-profile: pnpm install finished'))
  assert.doesNotMatch(verificationFailureLine, /CI=true|child environment/i, 'the verification-failure note must not claim CI=true when the retry kept the inherited environment')
  assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/)

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2)
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--fix-lockfile'])
  assert.equal(recorded[1].env.CI, 'false')
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true)
})

// F356-2: an exhausted #308 retry must not invent --no-frozen-lockfile or
// CI=true in its manual recovery: pnpm only ran --fix-lockfile with the
// inherited environment.
test('#308/F356-2 an exhausted broken-lockfile retry reports only the flags and environment that actually ran', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12', lockfile: LOCKFILE })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'broken-always',
        FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1',
        CI: 'false',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 1, output)
  assert.match(output, /ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY/)
  assert.match(output, /Broken lockfile/)
  assert.match(output, /pnpm install failed \(1\) after retrying with --fix-lockfile in /)
  assert.match(output, /automatic recovery exhausted: the one bounded retry already ran pnpm install --prefer-offline --fix-lockfile after ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY, and it also failed \(status 1\)\./)
  assert.match(output, /do not rerun this script unchanged as the only next step/)
  assert.match(output, /manual recovery:/)
  const exhaustedOutput = output.slice(output.indexOf('automatic recovery exhausted'))
  assert.ok(exhaustedOutput.length > 0)
  assert.ok(
    exhaustedOutput.includes('PowerShell: pnpm install --prefer-offline --fix-lockfile\n'),
    'PowerShell remedy names only the flag the retry actually used and does not invent a CI assignment',
  )
  assert.ok(
    exhaustedOutput.includes('bash:       pnpm install --prefer-offline --fix-lockfile\n'),
    'bash remedy names only the flag the retry actually used and does not invent CI=true',
  )
  assert.doesNotMatch(exhaustedOutput, /CI=true|child environment/i, 'the exhausted #308 guidance must not claim CI=true was used')
  assert.doesNotMatch(exhaustedOutput, /--no-frozen-lockfile/, 'the manual remedy must not add a flag the retry never ran')
  assert.doesNotMatch(output, /^\s*retry: node scripts\/upgrade-profile\.mjs/m)
  assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/)

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2, 'exactly one bounded retry, never a third install')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'])
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--fix-lockfile'])
  assert.equal(recorded[1].env.CI, 'false')
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'package.json is byte-identical')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml is byte-identical')
  assert.equal(fs.readFileSync(fixture.lockfile).equals(fixture.lockfileBytes), true, 'the lockfile rewritten by failures is restored byte for byte')
})

test('#308 a release-age refusal after the retry names the foreign package, prints its exclude line and rolls everything back', (t) => {
  const fixture = makeFixture(t, {
    installedVersion: '2.9.12',
    lockfile: "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dsh-tower:\n        specifier: 2.9.12\n        version: 2.9.12\n",
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'broken-policy',
        FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1',
      },
    },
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
  assert.match(output, /not written: the install was refused and the profile was restored/)
  assert.match(output, /^  - billion-context@0\.1\.219$/m, 'the exact exclude line is printed')
  assert.doesNotMatch(output, /added this line under minimumReleaseAgeExclude/, 'nothing is left added on a refusal')
  assert.match(output, /restored to their pre-run state/)

  // #335: all three profile files are byte-identical to their pre-run state.
  // pnpm rewrote pnpm-lock.yaml before refusing; the script restores it too.
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'package.json is byte-identical')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml is byte-identical')
  assert.equal(fs.readFileSync(fixture.lockfile).equals(fixture.lockfileBytes), true, 'the rewritten lockfile is restored byte for byte')
  assert.doesNotMatch(fs.readFileSync(fixture.lockfile, 'utf8'), /rewritten by the refused install/)
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /billion-context|2\.9\.13/)
  assert.match(output, /restored: pnpm-lock\.yaml \(/)
  const backups = backupBytes(fixture)
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true)
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true)

  // The advice is the truthful manual recovery: add the printed line by hand,
  // then re-run the script (which re-applies the pin and runs the install).
  assert.match(output, /manual recovery \(add the exclude line\(s\) above by hand first\):/)
  assert.match(output, /re-run the upgrade: node scripts\/upgrade-profile\.mjs --profile .* --version 2\.9\.13 --apply/)
  assert.match(output, /verify node_modules\/dsh-tower\/package\.json reports 2\.9\.13/)
  assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/)
  assert.equal(calls(fixture).length, 2, 'the policy refusal is reported from the retry, not a third install')
})

test('#308 foreign policy advice appends to the existing entry, and a refusal without a broken lockfile is not retried', (t) => {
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
  assert.match(output, /not written: the install was refused and the profile was restored/)
  assert.match(output, /^  - dsh-context@0\.86\.0 \|\| 0\.86\.1$/m)
  assert.doesNotMatch(output, /added this line under minimumReleaseAgeExclude/)
  // The suggestion is printed only; byte-identical files are the acceptance.
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'the workspace stays at its pre-run bytes')
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'the manifest stays at its pre-run bytes')
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /0\.86\.1/, 'the foreign line is not left written')
  assert.equal(calls(fixture).length, 1, 'a policy refusal with an intact lockfile is not retried')
  assert.match(output, /manual recovery \(add the exclude line\(s\) above by hand first\):/)
})

test('#308 the script never leaves a release-age exclusion for dsh-tower itself on a refused install', (t) => {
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
  assert.match(output, /explicit decision: dsh-tower is the package this script upgrades; excluding it stays a manual policy decision\. Any exclude added for this run was rolled back/)
  assert.doesNotMatch(output, /not added:/, 'the message must not claim the entry was never edited')
  assert.match(output, /^  - dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13 \|\| 2\.9\.14$/m)
  // Neither the upgrade target nor the refused version is left in the profile.
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'the workspace is byte-identical to its pre-run state')
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'the manifest is byte-identical to its pre-run state')
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /2\.9\.13|2\.9\.14/, 'dsh-tower is not left excluded automatically')
  assert.match(output, /manual recovery \(add the exclude line\(s\) above by hand first\):/)
  assert.equal(calls(fixture).length, 1)
})

test('#416 a normal non-TTY --apply upgrades an rc.3 profile whose lockfile still pins the old specifier', (t) => {
  const fixture = makeFixture(t, {
    manifest: RC_MANIFEST(),
    exclude: 'dsh-tower@3.0.0-rc.3',
    installedVersion: '3.0.0-rc.3',
    lockfile: RC_LOCKFILE,
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '3.0.0-rc.4', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'non-tty-once',
        FAKE_PNPM_WRITE_VERSION: '3.0.0-rc.4',
        FAKE_PNPM_WRITE_LOCK_VERSION: '3.0.0-rc.4',
        CI: '',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/)
  assert.match(output, /non-TTY node_modules purge/)
  assert.match(output, /retrying the install once with --no-frozen-lockfile \(CI=true in the pnpm child environment\)/)
  assert.match(output, /install recovery: one bounded retry succeeded with pnpm install --prefer-offline --no-frozen-lockfile \(child environment CI=true\)/)

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2, 'the documented command needs only the one bounded recovery retry')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'])
  assert.notEqual(recorded[0].env.CI, 'true', 'the first attempt uses the plain environment')
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--no-frozen-lockfile'])
  assert.equal(recorded[1].env.CI, 'true', 'the retry lets pnpm recreate node_modules non-interactively')
  assert.equal(path.resolve(recorded[1].cwd), path.resolve(fixture.profile))

  const manifest = JSON.parse(fs.readFileSync(fixture.manifest, 'utf8'))
  assert.equal(manifest.dependencies['dsh-tower'], '3.0.0-rc.4')
  assert.equal(manifest.dependencies.other, '1.0.0')
  assert.equal(
    fs.readFileSync(fixture.workspace, 'utf8').includes('  - dsh-tower@3.0.0-rc.3 || 3.0.0-rc.4\n'),
    true,
    'the rc.4 exclusion is appended to the rc.3 entry',
  )
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version,
    '3.0.0-rc.4',
  )
  assert.equal(
    fs.readFileSync(fixture.lockfile, 'utf8'),
    "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dsh-tower:\n        specifier: 3.0.0-rc.4\n        version: 3.0.0-rc.4\n",
    'the lockfile now matches the rc.4 pin',
  )
  const backups = backupBytes(fixture, '3.0.0-rc.4')
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true, 'the manifest backup is the pre-run rc.3 bytes')
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true, 'the workspace backup is the pre-run rc.3 bytes')
  assert.match(output, /upgrade-profile: applied dsh-tower@3\.0\.0-rc\.4/)
  assert.match(output, /expected tower_mode\.pluginVersion after reload: 3\.0\.0-rc\.4/)
})

test('#416 ERR_PNPM_OUTDATED_LOCKFILE under an ambient frozen CI environment is retried once with explicit --no-frozen-lockfile', (t) => {
  const fixture = makeFixture(t, {
    installedVersion: '2.9.12',
    lockfile: "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dsh-tower:\n        specifier: 2.9.12\n        version: 2.9.12\n",
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'outdated-once',
        FAKE_PNPM_WRITE_VERSION: '2.9.13',
        FAKE_PNPM_WRITE_LOCK_VERSION: '2.9.13',
        CI: 'true',
        npm_config_frozen_lockfile: 'true',
      },
    },
  )

  const output = combined(result)
  assert.equal(result.status, 0, output)
  assert.match(output, /ERR_PNPM_OUTDATED_LOCKFILE/)
  assert.match(output, /stale lockfile: pnpm-lock\.yaml does not match the profile pin/)
  assert.match(output, /retrying the install once with --no-frozen-lockfile \(CI=true in the pnpm child environment\)/)
  assert.match(output, /install recovery: one bounded retry succeeded with pnpm install --prefer-offline --no-frozen-lockfile \(child environment CI=true\)/)

  const recorded = calls(fixture)
  assert.equal(recorded.length, 2, 'one plain attempt, then the single bounded retry')
  assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'])
  assert.equal(recorded[0].env.CI, 'true', 'the parent CI=true made frozen-lockfile implicit on the first attempt')
  assert.equal(recorded[0].env.npm_config_frozen_lockfile, 'true', 'the parent environment had a frozen-lockfile override')
  assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--no-frozen-lockfile'], 'the retry passes the flag explicitly')
  assert.equal(recorded[1].env.CI, 'true')
  assert.equal(recorded[1].env.npm_config_frozen_lockfile, null, 'the retry does not rely on the parent frozen-lockfile override')

  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  assert.match(fs.readFileSync(fixture.workspace, 'utf8'), /dsh-tower@2\.9\.10 \|\| 2\.9\.11 \|\| 2\.9\.13/)
  assert.match(fs.readFileSync(fixture.lockfile, 'utf8'), /specifier: 2\.9\.13/)
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version,
    '2.9.13',
  )
  assert.equal(backupBytes(fixture).manifest.equals(fixture.manifestBytes), true)
  assert.match(output, /upgrade-profile: applied dsh-tower@2\.9\.13/)
})

test('#416 a release-age policy refusal after either recovery retry is never bypassed and restores every profile file byte-for-byte', (t) => {
  for (const scenario of [
    { mode: 'non-tty-policy', first: /ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/, recovery: /non-TTY node_modules purge/ },
    { mode: 'outdated-policy', first: /ERR_PNPM_OUTDATED_LOCKFILE/, recovery: /stale lockfile: pnpm-lock\.yaml does not match the profile pin/ },
  ]) {
    const fixture = makeFixture(t, {
      manifest: RC_MANIFEST(),
      exclude: 'dsh-tower@3.0.0-rc.3',
      installedVersion: '3.0.0-rc.3',
      lockfile: RC_LOCKFILE,
    })
    const result = run(
      ['--profile', fixture.profile, '--version', '3.0.0-rc.4', '--apply', '--pnpm', fixture.shim],
      {
        env: {
          FAKE_PNPM_LOG: fixture.log,
          FAKE_PNPM_FAIL: scenario.mode,
          FAKE_PNPM_POLICY: 'dsh-tower@3.0.0-rc.4',
          FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1',
          CI: '',
        },
      },
    )

    const output = combined(result)
    const label = scenario.mode + ': '
    assert.equal(result.status, 1, label + output)
    assert.match(output, scenario.first, label + 'the first failure is replayed')
    assert.match(output, scenario.recovery, label + 'the recovery state is named')
    assert.match(output, /retrying the install once with --no-frozen-lockfile \(CI=true in the pnpm child environment\)/, label + 'the bounded retry reports the flags and environment it uses')
    assert.match(output, /pnpm install failed \(1\) after retrying with --no-frozen-lockfile with CI=true in the pnpm child environment/, label + 'the failure header reports the retry actually run')
    assert.match(output, /The retry with --no-frozen-lockfile and child environment CI=true ran, but the resolver still refused a version/, label + 'the policy report names the retry actually run')
    assert.match(output, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/, label + 'pnpm policy refusal is replayed')
    assert.match(output, /offending package: dsh-tower@3\.0\.0-rc\.4 \(the package this script upgrades, not a foreign dependency\)/, label)
    assert.match(output, /explicit decision: dsh-tower is the package this script upgrades; excluding it stays a manual policy decision/, label)
    assert.match(output, /manual recovery \(add the exclude line\(s\) above by hand first\):/, label)
    assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/, label)

    const recorded = calls(fixture)
    assert.equal(recorded.length, 2, label + 'a policy refusal is never retried a second time')
    assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'], label)
    assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--no-frozen-lockfile'], label)
    assert.equal(recorded[1].env.CI, 'true', label)

    assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, label + 'package.json is byte-identical')
    assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, label + 'pnpm-workspace.yaml is byte-identical')
    assert.equal(fs.readFileSync(fixture.lockfile).equals(fixture.lockfileBytes), true, label + 'the lockfile rewritten by the refused retry is restored byte for byte')
    assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /3\.0\.0-rc\.4/, label + 'no exclusion for the refused version is left behind')
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version,
      '3.0.0-rc.3',
      label + 'the installed rc.3 package is untouched',
    )
    const backups = backupBytes(fixture, '3.0.0-rc.4')
    assert.equal(backups.manifest.equals(fixture.manifestBytes), true, label)
    assert.equal(backups.workspace.equals(fixture.workspaceBytes), true, label)
  }
})

test('#416 an exhausted non-TTY or stale-lockfile recovery fails closed with actionable manual recovery', (t) => {
  for (const scenario of [
    { mode: 'non-tty-always', first: /ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/, hint: /remove or move aside .*node_modules|interactive terminal/ },
    { mode: 'outdated-always', first: /ERR_PNPM_OUTDATED_LOCKFILE/, hint: /npm_config_frozen_lockfile/ },
  ]) {
    const fixture = makeFixture(t, { installedVersion: '2.9.12', lockfile: LOCKFILE })
    const result = run(
      ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
      {
        env: {
          FAKE_PNPM_LOG: fixture.log,
          FAKE_PNPM_FAIL: scenario.mode,
          FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1',
          CI: '',
        },
      },
    )

    const output = combined(result)
    const label = scenario.mode + ': '
    assert.equal(result.status, 1, label + output)
    assert.match(output, scenario.first, label + 'the pnpm failure is replayed')
    assert.match(output, /pnpm install failed \(1\) after retrying with --no-frozen-lockfile with CI=true in the pnpm child environment/, label)
    assert.match(output, /automatic recovery exhausted: the one bounded retry already ran pnpm install --prefer-offline --no-frozen-lockfile with CI=true in the pnpm child environment/, label)
    assert.match(output, /do not rerun this script unchanged as the only next step/, label)
    assert.match(output, /manual recovery:/, label)
    assert.match(output, scenario.hint, label + 'the remedy names the condition to fix')
    assert.ok(
      output.includes("PowerShell: $env:CI = 'true'; pnpm install --prefer-offline --no-frozen-lockfile"),
      label + 'PowerShell remedy names the flags actually used',
    )
    assert.ok(
      output.includes('bash:       CI=true pnpm install --prefer-offline --no-frozen-lockfile'),
      label + 'bash remedy names the flags actually used',
    )
    assert.doesNotMatch(output, /^\s*retry: node scripts\/upgrade-profile\.mjs/m, label + 'the identical script command is not printed as the next step')
    assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/, label)

    const recorded = calls(fixture)
    assert.equal(recorded.length, 2, label + 'exactly one bounded retry, never an unbounded loop')
    assert.deepEqual(recorded[0].argv, ['install', '--prefer-offline'], label)
    assert.deepEqual(recorded[1].argv, ['install', '--prefer-offline', '--no-frozen-lockfile'], label)
    assert.equal(recorded[1].env.CI, 'true', label)

    assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, label + 'package.json is byte-identical')
    assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, label + 'pnpm-workspace.yaml is byte-identical')
    assert.equal(fs.readFileSync(fixture.lockfile).equals(fixture.lockfileBytes), true, label + 'the lockfile touched by failures is restored byte for byte')
    assert.equal(backupBytes(fixture).manifest.equals(fixture.manifestBytes), true, label)
    assert.equal(backupBytes(fixture).workspace.equals(fixture.workspaceBytes), true, label)
  }
})

test('#335 a three-line wrapped dsh-tower exclude is folded as a whole and appended to the last continuation line', (t) => {
  const fixture = makeFixture(t, { workspaceText: WRAPPED_WORKSPACE, installedVersion: '2.11.0' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.11.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.11.1' } },
  )

  assert.equal(result.status, 0, combined(result))
  // Exact expected file text: only the last continuation line gains || 2.11.1.
  assert.equal(fs.readFileSync(fixture.workspace, 'utf8'), WRAPPED_WORKSPACE_AT_2_11_1, 'workspace matches the exact expected text')
  const physical = fs.readFileSync(fixture.workspace, 'utf8').split('\n')
  assert.equal(physical[7], '  - dsh-tower@2.3.0 || 2.4.0 || 2.5.0 || 2.6.0 || 2.7.0 ||', 'first line keeps its bytes')
  assert.equal(physical[8], '    2.8.0 || 2.8.1 || 2.9.0 || 2.9.6 ||', 'second line keeps its bytes')
  assert.equal(physical[9], '    2.9.7 || 2.10.0 || 2.10.1 || 2.11.0 || 2.11.1', 'version appended on the third line')
  assert.equal(physical[10], '  - other-pkg@1.0.0 || 1.0.1 # keep this trailing comment', 'the next item and its comment keep their bytes')
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /\|\|\s*\|\|/, 'no doubled separator')
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.11.1')
  assert.equal(backupBytes(fixture, '2.11.1').workspace.equals(fixture.workspaceBytes), true, 'the backup is the original bytes')
  assert.match(result.stdout, /upgrade-profile: applied dsh-tower@2\.11\.1/)
})

test('#335 a wrapped exclude in a CRLF workspace keeps CRLF and every other byte', (t) => {
  const crlf = WRAPPED_WORKSPACE.replace(/\n/g, '\r\n')
  const expected = WRAPPED_WORKSPACE_AT_2_11_1.replace(/\n/g, '\r\n')
  const fixture = makeFixture(t, { workspaceText: crlf, installedVersion: '2.11.0' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.11.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.11.1' } },
  )

  assert.equal(result.status, 0, combined(result))
  assert.equal(fs.readFileSync(fixture.workspace, 'utf8'), expected, 'CRLF workspace matches the exact expected text')
  assert.equal(backupBytes(fixture, '2.11.1').workspace.equals(fixture.workspaceBytes), true)
})

test('#335 quoted single-line excludes and trailing comments keep working', (t) => {
  const workspace = [
    'packages:',
    '  - .',
    '',
    'minimumReleaseAgeExclude:',
    '  - dsh-context@0.86.0',
    '  - "dsh-tower@2.3.0 || 2.11.0" # keep this comment',
    '',
  ].join('\n')
  const expected = workspace.replace(
    '  - "dsh-tower@2.3.0 || 2.11.0" # keep this comment',
    '  - "dsh-tower@2.3.0 || 2.11.0 || 2.11.1" # keep this comment',
  )
  const fixture = makeFixture(t, { workspaceText: workspace, installedVersion: '2.11.0' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.11.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.11.1' } },
  )

  assert.equal(result.status, 0, combined(result))
  assert.equal(fs.readFileSync(fixture.workspace, 'utf8'), expected, 'quotes, comment and surrounding bytes are kept')
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.11.1')
})

test('#335 a target already present on the third continuation line is detected and left untouched', (t) => {
  const workspace = [
    'packages:',
    '  - .',
    '',
    'minimumReleaseAgeExclude:',
    '  - dsh-tower@2.3.0 || 2.7.0 ||',
    '    2.8.0 || 2.9.6 ||',
    '    2.9.7 || 2.11.0 || 2.11.1',
    '',
  ].join('\n')
  const fixture = makeFixture(t, { workspaceText: workspace, installedVersion: '2.11.0' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.11.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '2.11.1' } },
  )

  assert.equal(result.status, 0, combined(result))
  assert.match(result.stdout, /already contains \|\| 2\.11\.1 \(unchanged\)/, 'the plan reports the target as already excluded')
  const after = fs.readFileSync(fixture.workspace, 'utf8')
  assert.equal(after, workspace, 'the wrapped workspace is byte-identical: nothing appended')
  assert.equal((after.match(/2\.11\.1/g) ?? []).length, 1, '2.11.1 appears exactly once')
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.11.1')
  assert.equal(calls(fixture).length, 1, 'the install still runs to move node_modules')
})

test('#335 refuses wrapped dsh-tower shapes it cannot edit exactly, before any write', (t) => {
  const shapes = [
    ['multi-line double-quoted', ['  - "dsh-tower@2.9.10 ||', '    2.9.11"']],
    ['multi-line single-quoted', ["  - 'dsh-tower@2.9.10 ||", "    2.9.11'"]],
    ['comment inside a multi-line value', ['  - dsh-tower@2.9.10 || # keep in sync', '    2.9.11']],
    ['blank line inside a multi-line value', ['  - dsh-tower@2.9.10 ||', '', '    2.9.11']],
  ]
  for (const [label, excludeLines] of shapes) {
    const workspace = ['packages:', '  - .', '', 'minimumReleaseAgeExclude:', ...excludeLines, '  - dsh-context@0.86.0', ''].join('\n')
    const fixture = makeFixture(t, { workspaceText: workspace })
    const result = run(['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim], {
      env: { FAKE_PNPM_LOG: fixture.log },
    })

    assert.equal(result.status, 1, label + ': ' + combined(result))
    assert.match(combined(result), /cannot safely edit the dsh-tower minimumReleaseAgeExclude entry/, label + ': the refusal names the unsupported shape')
    assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, label + ': package.json is untouched')
    assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, label + ': pnpm-workspace.yaml is untouched')
    assert.equal(fs.existsSync(fixture.manifest + '.bak-2.9.13'), false, label + ': the refusal happens before backups or writes')
    assert.deepEqual(calls(fixture), [], label + ': pnpm never ran')
  }
})

test('#335 a refused install on a wrapped profile restores package.json, pnpm-workspace.yaml and pnpm-lock.yaml byte-for-byte', (t) => {
  const fixture = makeFixture(t, { workspaceText: WRAPPED_WORKSPACE, dependency: '2.11.0', installedVersion: '2.11.0', lockfile: LOCKFILE })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.11.1', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'policy',
        FAKE_PNPM_POLICY: 'dsh-tower@2.11.1',
        FAKE_PNPM_MUTATE_LOCK_ON_FAIL: '1',
      },
    },
  )

  assert.equal(result.status, 1, combined(result))
  const output = combined(result)
  assert.match(output, /pnpm install failed \(1\)/)
  assert.match(output, /restored to their pre-run state/)
  assert.match(output, /restored: package\.json \(/)
  assert.match(output, /restored: pnpm-workspace\.yaml \(/)
  assert.match(output, /restored: pnpm-lock\.yaml \(/)
  assert.match(output, /offending package: dsh-tower@2\.11\.1 \(the package this script upgrades, not a foreign dependency\)/)
  assert.match(output, /explicit decision: dsh-tower is the package this script upgrades; excluding it stays a manual policy decision\. Any exclude added for this run was rolled back/)
  assert.match(output, /rolled back/)
  assert.doesNotMatch(output, /not added:/, 'no not-added claim after the entry was tentatively edited')
  assert.match(output, /^    2\.9\.7 \|\| 2\.10\.0 \|\| 2\.10\.1 \|\| 2\.11\.0 \|\| 2\.11\.1$/m, 'the advice shows the complete folded manual line')
  assert.match(output, /manual recovery \(add the exclude line\(s\) above by hand first\):/)
  assert.match(output, /re-run the upgrade: node scripts\/upgrade-profile\.mjs --profile .* --version 2\.11\.1 --apply/)

  // The red proof for #335: all three files are byte-identical to pre-run, and
  // package.json is not ahead of node_modules or the lockfile.
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'package.json is byte-identical')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml is byte-identical')
  assert.equal(fs.readFileSync(fixture.lockfile).equals(fixture.lockfileBytes), true, 'pnpm-lock.yaml is byte-identical')
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.11.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version, '2.11.0')
  assert.match(fs.readFileSync(fixture.lockfile, 'utf8'), /version: 2\.11\.0/)
  assert.doesNotMatch(fs.readFileSync(fixture.workspace, 'utf8'), /2\.11\.1/, 'no exclusion for the target is left behind')
  const backups = backupBytes(fixture, '2.11.1')
  assert.equal(backups.manifest.equals(fixture.manifestBytes), true)
  assert.equal(backups.workspace.equals(fixture.workspaceBytes), true)
  assert.equal(calls(fixture).length, 1)
  assert.doesNotMatch(output, /upgrade-profile: applied|expected tower_mode\.pluginVersion after reload/)
})

test('#335 foreign policy advice on a wrapped entry appends || version to its last continuation line', (t) => {
  const workspace = [
    'packages:',
    '  - .',
    '',
    'minimumReleaseAgeExclude:',
    '  - dsh-context@0.86.0 || 0.86.1 ||',
    '    0.86.2 || 0.86.3',
    '  - dsh-tower@2.9.10 || 2.9.11 # pinned',
    '',
  ].join('\n')
  const fixture = makeFixture(t, { workspaceText: workspace, installedVersion: '2.9.12' })
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_FAIL: 'policy',
        FAKE_PNPM_POLICY: 'dsh-context@0.86.4',
      },
    },
  )

  assert.equal(result.status, 1, combined(result))
  const output = combined(result)
  assert.match(output, /offending package: dsh-context@0\.86\.4 \(foreign dependency, not dsh-tower\)/)
  assert.match(output, /not written: the install was refused and the profile was restored/)
  const advice = ['  - dsh-context@0.86.0 || 0.86.1 ||', '    0.86.2 || 0.86.3 || 0.86.4'].join('\n')
  assert.ok(output.includes(advice), 'the printed advice is the whole wrapped item with the version on its last line')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'the advice is printed only; the workspace is byte-identical')
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.doesNotMatch(output, /added this line under minimumReleaseAgeExclude/)
})

test('#328 a bounded verify retry waits for the installed manifest to appear after pnpm exits', (t) => {
  const fixture = makeFixture(t, { installedVersion: '2.9.12' })
  const started = Date.now()
  const result = run(
    ['--profile', fixture.profile, '--version', '2.9.13', '--apply', '--pnpm', fixture.shim],
    {
      env: {
        FAKE_PNPM_LOG: fixture.log,
        FAKE_PNPM_WRITE_VERSION: '2.9.13',
        FAKE_PNPM_WRITE_DELAY_MS: '400',
        FAKE_PNPM_WRITER: fixture.writer,
      },
    },
  )
  const elapsed = Date.now() - started
  const output = combined(result)

  assert.equal(result.status, 0, output)
  assert.match(output, /upgrade-profile: applied dsh-tower@2\.9\.13/)
  assert.match(output, /installed: node_modules\/dsh-tower\/package\.json version 2\.9\.13/)
  assert.doesNotMatch(output, /not verified|did not verify|reports nothing/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version, '2.9.13')
  assert.equal(JSON.parse(fs.readFileSync(fixture.manifest, 'utf8')).dependencies['dsh-tower'], '2.9.13')
  assert.ok(elapsed >= 300, 'the delayed write landed after pnpm exited (elapsed ' + elapsed + 'ms)')
  assert.ok(elapsed < 9000, 'the wait is bounded (elapsed ' + elapsed + 'ms)')
  assert.equal(calls(fixture).length, 1)
})

test('#328 a missing or wrong installed manifest still fails after the bounded wait and rolls back', (t) => {
  // The fake pnpm exits 0 without writing any installed manifest.
  const missingFixture = makeFixture(t)
  let started = Date.now()
  const missing = run(
    ['--profile', missingFixture.profile, '--version', '2.9.13', '--apply', '--pnpm', missingFixture.shim],
    { env: { FAKE_PNPM_LOG: missingFixture.log } },
  )
  const missingElapsed = Date.now() - started
  let output = combined(missing)
  assert.equal(missing.status, 1, output)
  assert.match(output, /pnpm install finished, but after waiting up to 3s node_modules\/dsh-tower\/package\.json reports nothing, expected 2\.9\.13/)
  assert.match(output, /restored to their pre-run state/)
  assert.equal(fs.readFileSync(missingFixture.manifest).equals(missingFixture.manifestBytes), true, 'package.json is restored')
  assert.equal(fs.readFileSync(missingFixture.workspace).equals(missingFixture.workspaceBytes), true, 'pnpm-workspace.yaml is restored')
  assert.ok(missingElapsed >= 2500, 'the missing manifest was polled for the bounded window (' + missingElapsed + 'ms)')
  assert.ok(missingElapsed < 9000, 'the missing-manifest wait is bounded (' + missingElapsed + 'ms)')
  assert.doesNotMatch(output, /upgrade-profile: applied/)

  // A stale manifest with the old version is still a wrong version: fail.
  const wrongFixture = makeFixture(t, { installedVersion: '2.9.12' })
  started = Date.now()
  const wrong = run(
    ['--profile', wrongFixture.profile, '--version', '2.9.13', '--apply', '--pnpm', wrongFixture.shim],
    { env: { FAKE_PNPM_LOG: wrongFixture.log } },
  )
  const wrongElapsed = Date.now() - started
  output = combined(wrong)
  assert.equal(wrong.status, 1, output)
  assert.match(output, /after waiting up to 3s node_modules\/dsh-tower\/package\.json reports 2\.9\.12, expected 2\.9\.13/)
  assert.equal(fs.readFileSync(wrongFixture.manifest).equals(wrongFixture.manifestBytes), true, 'package.json is restored on a wrong version too')
  assert.equal(fs.readFileSync(wrongFixture.workspace).equals(wrongFixture.workspaceBytes), true, 'pnpm-workspace.yaml is restored on a wrong version too')
  assert.ok(wrongElapsed >= 2500, 'the wrong manifest was polled for the bounded window (' + wrongElapsed + 'ms)')
  assert.ok(wrongElapsed < 9000, 'the wrong-manifest wait is bounded (' + wrongElapsed + 'ms)')
  assert.equal(JSON.parse(fs.readFileSync(path.join(wrongFixture.profile, 'node_modules', 'dsh-tower', 'package.json'), 'utf8')).version, '2.9.12')
  assert.equal(calls(wrongFixture).length, 1)
  assert.doesNotMatch(output, /upgrade-profile: applied/)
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

test('#390 explicit upgrade cleans a legacy dsh-tower-ui profile with backups and root dsh-tower UI active', (t) => {
  const fixture = makeFixture(t, {
    manifest: LEGACY_MANIFEST('3.0.0-rc.1'),
    exclude: 'dsh-tower@3.0.0-rc.1',
    installedVersion: '3.0.0-rc.1',
    patchText: LEGACY_PATCH,
    staleLegacyPackage: 'dsh-tower-ui',
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '3.0.0-rc.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_WRITE_VERSION: '3.0.0-rc.1' } },
  )

  assert.equal(result.status, 0, combined(result))
  const output = combined(result)
  assert.match(output, /PENDING LEGACY UI MIGRATION/)
  assert.match(output, /package\.json dependencies\.dsh-tower-ui/)
  assert.match(output, /package\.json devDependencies\.tower-ui/)
  assert.match(output, /package\.json dsh\.profile\.bundles entry "dsh-tower-ui"/)
  assert.match(output, /package\.json dsh\.profile\.bundles entry "tower-ui"/)
  assert.match(output, /cordis\.patch\.yml row tower-ui \(dsh-tower-ui\)/)
  assert.match(output, /stale installed package node_modules\/dsh-tower-ui/)
  assert.match(output, /legacy UI migration complete/)
  assert.match(output, /upgrade-profile: applied dsh-tower@3\.0\.0-rc\.1/)
  assert.doesNotMatch(output, /upgrade-profile: nothing to do/)
  assert.match(result.stdout, /root UI: dsh-tower owns the merged Web UI/)
  assert.match(output, /moved stale legacy package: node_modules\/dsh-tower-ui -> node_modules\/dsh-tower-ui\.bak-3\.0\.0-rc\.1/)

  const manifest = JSON.parse(fs.readFileSync(fixture.manifest, 'utf8'))
  assert.equal(manifest.dependencies['dsh-tower'], '3.0.0-rc.1')
  assert.equal(manifest.dependencies['other'], '1.0.0')
  assert.equal(Object.hasOwn(manifest.dependencies, 'dsh-tower-ui'), false)
  assert.equal(Object.hasOwn(manifest.devDependencies, 'tower-ui'), false)
  assert.deepEqual(manifest.dsh.profile.bundles, ['dsh-tower'])
  assert.equal(/dsh-tower-ui|tower-ui/.test(fs.readFileSync(fixture.manifest, 'utf8')), false)
  assert.equal(JSON.stringify(manifest).includes('dsh-tower-ui'), false)

  const patch = fs.readFileSync(fixture.patch, 'utf8')
  assert.equal(/\bdsh-tower-ui\b|\btower-ui\b/.test(patch), false, 'the legacy loader row is gone')
  assert.match(patch, /# profile overlay/, 'unrelated patch lines keep their bytes')
  assert.match(patch, /- id: another-row/, 'the other loader row is preserved')
  assert.match(patch, /name: another-plugin/)
  assert.equal(fs.existsSync(path.join(fixture.profile, 'node_modules', 'dsh-tower-ui')), false)
  assert.match(
    fs.readFileSync(path.join(fixture.profile, 'node_modules', 'dsh-tower-ui.bak-3.0.0-rc.1', 'package.json'), 'utf8'),
    /dsh-tower-ui/,
  )

  // Backups keep the exact pre-upgrade bytes of every edited file.
  assert.equal(fs.readFileSync(fixture.manifest + '.bak-3.0.0-rc.1').equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace + '.bak-3.0.0-rc.1').equals(fixture.workspaceBytes), true)
  assert.equal(fs.readFileSync(fixture.patch + '.bak-3.0.0-rc.1').equals(fixture.patchBytes), true)
  assert.equal(calls(fixture).length, 1, 'the legacy manifest edit still runs one pnpm install')
})

test('#390 a refused install on a legacy profile restores the manifest, workspace and profile patch byte-for-byte', (t) => {
  const fixture = makeFixture(t, {
    manifest: LEGACY_MANIFEST('3.0.0-rc.1'),
    exclude: 'dsh-tower@2.9.13',
    installedVersion: '3.0.0-rc.1',
    patchText: LEGACY_PATCH,
    staleLegacyPackage: 'dsh-tower-ui',
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '3.0.0-rc.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log, FAKE_PNPM_EXIT: '5' } },
  )

  assert.equal(result.status, 1, combined(result))
  const output = combined(result)
  assert.match(output, /pnpm install failed \(5\)/)
  assert.match(output, /restored: package\.json \(/)
  assert.match(output, /restored: pnpm-workspace\.yaml \(/)
  assert.match(output, /restored: cordis\.patch\.yml \(/)
  assert.match(output, /cordis\.patch\.yml\.bak-3\.0\.0-rc\.1/)
  assert.match(output, /reverted: package\.json legacy package\.json dependencies\.dsh-tower-ui/)
  assert.match(output, /reverted: cordis\.patch\.yml legacy cordis\.patch\.yml row tower-ui \(dsh-tower-ui\)/)
  assert.doesNotMatch(output, /upgrade-profile: applied/)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true)
  assert.equal(fs.readFileSync(fixture.patch).equals(fixture.patchBytes), true)
  assert.equal(fs.readFileSync(fixture.manifest + '.bak-3.0.0-rc.1').equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.patch + '.bak-3.0.0-rc.1').equals(fixture.patchBytes), true)
  assert.equal(fs.existsSync(path.join(fixture.profile, 'node_modules', 'dsh-tower-ui')), true, 'a failed run leaves the stale package in place')
  assert.equal(calls(fixture).length, 1)
})

test('#390 dry-run surfaces the pending legacy UI migration warning and changes no byte', (t) => {
  const fixture = makeFixture(t, {
    manifest: LEGACY_MANIFEST('3.0.0-rc.1'),
    exclude: 'dsh-tower@3.0.0-rc.1',
    installedVersion: '3.0.0-rc.1',
    patchText: LEGACY_PATCH,
    staleLegacyPackage: 'dsh-tower-ui',
  })
  const result = run(['--profile', fixture.profile, '--version', '3.0.0-rc.1', '--pnpm', fixture.shim])

  assert.equal(result.status, 0, combined(result))
  const output = combined(result)
  assert.match(output, /PENDING LEGACY UI MIGRATION/)
  assert.match(output, /dsh-tower-ui/)
  assert.match(output, /tower-ui/)
  assert.match(output, /cordis\.patch\.yml/)
  assert.match(output, /back up cordis\.patch\.yml -> cordis\.patch\.yml\.bak-3\.0\.0-rc\.1/)
  assert.match(output, /legacy migration: remove package\.json dependencies\.dsh-tower-ui/)
  assert.match(output, /legacy migration: remove cordis\.patch\.yml row/)
  assert.match(output, /dry run: no files were changed/)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true)
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true)
  assert.equal(fs.readFileSync(fixture.patch).equals(fixture.patchBytes), true)
  assert.equal(fs.existsSync(fixture.manifest + '.bak-3.0.0-rc.1'), false)
  assert.equal(fs.existsSync(fixture.patch + '.bak-3.0.0-rc.1'), false)
  assert.equal(fs.existsSync(path.join(fixture.profile, 'node_modules', 'dsh-tower-ui')), true)
  assert.deepEqual(calls(fixture), [])
})

test('#390 an uneditable legacy loader row stops success with an unmissable actionable warning and writes nothing', (t) => {
  const fixture = makeFixture(t, {
    manifest: LEGACY_MANIFEST('3.0.0-rc.1'),
    exclude: 'dsh-tower@3.0.0-rc.1',
    installedVersion: '3.0.0-rc.1',
    patchText: UNEDITABLE_LEGACY_PATCH,
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '3.0.0-rc.1', '--apply', '--pnpm', fixture.shim],
    { env: { FAKE_PNPM_LOG: fixture.log } },
  )

  assert.equal(result.status, 1, combined(result))
  const output = combined(result)
  assert.match(output, /PENDING LEGACY UI MIGRATION/)
  assert.match(output, /not reported as successful|could not be cleaned automatically/)
  assert.match(output, /cordis\.patch\.yml:3/)
  assert.match(output, /tower-ui/)
  assert.match(output, /dsh-tower-ui/)
  assert.match(output, /exact remediation/)
  assert.match(output, /node scripts\/upgrade-profile\.mjs --profile .* --version 3\.0\.0-rc\.1 --apply/)
  assert.match(output, /pnpm remove dsh-tower-ui/)
  assert.match(output, /dsh plugin --profile <name> remove dsh-tower-ui/)
  assert.match(output, /keep only dsh-tower/)
  assert.doesNotMatch(output, /upgrade-profile: applied/)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'package.json is untouched')
  assert.equal(fs.readFileSync(fixture.workspace).equals(fixture.workspaceBytes), true, 'pnpm-workspace.yaml is untouched')
  assert.equal(fs.readFileSync(fixture.patch).equals(fixture.patchBytes), true, 'cordis.patch.yml is untouched')
  assert.equal(fs.existsSync(fixture.manifest + '.bak-3.0.0-rc.1'), false)
  assert.equal(fs.existsSync(fixture.patch + '.bak-3.0.0-rc.1'), false)
  assert.deepEqual(calls(fixture), [])
})

test('#390 a legacy loader row alone on an already-upgraded profile is cleaned with a backup and needs no pnpm', (t) => {
  const fixture = makeFixture(t, {
    dependency: '3.0.0-rc.1',
    exclude: 'dsh-tower@3.0.0-rc.1',
    installedVersion: '3.0.0-rc.1',
    patchText: LEGACY_PATCH,
  })
  const result = run(
    ['--profile', fixture.profile, '--version', '3.0.0-rc.1', '--apply'],
    { env: withoutPnpm(fixture) },
  )

  assert.equal(result.status, 0, combined(result))
  const output = combined(result)
  assert.match(output, /PENDING LEGACY UI MIGRATION/)
  assert.match(output, /pnpm install: not needed/)
  assert.match(output, /legacy UI migration complete/)
  assert.match(output, /remove cordis\.patch\.yml row tower-ui \(dsh-tower-ui\)/)
  assert.match(output, /upgrade-profile: applied dsh-tower@3\.0\.0-rc\.1/)
  const patch = fs.readFileSync(fixture.patch, 'utf8')
  assert.equal(/\bdsh-tower-ui\b|\btower-ui\b/.test(patch), false)
  assert.match(patch, /- id: another-row/)
  assert.equal(fs.readFileSync(fixture.patch + '.bak-3.0.0-rc.1').equals(fixture.patchBytes), true)
  assert.equal(fs.readFileSync(fixture.manifest).equals(fixture.manifestBytes), true, 'the clean manifest is unchanged')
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
