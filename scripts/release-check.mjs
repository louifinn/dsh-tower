#!/usr/bin/env node
// Release gate (#97, #76, #M74): a tag is a claim, so make it cost evidence.
//
// Three modes:
//
//   pr          — compare the version, the previous tag and the CHANGELOG on
//                 every push/PR; a contradiction is a warning (exit 0).
//   tag         — a pushed tag must be provable: an annotated tag object that is
//                 in HEAD's history, a clean tree, package/version/tag agreement,
//                 a non-empty CHANGELOG section for the version, and the support
//                 manifest in agreement with its restatements. Any miss is an
//                 error (exit 1).
//   prepublish  — the same release checks before `npm publish`, where the tag may
//                 not exist yet (the documented order is publish, then tag). An
//                 existing `v<version>` tag must be annotated and in HEAD's
//                 history, no *other* version tag may point at HEAD, and the tree
//                 must be clean.
//
// Every run prints `git describe`, the previous tag, the commit count since that
// tag, the tag object type, whether it is reachable from HEAD and whether the
// tree is clean, so a large backlog or a lightweight tag is visible before an
// audit finds it. A probe that cannot answer (`git status --porcelain`,
// `git tag --list`, `git tag --points-at HEAD`) is an error in the release modes
// (`worktree-unavailable`, `version-tags-unavailable`, `head-tags-unavailable`),
// never a skipped check.
//
// Tag-push pitfall: `git describe --tags --abbrev=0` returns the *pushed* tag
// itself (and otherwise the nearest tag of any shape), so the previous tag is
// resolved from `<tag>^` and filtered to `v<semver>` (falling back to the newest
// version tag that is an ancestor).
//
// #299: a pushed tag does not prove a workflow ran for it. After tag mode's
// state checks pass, the CLI looks up the tag's workflow run through `gh`
// (`actions/runs?branch=<tag>`) for a bounded window (default 120 s; configure
// with `--tag-run-wait <seconds>` or skip with `--no-tag-run-wait`). A run that
// appears is printed with its URL; a completed non-success and a window with no
// run at all are both errors with the recovery command
// (`gh workflow run test.yml --ref <tag>`), so a tag cannot be called released
// on the strength of the tag alone. The poll is tag-mode only and human-output
// only, and `gh` is optional: when the binary is unavailable (a CI image without
// it) the CLI prints a skip notice with the same dispatch command and keeps its
// verdict and exit code, so `prepublishOnly` and pr runs never wait and a clean
// release never fails because `gh` is missing. `RELEASE_CHECK_GH` overrides the
// binary lookup (tests inject a shim; it never touches the network).
//
// `npm publish` runs this in prepublish mode through `prepublishOnly` (see
// `npm run release:prepublish`), so the local publish path is the same gate as
// the tag push. The support comparison imports ./check-support.mjs dynamically:
// package.json `files` ships scripts/ but excludes check-support.mjs and
// support.json, and the published copy must still start (in pr mode the import
// never runs; in the release modes it fails closed with `support-unavailable`).
//
// Usage:
//   node scripts/release-check.mjs [--mode pr|tag|prepublish] [--tag <name>]
//     [--tag-run-wait <seconds>] [--no-tag-run-wait] [--json]
//
// On CI the mode comes from GITHUB_REF_TYPE (`tag` on a tag push) and the tag
// name from GITHUB_REF_NAME. Locally, verify a tagged release claim with
// `node scripts/release-check.mjs --mode tag --tag v<version>` on a clean commit
// (invoke it directly: the npm PowerShell shim does not forward `--` flags
// reliably), and verify the publish path with `npm run release:prepublish`.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { compareVersions } from '../host/compatibility.js'
import { findingRecorder, parseArgs, runMain, UsageError } from './lib/cli.mjs'

