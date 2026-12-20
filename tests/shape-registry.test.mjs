import './helpers/ptc-stub.mjs'
// Shape registry (#149): one module owns the per-kind status set, transition
// table, terminality, completion invariants and the merge/rebase capability.
// Generic layers resolve a shape once; these tests pin the interface itself.
// Run with: node --test tests/shape-registry.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SHAPES,
  SHAPE_KINDS,
  assertActionSupported,
  canMerge,
  canRebase,
  canTransition,
  defaultPresetFor,
  isShapeKind,
  isTerminal,
  provisioningFor,
  shapeFor,
} from '../domain/shapes/index.js'
import { MISSION_STATUSES } from '../domain/mission.js'
import { MISSION_KINDS } from '../domain/vocabulary.js'
import { addAutoDeps } from '../domain/planning.js'
import { dependencySatisfied } from '../domain/integration/gate.js'
import { COMPLETION_INVARIANT_KEYS, completionInvariants } from '../domain/shapes/completion.js'

const BUILD_STATUSES = ['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned']
const SURVEY_STATUSES = ['planned', 'active', 'completed', 'blocked', 'paused', 'abandoned']

test('the registry is the only kind source: build|survey|artifact is frozen and re-exported', () => {
  assert.deepEqual(SHAPE_KINDS, ['build', 'survey', 'artifact'])
  assert.ok(Object.isFrozen(SHAPES))
  assert.deepEqual(MISSION_KINDS, SHAPE_KINDS)
  assert.equal(isShapeKind('build'), true)
  assert.equal(isShapeKind('survey'), true)
  assert.equal(isShapeKind('artifact'), true)
  assert.equal(isShapeKind('review'), false)
  assert.equal(isShapeKind(undefined), false)
  assert.deepEqual(
    MISSION_STATUSES,
    [...new Set([...SHAPES.build.statuses, ...SHAPES.survey.statuses, ...SHAPES.artifact.statuses])],
    'the union vocabulary is derived from the registry, never hand-written',
  )
})

test('per-kind status sets: build can be merged, a survey can never reach merged', () => {
  assert.deepEqual(SHAPES.build.statuses, BUILD_STATUSES)
  assert.deepEqual(SHAPES.survey.statuses, SURVEY_STATUSES)
  assert.equal(SURVEY_STATUSES.includes('merged'), false)
  assert.equal(isTerminal('survey', 'merged'), false, 'merged is not even a survey status')
  assert.equal(canTransition('survey', 'completed', 'merged'), false)
  assert.equal(canTransition('build', 'completed', 'active'), true)
  assert.equal(canTransition('survey', 'completed', 'active'), false, 'a completed survey is terminal-success')
  assert.equal(isTerminal('survey', 'completed'), true)
  assert.equal(isTerminal('survey', 'abandoned'), true)
  assert.equal(isTerminal('build', 'merged'), true)
  assert.equal(isTerminal('build', 'abandoned'), true)
})

test('isTerminal agrees with the transition table for every kind and status', () => {
  for (const kind of SHAPE_KINDS) {
    const shape = shapeFor(kind)
    for (const status of shape.statuses) {
      assert.ok(Array.isArray(shape.transitions[status]), `${kind} ${status} has a transition row`)
      assert.equal(
        shape.isTerminal(status),
        shape.transitions[status].length === 0,
        `${kind} ${status}: terminal iff no outgoing transition`,
      )
      for (const target of shape.statuses) {
        assert.equal(
          shape.canTransition(status, target),
          shape.transitions[status].includes(target),
          `${kind} ${status} -> ${target} matches the table`,
        )
      }
    }
    // Terminal rows never list a successor, and every non-terminal row does.
    for (const status of shape.statuses) {
      if (shape.transitions[status].length === 0) assert.equal(shape.isTerminal(status), true)
    }
  }
})

test('the exported entry points are kind-first wrappers over the registry', () => {
  assert.equal(isTerminal('build', 'merged'), SHAPES.build.isTerminal('merged'))
  assert.equal(canTransition('survey', 'active', 'completed'), SHAPES.survey.canTransition('active', 'completed'))
  assert.equal(isTerminal(undefined, 'planned'), false, 'a partial snapshot resolves the build shape')
  assert.throws(() => shapeFor('review'), (error) => error.code === 'invalid-argument' && /unknown mission kind/.test(error.message))
})