const USAGE = `usage: node scripts/release-check.mjs [--mode pr|tag|prepublish] [--tag <name>] [--tag-run-wait <seconds>] [--no-tag-run-wait] [--json] [--help]

  --mode            "pr" warns only (default); "tag" and "prepublish" fail closed
  --tag             released tag name (default: GITHUB_REF_NAME in tag mode, v<version>
                    in prepublish mode)
  --tag-run-wait    after tag mode's state checks pass, poll for the tag's workflow run
                    for this many seconds (default 120; 0 checks once)
  --no-tag-run-wait skip the tag-run poll (the pre-push guard, or CI without gh)
  --json            print the facts and findings as JSON (the tag-run poll is skipped)
  --help            print this text`

const DEFAULT_TAG_RUN_WAIT = 120
const TAG_RUN_FALLBACK = 'gh workflow run test.yml --ref'

const VERSION_TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

// A version is stored without its tag prefix; a tag is `v` + that version. The
// release gate talks about both, so the conversion lives in one place.
function versionTag(version) {
  return `v${stripTag(version)}`
}

function stripTag(tag) {
  return String(tag).replace(/^v/i, '')
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function trimSection(lines) {
  return lines.join('\n').trim()
}

function sectionBody(text, headingMatches) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => /^##\s+/.test(line) && headingMatches(line))
  if (start < 0) return null
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) break
    body.push(lines[index])
  }
  return trimSection(body)
}

export function unreleasedSection(changelog) {
  return sectionBody(changelog, (line) => /unreleased|未发布/i.test(line))
}

export function versionSection(changelog, version) {
  if (!version) return null
  const pattern = new RegExp(`(?:^|[^0-9A-Za-z.-])${escapeRegExp(version)}(?![0-9A-Za-z.-])`)
  return sectionBody(changelog, (line) => pattern.test(line.replace(/^##\s+/, '')))
}

// A section that only holds an HTML comment or a horizontal rule is a
// placeholder, not release notes.
export function hasContent(text) {
  if (text === null || text === undefined) return false
  const cleaned = String(text)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .trim()
  return cleaned.length > 0
}

// `undefined` means "the caller did not inspect the repository" (the pure
// comparator in tests); `null` means "inspected, and the fact does not exist"
// (the CLI). The CLI always supplies the facts, so a release claim cannot pass
// by omission — only by proving each one. For the probes whose failure would
// otherwise skip a claim (the worktree, the version tags and the tags at HEAD)
// `null` is an error in the release modes: a probe that cannot answer must not
// read as "everything is fine".
export function evaluateRelease(input = {}) {
  const version = String(input.version ?? '').trim()
  if (!version) throw new UsageError('package.json has no version')
  const mode = input.mode ?? 'pr'
  if (mode !== 'pr' && mode !== 'tag' && mode !== 'prepublish') {
    throw new UsageError(`--mode must be "pr", "tag" or "prepublish", not ${JSON.stringify(mode)}`)
  }
  const strict = mode !== 'pr'
  const tag = input.tag ? String(input.tag) : null
  const expectedTag = versionTag(version)
  const previousTag = input.previousTag ? String(input.previousTag) : null
  const changelog = input.changelog ?? ''
  const commitsSince = Number.isFinite(input.commitsSince) ? input.commitsSince : null
  const describe = input.describe ?? null
  const tagKind = input.tagKind === undefined ? undefined : input.tagKind
  const tagReachable = input.tagReachable === undefined ? undefined : input.tagReachable
  // Any present non-array value is a failed probe, never "not inspected". The
  // bare `undefined` stays permissive so the pure comparator can be called
  // without a repository; the CLI always supplies these facts.
  const dirty = input.dirty === undefined ? undefined : Array.isArray(input.dirty) ? input.dirty : null
  const headTags = input.headTags === undefined ? undefined : Array.isArray(input.headTags) ? input.headTags : null
  const versionTags = input.versionTags === undefined ? undefined : Array.isArray(input.versionTags) ? input.versionTags : null
  const support = input.support === undefined ? undefined : input.support
  const level = strict ? 'error' : 'warning'
  const suffix = strict ? '' : ' (warning only outside a release claim)'
  const count = commitsSince === null ? 'unknown' : String(commitsSince)

  const unreleasedText = unreleasedSection(changelog)
  const unreleased = hasContent(unreleasedText)
  const versionNotes = versionSection(changelog, version)
  const versionHasNotes = hasContent(versionNotes)
  const notesKind = versionHasNotes ? 'version-section' : unreleased ? 'unreleased' : 'none'
  const previousVersion = previousTag ? stripTag(previousTag) : null
  const findings = []
  const record = findingRecorder(findings)

  if (!previousTag) {
    record('no-baseline', 'warning', `no reachable previous tag; cannot compare version ${version} against a release${suffix}`)
  } else {
    const direction = compareVersions(version, previousVersion)
    // An unparseable version pair is treated as "did not move": publishing a
    // version the release math cannot reason about is not evidence.
    if (direction === null || direction <= 0) {
      const relation = direction === 0 || direction === null ? 'equals' : 'is older than'
      record(
        'version-not-bumped',
        level,
        `version did not move: package.json ${version} ${relation} the previous tag ${previousTag}; ` +
          `${count} commits since that tag; Unreleased is ${unreleased ? 'non-empty' : 'empty'}${suffix}`,
      )
    }
  }

  // In a release mode the previous tag is compared against the repository's
  // version tags. If `git tag --list` cannot answer, the comparison is
  // unprovable; the missing baseline is not "no previous release".
  if (strict && versionTags === null) {
    record(
      'version-tags-unavailable',
      'error',
      'cannot enumerate version tags: `git tag --list` failed, so the previous-tag baseline and ' +
        'version-tag checks cannot be proved; fix the repository before claiming a release',
    )
  }

  // A release claim must file its notes under the version being released. On a
  // PR the "bump first, rename later" window is allowed (no finding); outside a
  // PR, a non-empty Unreleased section is *not* a substitute for the version
  // heading, because the GitHub Release body is extracted by version.
  if (!versionHasNotes) {
    if (unreleased) {
      if (strict) {
        record(
          'no-version-notes',
          'error',
          `CHANGELOG has no non-empty "## ${version}（…）" heading: the Unreleased section is ` +
            'non-empty, but a release claim needs the notes under the version being released',
        )
      }
    } else {
      record(
        'no-release-notes',
        level,
        `CHANGELOG has no release notes for ${version}: the Unreleased section is empty and there is ` +
          `no non-empty "## ${version}（…）" section${suffix}`,
      )
    }
  }

  if (mode === 'tag') {
    if (!tag) {
      record('tag-missing', 'error', 'tag push mode needs the tag name (GITHUB_REF_NAME or --tag)')
    } else {
      if (tag !== expectedTag) {
        record(
          'tag-name-mismatch',
          'error',
          `tag ${tag} does not match package version ${version}; expected ${expectedTag}`,
        )
      }
      if (tagKind !== undefined) {
        if (tagKind === null) {
          record(
            'tag-not-found',
            'error',
            `no refs/tags/${tag} in this checkout; fetch tags (git fetch --tags) before claiming a ` +
              'released tag',
          )
        } else {
          if (tagKind !== 'tag') {
            record(
              'tag-lightweight',
              'error',
              `refs/tags/${tag} is a ${tagKind}, not an annotated tag object; create it with ` +
                `git tag -a ${tag} -m "dsh-tower ${version}"`,
            )
          }
          if (tagReachable === false) {
            record(
              'tag-unreachable',
              'error',
              `tag ${tag} is not in HEAD's history; a release tag must name a commit that HEAD contains`,
            )
          }
        }
      }
    }
  }

  if (mode === 'prepublish') {
    if (tag && tag !== expectedTag) {
      record(
        'tag-name-mismatch',
        'error',
        `tag ${tag} does not match package version ${version}; expected ${expectedTag}`,
      )
    }
    if (tagKind !== undefined && tagKind !== null) {
      if (tagKind !== 'tag') {
        record(
          'tag-lightweight',
          'error',
          `refs/tags/${expectedTag} exists but is a ${tagKind}, not an annotated tag object; ` +
            `delete it and recreate it with git tag -a ${expectedTag} -m "dsh-tower ${version}"`,
        )
      } else if (tagReachable === false) {
        record(
          'tag-unreachable',
          'error',
          `tag ${expectedTag} is not in HEAD's history; publish the tagged commit or delete the stale tag`,
        )
      }
    }
    if (headTags === null) {
      record(
        'head-tags-unavailable',
        'error',
        'cannot enumerate the tags pointing at HEAD: `git tag --points-at HEAD` failed, so the guard ' +
          'cannot prove that no other version tag names this commit',
      )
    } else if (headTags !== undefined) {
      const conflicting = headTags.filter((name) => VERSION_TAG.test(name) && name !== expectedTag)
      if (conflicting.length > 0) {
        record(
          'tag-name-mismatch',
          'error',
          `HEAD is tagged ${conflicting.join(', ')}, but package.json says ${version}; a publish from ` +
            `this commit would contradict the existing tag (expected ${expectedTag})`,
        )
      }
    }
  }

  // A failed `git status` probe (corrupt index, unreadable path) must not skip
  // the cleanliness claim: null is "cannot prove", not "clean".
  if (strict) {
    if (dirty === null) {
      record(
        'worktree-unavailable',
        'error',
        'cannot prove the working tree is clean: `git status --porcelain` failed, so the checkout ' +
          'needs a readable index before a release claim can name a commit',
      )
    } else if (dirty !== undefined && dirty.length > 0) {
      const shown = dirty.slice(0, 5).join(', ')
      record(
        'dirty-worktree',
        'error',
        `working tree is not clean: ${dirty.length} path(s) differ (${shown}${dirty.length > 5 ? ', …' : ''}); ` +
          'commit or stash them so the release claim names a commit',
      )
    }
  }

  if (strict && support !== undefined) {
    if (!support || typeof support !== 'object' || support.unavailable === true) {
      const detail = support && Array.isArray(support.problems) && support.problems.length > 0
        ? support.problems.join('; ')
        : 'the support manifest could not be evaluated; run npm run support:check'
      record('support-unavailable', 'error', detail)
    } else if (support.ok !== true) {
      const problems = Array.isArray(support.problems) && support.problems.length > 0
        ? support.problems
        : ['the support check reported no problem text, which is not evidence of agreement']
      record(
        'support-drift',
        'error',
        `the support manifest disagrees with its restatements: ${problems.join('; ')}`,
      )
    }
  }

  const errors = findings.filter((finding) => finding.level === 'error').length
  const warnings = findings.filter((finding) => finding.level === 'warning').length
  return {
    ok: errors === 0,
    mode,
    findings,
    errors,
    warnings,
    facts: {
      version,
      mode,
      tag,
      expectedTag,
      tagKind: tagKind === undefined ? null : tagKind,
      tagReachable: tagReachable === undefined ? null : tagReachable,
      previousTag,
      previousVersion,
      commitsSince,
      describe,
      unreleased,
      versionNotes: versionHasNotes,
      notesKind,
      headTags: headTags === undefined ? null : headTags,
      versionTags: versionTags === undefined ? null : versionTags,
      dirty: dirty === undefined ? null : dirty,
      support: support === undefined ? null : support,
    },
  }
}

// --- Git facts ---------------------------------------------------------------

function gitProcess(root, args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' })
}

function runGit(root, args) {
  const result = gitProcess(root, args)
  if (result.error || result.status !== 0) return null
  return (result.stdout ?? '').trim()
}

function gitExit(root, args) {
  const result = gitProcess(root, args)
  return result.error ? null : result.status
}

// All version tags, or null when the probe itself failed. An empty list is a
// real fact (a repository with no version tags yet) and must stay distinct from
// "cannot read the tag namespace", which the comparator fails closed on.
function versionTags(root) {
  const output = runGit(root, ['tag', '--list'])
  if (output === null) return null
  if (!output) return []
  return output.split('\n').map((line) => line.trim()).filter((tag) => VERSION_TAG.test(tag))
}

function newestAncestorTag(root, revision, exclude, knownVersionTags) {
  const tags = (knownVersionTags === undefined ? versionTags(root) : knownVersionTags) ?? []
  return tags
    .filter((tag) => tag !== exclude && runGit(root, ['merge-base', '--is-ancestor', tag, revision]) !== null)
    .sort((left, right) => (compareVersions(right, left) ?? 0))[0] ?? null
}

// The latest reachable *version* tag. `git describe` happily reports any tag
// near HEAD, so a maintenance tag (`ui-0.2.2`) must be filtered out here or the
// release math compares a version against a non-version string.
function describeVersionTag(root, revision) {
  const described = runGit(root, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', revision])
  return described && VERSION_TAG.test(described) ? described : null
}

export function resolvePreviousTag(root, tag, knownVersionTags = undefined) {
  const tagExists = tag ? runGit(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]) !== null : false
  const revision = tag && tagExists ? tag : 'HEAD'
  // Never compare against the pushed tag itself: it is the release, not its
  // predecessor. `<tag>^` is the commit that was HEAD before the tag existed.
  if (tagExists) {
    const parent = describeVersionTag(root, `${tag}^`)
    if (parent && parent !== tag) return parent
  }
  const described = describeVersionTag(root, revision)
  if (described && described !== tag) return described
  return newestAncestorTag(root, revision, tag, knownVersionTags)
}

// `git cat-file -t` names the object a ref resolves to: `tag` for an annotated
// tag, `commit` for a lightweight tag (which silently shares its name with the
// commit). A missing ref is null, which the caller must treat as a finding.
function tagObjectType(root, tag) {
  if (!tag) return null
  const output = runGit(root, ['cat-file', '-t', `refs/tags/${tag}`])
  return output || null
}

// True when the tag's commit is contained in HEAD's history. `merge-base
// --is-ancestor` exits 1 for "not an ancestor" and non-zero for a broken ref; an
// unprovable ancestry is not a pass.
function tagInHistory(root, tag) {
  if (!tag) return null
  if (runGit(root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]) === null) return null
  return gitExit(root, ['merge-base', '--is-ancestor', `refs/tags/${tag}`, 'HEAD']) === 0
}

// Paths `git status --porcelain` reports, in file order. Untracked files count:
// `npm publish` packs the working tree, not the commit.
function dirtyPaths(root) {
  const status = gitProcess(root, ['status', '--porcelain'])
  if (status.error || status.status !== 0) return null
  // Keep the two status columns: trimming a line would eat the leading space of
  // ` D path` and shift the path one character to the left.
  return (status.stdout ?? '')
    .split(/\r?\n/)
    .filter((line) => line.length > 3)
    .map((line) => {
      const renamed = line.indexOf(' -> ')
      return renamed === -1 ? line.slice(3) : line.slice(3, renamed)
    })
}

// Tags pointing at HEAD, or null when `git tag --points-at` failed. Prepublish
// mode needs the list to prove no foreign version tag names the commit, so the
// two outcomes must stay distinct.
function tagsAtHead(root) {
  const output = runGit(root, ['tag', '--points-at', 'HEAD'])
  if (output === null) return null
  if (!output) return []
  return output.split('\n').map((line) => line.trim()).filter(Boolean)
}

export function collectFacts(root, options = {}) {
  if (runGit(root, ['rev-parse', '--git-dir']) === null) {
    throw new UsageError(`${root} is not a Git repository; the release gate compares the version against tags`)
  }
  const tag = options.tag ?? null
  const knownVersionTags = versionTags(root)
  const previousTag = options.previousTag ?? resolvePreviousTag(root, tag, knownVersionTags)
  const commitsSince = previousTag ? Number(runGit(root, ['rev-list', '--count', `${previousTag}..HEAD`])) : null
  const describe = runGit(root, ['describe', '--tags', '--always'])
  return {
    previousTag,
    commitsSince: Number.isFinite(commitsSince) ? commitsSince : null,
    describe: describe ?? null,
    tagKind: tagObjectType(root, tag),
    tagReachable: tagInHistory(root, tag),
    versionTags: knownVersionTags,
    dirty: dirtyPaths(root),
    headTags: tagsAtHead(root),
  }
}

// The support manifest is repository-only (package.json `files` excludes
// check-support.mjs and support.json), so the import stays lazy: the published
// copy starts and reports `support-unavailable` from a release mode instead of
// crashing before it can explain itself.
async function collectSupport(root) {
  try {
    const { evaluateSupport, readSupportInputs } = await import('./check-support.mjs')
    const result = evaluateSupport(readSupportInputs(root))
    return { ok: result.ok, problems: result.problems, facts: result.facts }
  } catch (error) {
    return {
      ok: false,
      unavailable: true,
      problems: [`the support manifest cannot be evaluated (${error?.message ?? error}); run npm run support:check`],
      facts: null,
    }
  }
}

// --- CLI ---------------------------------------------------------------------

function executableOnPath(name) {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory === '') continue
    const candidate = path.join(directory, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

// gh is an optional witness, never a prerequisite: resolve it (or the
// RELEASE_CHECK_GH override tests use) and let the plan decide. A .mjs/.cjs
// shim runs under this Node so a test never needs a fake binary on PATH.
function resolveGh() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'RELEASE_CHECK_GH')) {
    const explicit = process.env.RELEASE_CHECK_GH
    if (!explicit) return null
    const resolved = path.resolve(explicit)
    return fs.existsSync(resolved) ? resolved : null
  }
  const names = process.platform === 'win32' ? ['gh.exe', 'gh.cmd', 'gh.bat', 'gh'] : ['gh']
  for (const name of names) {
    const found = executableOnPath(name)
    if (found !== null) return found
  }
  return null
}