test('capabilities are structural: a survey can not merge or rebase', () => {
  assert.equal(canMerge('build'), true)
  assert.equal(canRebase('build'), true)
  assert.equal(canMerge('survey'), false)
  assert.equal(canRebase('survey'), false)
  assert.equal(provisioningFor('build'), 'branch-worktree')
  assert.equal(provisioningFor('survey'), 'shared')
  // #148 W2: placement and preset resolve from tuning config, never from a
  // generic kind comparison. The default stays the shared read-only path.
  assert.equal(provisioningFor('survey', { survey: { sandbox: 'detached' } }), 'detached')
  assert.equal(provisioningFor('survey', { survey: { sandbox: 'none' } }), 'shared')
  // A checked-out sandbox recorded on the mission is authoritative: flipping the
  // tuning key after provisioning cannot move the mission to another checkout.
  const provisioned = { id: 'M7', kind: 'survey', readCommit: 'abc1234', sandbox: '/tmp/M7-sandbox' }
  assert.equal(provisioningFor('survey', { survey: { sandbox: 'none' } }, provisioned), 'detached')
  // Build missions keep using config.spawn.workerPreset; only shapes that own a preset name one.
  assert.equal(defaultPresetFor('build'), null)
  assert.equal(defaultPresetFor('survey'), 'tower-survey')
  assert.equal(defaultPresetFor('survey', { survey: { sandbox: 'detached' } }), 'tower-survey-sandbox')
  assert.equal(defaultPresetFor('survey', { survey: { sandbox: 'none' } }), 'tower-survey')
  assert.equal(defaultPresetFor('survey', { survey: { sandbox: 'none' } }, provisioned), 'tower-survey-sandbox')
  assert.equal(SHAPES.build.requiredComponent, null)
  assert.equal(SHAPES.survey.requiredComponent, 'tower-survey')
  assert.equal(SHAPES.build.acceptsResult, false)
  assert.equal(SHAPES.survey.acceptsResult, true)
  assert.deepEqual(SHAPES.build.reach, { ownsPaths: true, fence: 'scope' })
  assert.deepEqual(SHAPES.survey.reach, { ownsPaths: false, fence: 'read-only' })
  assert.deepEqual(SHAPES.build.fields, { worktree: true, readCommit: false, merge: true, sandbox: false, artifacts: false, acceptance: false })
  assert.deepEqual(SHAPES.survey.fields, { worktree: false, readCommit: true, merge: false, sandbox: true, artifacts: false, acceptance: false })
})

test('#159 artifact capabilities: it merges, so the graph is build\u2019s; its gate is the tower-artifact row', () => {
  // It merges, so the status graph and terminality are build's exactly.
  assert.deepEqual(SHAPES.artifact.statuses, BUILD_STATUSES)
  assert.deepEqual(SHAPES.artifact.transitions, SHAPES.build.transitions)
  assert.equal(isTerminal('artifact', 'merged'), true)
  assert.equal(isTerminal('artifact', 'abandoned'), true)
  // `merged` is recorded by tower_merge, not by a lifecycle edge; the tables
  // agree with build's exactly (completed -> active|blocked|abandoned).
  assert.equal(canTransition('artifact', 'completed', 'merged'), canTransition('build', 'completed', 'merged'))
  assert.equal(canTransition('artifact', 'completed', 'active'), true)
  // It writes, so it needs isolation and may merge/rebase like a build.
  assert.equal(canMerge('artifact'), true)
  assert.equal(canRebase('artifact'), true)
  assert.equal(provisioningFor('artifact'), 'branch-worktree')
  assert.equal(defaultPresetFor('artifact'), null, 'an artifact worker uses config.spawn.workerPreset like a build')
  // The shape owns the deliverables and the acceptance record; a build and a
  // survey own neither.
  assert.equal(SHAPES.artifact.requiredComponent, 'tower-artifact')
  assert.equal(SHAPES.artifact.acceptsResult, false)
  assert.deepEqual(SHAPES.artifact.reach, { ownsPaths: true, fence: 'scope' })
  assert.deepEqual(SHAPES.artifact.fields, { worktree: true, readCommit: false, merge: true, sandbox: false, artifacts: true, acceptance: true })
  assert.deepEqual(
    Object.fromEntries(Object.entries(SHAPES.artifact.completion).filter(([key]) => key.startsWith('requires'))),
    {
      requiresWorktree: true,
      requiresSandbox: false,
      requiresCommits: true,
      requiresClean: true,
      requiresHeadMatch: false,
      requiresTrackedStatus: false,
      requiresArtifacts: true,
    },
  )
  // An artifact mission is never legacy: the kind is new, so no pre-v4
  // document can claim it.
  assert.equal(SHAPES.artifact.isLegacy({ kind: undefined }), false)
  assert.equal(SHAPES.artifact.isLegacy({ kind: 'artifact' }), false)
})