// Whether this invocation should poll for the tag's workflow run. Pure so the
// three skip reasons (mode, explicit opt-out, no gh) are testable without a
// repository; `mode !== 'tag'` keeps prepublishOnly and PR runs exactly as they
// were, and a missing gh keeps the release verdict and exit code.
export function tagRunPollingPlan({ mode, disabled = false, gh = null } = {}) {
  if (mode !== 'tag') return { poll: false, reason: `--mode ${mode ?? 'pr'} does not poll for a tag run` }
  if (disabled) return { poll: false, reason: '--no-tag-run-wait' }
  if (!gh) return { poll: false, reason: 'gh is not available' }
  return { poll: true, reason: null }
}

function ghProcess(gh, args, root) {
  const options = {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  }
  const extension = path.extname(gh).toLowerCase()
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    return spawnSync(process.execPath, [gh, ...args], options)
  }
  if (process.platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
    const line = `""${gh}" ${args.map((arg) => `"${arg}"`).join(' ')}"`
    return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      ...options,
      windowsVerbatimArguments: true,
    })
  }
  return spawnSync(gh, args, options)
}

// The list of workflow runs in a `gh api` payload, or null when the output is
// not a payload at all. An empty list is a real answer ("no run yet") and keeps
// the poll waiting; null is a broken answer and is retried until the deadline.
function tagRunsFromPayload(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.workflow_runs)) return data.workflow_runs
  return null
}

// Bounded polling: `waitSeconds` 0 checks once, otherwise a check every quarter
// of the window (clamped to 0.25-5 s) while the deadline has not passed.
async function pollTagRun({ gh, root, tag, waitSeconds }) {
  const windowMs = waitSeconds * 1000
  const deadline = Date.now() + windowMs
  const interval = Math.min(5000, Math.max(250, Math.floor(windowMs / 4)))
  let attempts = 0
  let note = null
  // #299/R300: an unanswered query (gh installed but unauthenticated, as on a
  // stock GitHub runner) is not evidence that no run exists. Track whether any
  // attempt produced an answer; only an answered-but-empty list is a missing run.
  let answered = false
  for (;;) {
    attempts += 1
    const query = `repos/{owner}/{repo}/actions/runs?branch=${encodeURIComponent(tag)}&per_page=10`
    const result = ghProcess(gh, ['api', query], root)
    if (!result.error && result.status === 0) {
      answered = true
      const runs = tagRunsFromPayload(result.stdout ?? '')
      if (runs === null) {
        note = 'gh answered with output that is not a workflow-runs payload'
      } else if (runs.length > 0) {
        return { run: runs[0], attempts, note: null }
      }
    } else {
      const text = (result.stderr ?? '').trim() || result.error?.message || `gh exited ${result.status ?? 'unknown'}`
      note = text.split(/\r?\n/)[0]
    }
    if (Date.now() + interval > deadline) break
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return { run: null, attempts, note, answered }
}

// Turn the poll's outcome into the printed line, the URL and (when it is not a
// pass) the finding that refuses the release claim. Pure.
export function tagRunVerdict(tag, run, { waitSeconds = DEFAULT_TAG_RUN_WAIT, answered = true, note = null } = {}) {
  const fallback = `${TAG_RUN_FALLBACK} ${tag}`
  if (answered === false) {
    // gh is installed but every query errored (typically no token on a stock
    // runner): the state checks are the whole verdict, plus a dispatch hint.
    return {
      ok: true,
      summary: 'not queried',
      url: null,
      unfinished: false,
      notice:
        `gh could not query the tag run (${note ?? 'every attempt errored'}); the state checks above are the verdict. ` +
        `After the push, dispatch the tag run with ${fallback}`,
      finding: null,
    }
  }
  if (!run) {
    return {
      ok: false,
      summary: 'missing',
      url: null,
      unfinished: false,
      finding: {
        code: 'tag-run-missing',
        level: 'error',
        message:
          `no workflow run for tag ${tag} appeared within ${waitSeconds}s; the tag alone does not prove a ` +
          `green release: dispatch the tag run with ${fallback}`,
      },
    }
  }
  const status = typeof run.status === 'string' && run.status !== '' ? run.status : 'unknown'
  const conclusion = typeof run.conclusion === 'string' && run.conclusion !== '' ? run.conclusion : '-'
  const url = typeof run.html_url === 'string' && run.html_url !== '' ? run.html_url : null
  const summary = `${status} ${conclusion}`
  if (status === 'completed' && conclusion !== 'success') {
    return {
      ok: false,
      summary,
      url,
      unfinished: false,
      finding: {
        code: 'tag-run-red',
        level: 'error',
        message:
          `the workflow run for tag ${tag} finished ${conclusion}${url ? ` (${url})` : ''}; inspect it, then ` +
          `redispatch with ${fallback}`,
      },
    }
  }
  return { ok: true, summary, url, unfinished: status !== 'completed', finding: null }
}

function printTagRun(verdict) {
  console.log(`tag-run: ${verdict.summary}`)
  if (verdict.notice) console.log(`  ${verdict.notice}`)
  if (verdict.url) console.log(`  url: ${verdict.url}`)
  if (verdict.unfinished) console.log('  the run has not finished yet; watch it at the URL above (or `gh run watch`)')
}

function printFacts(facts) {
  const dash = (value) => (value === null || value === undefined || value === '' ? '-' : value)
  const reachable = facts.tagReachable === null ? '-' : facts.tagReachable ? 'yes' : 'no'
  const worktree =
    facts.dirty === null || facts.dirty === undefined
      ? 'unavailable'
      : facts.dirty.length === 0
        ? 'clean'
        : `${facts.dirty.length}-dirty`
  console.log(
    `release-check: version=${facts.version} mode=${facts.mode} tag=${dash(facts.tag)} ` +
      `previous-tag=${dash(facts.previousTag)} commits-since=${dash(facts.commitsSince)} ` +
      `describe=${dash(facts.describe)} unreleased=${facts.unreleased ? 'yes' : 'no'} notes=${facts.notesKind} ` +
      `tag-type=${dash(facts.tagKind)} reachable=${reachable} worktree=${worktree}`,
  )
}

async function cli(argv) {
  const options = parseArgs(argv, {
    initial: { mode: null, tag: null, tagRunWait: null, noTagRunWait: false, json: false, help: false },
    values: { '--mode': 'mode', '--tag': 'tag', '--tag-run-wait': 'tagRunWait' },
    flags: {
      '--json': 'json',
      '--help': 'help',
      '-h': 'help',
      '--no-tag-run-wait': 'noTagRunWait',
    },
  })
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  let waitSeconds = DEFAULT_TAG_RUN_WAIT
  if (options.tagRunWait !== null) {
    if (!/^\d+$/.test(options.tagRunWait)) {
      throw new UsageError('--tag-run-wait must be a whole number of seconds (0 checks once)')
    }
    waitSeconds = Number(options.tagRunWait)
  }
  const mode = options.mode ?? (process.env.GITHUB_REF_TYPE === 'tag' ? 'tag' : 'pr')
  let claimedTag = options.tag
  if (!claimedTag && mode === 'tag' && process.env.GITHUB_REF_TYPE === 'tag') claimedTag = process.env.GITHUB_REF_NAME || null

  const root = process.cwd()
  const packagePath = path.join(root, 'package.json')
  const changelogPath = path.join(root, 'CHANGELOG.md')
  let version
  try {
    version = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version
  } catch (error) {
    console.error(`release-check: cannot read ${packagePath}: ${error?.message ?? error}`)
    return 2
  }
  let changelog
  try {
    changelog = fs.readFileSync(changelogPath, 'utf8')
  } catch (error) {
    console.error(`release-check: cannot read ${changelogPath}: ${error?.message ?? error}`)
    return 2
  }

  const expectedTag = versionTag(String(version ?? ''))
  // tag mode guards the pushed tag; prepublish guards the tag the version will
  // create, which may legitimately not exist yet.
  const tag = mode === 'prepublish' ? claimedTag ?? expectedTag : claimedTag ?? null
  const refUnderTest = mode === 'prepublish' ? expectedTag : tag

  let result
  try {
    const gitFacts = collectFacts(root, { tag: refUnderTest })
    const support = mode === 'pr' ? undefined : await collectSupport(root)
    result = evaluateRelease({ version, mode, tag, changelog, ...gitFacts, support })
  } catch (error) {
    console.error(`release-check: ${error.message}`)
    return 2
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          root,
          package: packagePath,
          changelog: changelogPath,
          ...result,
        },
        null,
        2,
      ),
    )
    return result.ok ? 0 : 1
  }

  printFacts(result.facts)
  // #299: only a passing tag-mode run asks GitHub whether a workflow ran for the
  // tag. A failed state check already refuses the claim, prepublish/pr never
  // poll, and JSON stays a single state-check snapshot.
  if (mode === 'tag') {
    const gh = resolveGh()
    const plan = tagRunPollingPlan({ mode, disabled: options.noTagRunWait === true, gh })
    if (result.ok && plan.poll) {
      console.log(`release-check: waiting up to ${waitSeconds}s for the workflow run of ${tag} ...`)
      const polled = await pollTagRun({ gh, root, tag, waitSeconds })
      if (polled.run === null && polled.note) console.log(`  gh: ${polled.note}`)
      const verdict = tagRunVerdict(tag, polled.run, { waitSeconds, answered: polled.answered, note: polled.note })
      printTagRun(verdict)
      if (verdict.finding) {
        result.findings.push(verdict.finding)
        result.errors += 1
        result.ok = false
      }
    } else if (result.ok && plan.reason === 'gh is not available') {
      console.log(
        `release-check: tag-run: skipped (gh is not available); after the push, dispatch the tag run with ` +
          `${TAG_RUN_FALLBACK} ${tag}`,
      )
    }
  }
  for (const finding of result.findings) console.log(`${finding.level} [${finding.code}] ${finding.message}`)
  if (result.ok) {
    console.log(
      result.warnings > 0
        ? `release-check: ok (${result.warnings} warning(s), no tag blocking this run)`
        : 'release-check: ok',
    )
  } else {
    console.log(`release-check: ${result.errors} error(s), ${result.warnings} warning(s); refusing the release claim`)
  }
  return result.ok ? 0 : 1
}

await runMain(import.meta.url, () => cli(process.argv.slice(2)), { errorPrefix: 'release-check', usage: USAGE })