test('assertActionSupported refuses every build-only action on a survey with an actionable message', () => {
  const survey = { id: 'M7', kind: 'survey', status: 'active', readCommit: 'abc123456789' }
  for (const action of ['merge', 'rebase', 'preflight', 'diff']) {
    assert.throws(
      () => assertActionSupported(survey, action),
      (error) =>
        error.code === 'invalid-transition' &&
        error.message.includes(`mission M7 is a survey`) &&
        typeof error.nextAction === 'string',
      `${action} must be refused`,
    )
  }
  assert.equal(assertActionSupported({ id: 'M1', kind: 'build' }, 'merge'), undefined)
  assert.equal(assertActionSupported({ id: 'M2', kind: 'build' }, 'rebase'), undefined)
})

test('completion invariants are data, not conditionals in the use case', () => {
  assert.deepEqual(
    {
      worktree: SHAPES.build.completion.requiresWorktree,
      sandbox: SHAPES.build.completion.requiresSandbox,
      commits: SHAPES.build.completion.requiresCommits,
      clean: SHAPES.build.completion.requiresClean,
      head: SHAPES.build.completion.requiresHeadMatch,
      tracked: SHAPES.build.completion.requiresTrackedStatus,
    },
    { worktree: true, sandbox: false, commits: true, clean: true, head: false, tracked: false },
  )
  assert.deepEqual(
    {
      worktree: SHAPES.survey.completion.requiresWorktree,
      sandbox: SHAPES.survey.completion.requiresSandbox,
      commits: SHAPES.survey.completion.requiresCommits,
      clean: SHAPES.survey.completion.requiresClean,
      head: SHAPES.survey.completion.requiresHeadMatch,
      tracked: SHAPES.survey.completion.requiresTrackedStatus,
    },
    { worktree: false, sandbox: false, commits: false, clean: false, head: true, tracked: true },
  )
  // The recorded sandbox is authoritative: a provisioned detached survey keeps
  // the sandbox invariant set even after config flips back to `none`.
  const detached = SHAPES.survey.resolveCompletion(
    { id: 'M7', kind: 'survey', sandbox: '/tmp/M7-sandbox' },
    { survey: { sandbox: 'none' } },
  )
  assert.deepEqual(
    {
      worktree: detached.requiresWorktree,
      sandbox: detached.requiresSandbox,
      commits: detached.requiresCommits,
      clean: detached.requiresClean,
      head: detached.requiresHeadMatch,
      tracked: detached.requiresTrackedStatus,
    },
    { worktree: false, sandbox: true, commits: true, clean: false, head: true, tracked: false },
  )
  assert.equal(
    SHAPES.survey.resolveCompletion({ id: 'M7', kind: 'survey' }, { survey: { sandbox: 'detached' } }),
    SHAPES.survey.completion,
    'a survey with no recorded sandbox keeps the shared invariant set even if config now asks for detached',
  )
  assert.equal(
    SHAPES.survey.completion.check({
      mission: { id: 'M7' },
      head: 'read-1',
      readCommit: 'read-1',
      trackedChanged: [],
    }).commits,
    0,
    'a survey completes with zero commits',
  )
  assert.throws(
    () =>
      SHAPES.build.completion.check({
        mission: { id: 'M1', worktree: { baseCommit: 'base' } },
        commits: 0,
        clean: true,
        dirtyPaths: [],
      }),
    (error) => error.code === 'invalid-argument' && /no commits/.test(error.message),
  )
})

test('every shape completion carries the one invariant vocabulary', () => {
  // The flag set is structural, not per-kind: a new shape cannot ship a partial
  // completion contract and silently skip a dimension a generic layer reads.
  const check = () => ({ commits: 0 })
  for (const kind of SHAPE_KINDS) {
    const completion = shapeFor(kind).completion
    assert.deepEqual(
      Object.keys(completion).filter((key) => key.startsWith('requires')),
      [...COMPLETION_INVARIANT_KEYS],
      `${kind} must declare exactly the shared invariant keys, in reference order`,
    )
    for (const key of COMPLETION_INVARIANT_KEYS) {
      assert.equal(typeof completion[key], 'boolean', `${kind}.${key} must be concrete`)
    }
    assert.equal(typeof completion.check, 'function')
  }
  const detached = SHAPES.survey.resolveCompletion(
    { id: 'M7', kind: 'survey', sandbox: '/tmp/M7-sandbox' },
    { survey: { sandbox: 'none' } },
  )
  assert.deepEqual(
    Object.keys(detached).filter((key) => key.startsWith('requires')),
    [...COMPLETION_INVARIANT_KEYS],
    'a placement-dependent set is built from the same vocabulary',
  )
  assert.deepEqual(
    Object.entries(completionInvariants({ requiresClean: true }, check))
      .filter(([key]) => key.startsWith('requires'))
      .map(([key, value]) => [key, value]),
    COMPLETION_INVARIANT_KEYS.map((key) => [key, key === 'requiresClean']),
    'undeclared dimensions default to false, never to undefined',
  )
  assert.throws(
    () => completionInvariants({ requiresBogus: true }, check),
    (error) => error.code === 'invalid-argument' && /unknown completion invariant "requiresBogus"/.test(error.message),
  )
  assert.throws(
    () => completionInvariants({ requiresClean: 'yes' }, check),
    (error) => error.code === 'invalid-argument' && /"requiresClean" must be a boolean/.test(error.message),
  )
  assert.throws(
    () => completionInvariants({}, undefined),
    (error) => error.code === 'invalid-argument' && /check\(context\) function/.test(error.message),
  )
})

test('build and survey share the common completion blockers', () => {
  // The only per-kind difference is the build's merge-gate "closed mission owns
  // a branch" row; everything a completion request must satisfy is shared.
  const common = {
    id: 'M3',
    status: 'active',
    tasks: [{ status: 'open', text: 'finish the work' }],
    blockers: [],
  }
  const codes = (kind) => shapeFor(kind).completionBlockers({ ...common, kind }, {}).map((entry) => entry.code)
  assert.deepEqual(codes('build'), ['mission-not-completed', 'tasks-open'])
  assert.deepEqual(codes('build'), codes('survey'))
  assert.deepEqual(
    shapeFor('build')
      .completionBlockers({ ...common, kind: 'build', status: 'merged' }, {})
      .map((entry) => entry.code),
    ['branch-owned-by-closed-missions', 'mission-not-completed', 'tasks-open'],
  )
  // An artifact merges, so it shares the build's closed-mission row.
  assert.deepEqual(codes('artifact'), codes('build'))
  assert.deepEqual(
    shapeFor('artifact')
      .completionBlockers({ ...common, kind: 'artifact', status: 'merged', artifacts: ['reports/r.html'] }, {})
      .map((entry) => entry.code),
    ['branch-owned-by-closed-missions', 'mission-not-completed', 'tasks-open'],
  )
})

test('dependencySatisfied is per shape: merged for a build, completed for a survey', () => {
  assert.equal(dependencySatisfied({ kind: 'build', status: 'merged' }), true)
  assert.equal(dependencySatisfied({ kind: 'build', status: 'completed' }), false)
  assert.equal(dependencySatisfied({ kind: 'survey', status: 'completed' }), true)
  assert.equal(dependencySatisfied({ kind: 'survey', status: 'merged' }), false)
  assert.equal(dependencySatisfied({ kind: 'survey', status: 'abandoned' }), true)
  assert.equal(dependencySatisfied(null), false)
  // #159 D4: an artifact dependency is satisfied exactly like a build's.
  assert.equal(dependencySatisfied({ kind: 'artifact', status: 'merged' }), true)
  assert.equal(dependencySatisfied({ kind: 'artifact', status: 'abandoned' }), true)
  assert.equal(dependencySatisfied({ kind: 'artifact', status: 'completed' }), false)
})

test('migrateLegacy is a fixed point once the shape is stamped', () => {
  const legacySurvey = {
    id: 'M9',
    kind: 'survey',
    status: 'merged',
    scope: [],
    worktree: { path: '/wt', branch: 'tower/m9', baseCommit: 'read-9' },
    mergedCommit: 'merged-9',
    mergedAt: 5,
  }
  const migrated = SHAPES.survey.migrateLegacy(legacySurvey)
  assert.equal(migrated.status, 'completed')
  assert.equal(migrated.readCommit, 'read-9')
  assert.equal(migrated.worktree, undefined)
  assert.equal(migrated.branch, undefined)
  assert.equal(migrated.baseCommit, undefined)
  assert.equal(migrated.mergedCommit, undefined)
  assert.equal(migrated.mergedAt, undefined)
  assert.deepEqual(SHAPES.survey.migrateLegacy(migrated), migrated, 're-running the conversion is a no-op')

  const legacyBuild = { id: 'M1', title: 'Build', status: 'active', scope: ['src/**'] }
  const stamped = SHAPES.build.migrateLegacy(legacyBuild)
  assert.equal(stamped.kind, 'build')
  assert.deepEqual(SHAPES.build.migrateLegacy(stamped), stamped)
})

test('auto-dependencies serialise build scopes only; a survey owns no scope', () => {
  const existing = [
    { id: 'M1', kind: 'build', status: 'completed', scope: ['src/**'], deps: [] },
    { id: 'M2', kind: 'survey', status: 'completed', scope: ['src/**'], deps: [] },
  ]
  const created = [{ id: 'M3', kind: 'build', status: 'planned', scope: ['src/**'], deps: [] }]
  addAutoDeps(created, existing)
  assert.deepEqual(created[0].deps, ['M1'], 'the open build serialises; the completed survey never does')
})
