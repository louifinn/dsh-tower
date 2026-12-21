import './helpers/ptc-stub.mjs'
// ADR 0023 / #360: deterministic bounded read-only DSH Go feeds (panel and
// strip) through an injected scheduler and a fake read-only `towerUi` source.
// No wall-clock sleeps, no live DSH Go runtime and no writes.
// Run with: node --test tests/dsh-go-native-feed.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  DSH_GO_REFRESH_INTERVAL_MS,
  DSH_GO_SNAPSHOT_LIMIT,
  startDshGoFeed,
} = await import('../host/dsh-go-native.js')
const { buildOverviewData } = await import('../domain/dsh-go-native.js')

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function mission(id, overrides = {}) {
  return {
    id,
    title: `Mission ${id}`,
    kind: 'build',
    status: 'active',
    execution: 'idle',
    owner: 'worker:ada',
    tasks: { total: 2, done: 1, open: 1, dropped: 0, inProgress: 0 },
    updatedAt: 1000,
    ...overrides,
  }
}

function snapshot(missions, totals = {}) {
  return {
    active: true,
    available: true,
    revision: 1,
    totals: {
      missions: missions.length,
      done: 0,
      open: missions.length,
      inProgress: 0,
      executing: 0,
      ...totals,
    },
    missions,
    nextCursor: null,
  }
}

function createScheduler() {
  let nextId = 1
  const timers = new Map()
  const cleared = []
  const intervals = []
  return {
    timers,
    cleared,
    intervals,
    setInterval(fn, ms) {
      const id = nextId
      nextId += 1
      const handle = {
        id,
        ms,
        fn,
        unrefCount: 0,
        unref() {
          this.unrefCount += 1
        },
      }
      timers.set(id, handle)
      intervals.push(ms)
      return handle
    },
    clearInterval(handle) {
      if (!handle) return
      cleared.push(handle.id)
      timers.delete(handle.id)
    },
    tick() {
      for (const handle of [...timers.values()]) handle.fn()
    },
    get count() {
      return timers.size
    },
  }
}

test('feed: overview emits immediately, polls every fixed 2000 ms with limit 20 and only emits on change', async () => {
  assert.equal(DSH_GO_REFRESH_INTERVAL_MS, 2000)
  assert.equal(DSH_GO_SNAPSHOT_LIMIT, 20)
  const scheduler = createScheduler()
  const requests = []
  const signals = []
  const responses = [
    snapshot([mission('M1'), mission('M2', { status: 'completed' })], {
      missions: 2,
      done: 1,
      open: 1,
      inProgress: 1,
      executing: 1,
    }),
    snapshot([mission('M1'), mission('M2', { status: 'completed' })], {
      missions: 2,
      done: 1,
      open: 1,
      inProgress: 1,
      executing: 1,
    }),
    snapshot([mission('M1', { status: 'completed' }), mission('M2', { status: 'completed' })], {
      missions: 2,
      done: 2,
      open: 0,
      inProgress: 0,
      executing: 0,
    }),
  ]
  let reads = 0
  const source = {
    snapshot(request, signal) {
      requests.push(request)
      signals.push(signal)
      const response = responses[Math.min(reads, responses.length - 1)]
      reads += 1
      return Promise.resolve(response)
    },
  }
  const emits = []
  const cancel = startDshGoFeed(
    'overview',
    { sessionId: 'sess-1' },
    (data) => emits.push(data),
    { protocol: 1, locale: 'zh-CN' },
    { getTowerUi: () => source, scheduler },
  )
  assert.equal(scheduler.count, 1)
  assert.deepEqual(scheduler.intervals, [2000])
  const timer = [...scheduler.timers.values()][0]
  assert.equal(timer.unrefCount, 1, 'the Host interval handle must be unreffed')
  assert.equal(emits.length, 0, 'the first read settles asynchronously')

  await flush()
  assert.equal(emits.length, 1)
  assert.deepEqual(emits[0], buildOverviewData(responses[0], 'zh-CN'))
  assert.deepEqual(requests[0], { sessionId: 'sess-1', limit: 20 })
  assert.ok(signals[0] instanceof AbortSignal)
  assert.equal(signals[0].aborted, false)

  scheduler.tick()
  await flush()
  assert.equal(requests.length, 2)
  assert.equal(emits.length, 1, 'an unchanged serialized payload must not re-emit')

  scheduler.tick()
  await flush()
  assert.equal(requests.length, 3)
  assert.equal(emits.length, 2)
  assert.equal(emits[1].totals.done, 2)
  assert.notDeepEqual(emits[1], emits[0])

  cancel()
  assert.equal(scheduler.count, 0)
  assert.equal(signals[0].aborted, true)
  scheduler.tick()
  await flush()
  assert.equal(requests.length, 3)
  cancel()
  assert.equal(scheduler.count, 0)
})

test('feed: strip emits a bounded localized line and follows state transitions', async () => {
  const scheduler = createScheduler()
  let response = snapshot([mission('M1'), mission('M2', { status: 'completed' })], { missions: 2 })
  const source = { snapshot: () => response }
  const emits = []
  const cancel = startDshGoFeed(
    'strip',
    { sessionId: 'sess-2' },
    (data) => emits.push(data),
    { protocol: 1, locale: 'en-US' },
    { getTowerUi: () => source, scheduler },
  )
  await flush()
  assert.deepEqual(emits, [{ text: 'Tower on \u00b7 2 missions', icon: 'tool', tone: 'good' }])

  response = { active: false, available: false, reason: 'mode-off' }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 2)
  assert.deepEqual(emits[1], { text: 'Tower off', icon: 'tool', tone: 'muted' })

  scheduler.tick()
  await flush()
  assert.equal(emits.length, 2, 'unchanged off payload does not re-emit')

  response = snapshot([], { missions: 0 })
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 3)
  assert.deepEqual(emits[2], { text: 'Tower on \u00b7 no missions', icon: 'tool', tone: 'good' })
  cancel()
  assert.equal(scheduler.count, 0)
})

test('feed: lazy towerUi lookup, missing/throwing services and failing snapshots degrade to unavailable', async () => {
  const scheduler = createScheduler()
  let service
  const emits = []
  const cancel = startDshGoFeed(
    'overview',
    { sessionId: 'sess-3' },
    (data) => emits.push(data),
    { protocol: 1, locale: 'en' },
    { getTowerUi: () => service, scheduler },
  )
  assert.equal(emits.length, 1)
  assert.equal(emits[0].state, 'unavailable')
  assert.equal(scheduler.count, 1)
  await flush()
  assert.equal(emits.length, 1)

  service = {
    snapshot: async () => {
      throw new Error('read failed at /secret/path')
    },
  }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 1)
  assert.doesNotMatch(JSON.stringify(emits), /secret|read failed/)

  const active = snapshot([mission('M1')], { missions: 1, open: 1, inProgress: 1 })
  service = { snapshot: async () => active }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 2)
  assert.equal(emits[1].state, 'on')
  assert.equal(emits[1].missions.length, 1)

  service = {
    snapshot: async () => {
      throw new Error('upstream failed')
    },
  }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 3)
  assert.equal(emits[2].state, 'unavailable')
  assert.doesNotMatch(JSON.stringify(emits), /upstream failed|upstream|secret/)

  service = {
    snapshot: () => {
      throw new Error('sync throw')
    },
  }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 3)

  service = { snapshot: () => null }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 3)

  service = { snapshot: () => active }
  scheduler.tick()
  await flush()
  assert.equal(emits.length, 4)
  assert.equal(emits[3].state, 'on')

  const stripEmits = []
  const stripScheduler = createScheduler()
  const stopStrip = startDshGoFeed(
    'strip',
    { sessionId: 'sess-4' },
    (data) => stripEmits.push(data),
    { protocol: 1, locale: 'zh' },
    {
      getTowerUi: () => {
        throw new Error('resolver failed')
      },
      scheduler: stripScheduler,
    },
  )
  assert.equal(stripEmits.length, 1)
  assert.deepEqual(stripEmits[0], { text: 'Tower \u4e0d\u53ef\u7528', icon: 'tool', tone: 'muted' })
  assert.equal(stripScheduler.count, 1)
  stopStrip()
  assert.equal(stripScheduler.count, 0)

  // An emit that throws is contained and never becomes an unhandled rejection.
  const throwingEmits = []
  const stopThrowing = startDshGoFeed(
    'strip',
    { sessionId: 'sess-5' },
    (data) => {
      throwingEmits.push(data)
      throw new Error('bridge emit threw')
    },
    { protocol: 1, locale: 'en' },
    { getTowerUi: () => ({ snapshot: () => snapshot([], { missions: 1 }) }), scheduler: createScheduler() },
  )
  await flush()
  assert.equal(throwingEmits.length, 1)
  stopThrowing()
  cancel()
  assert.equal(scheduler.count, 0)
})

test('feed: refresh never overlaps an in-flight read and waits for settlement', async () => {
  const scheduler = createScheduler()
  const requests = []
  const deferred = []
  const source = {
    snapshot(request) {
      requests.push(request)
      return new Promise((resolve) => {
        deferred.push(resolve)
      })
    },
  }
  const emits = []
  const cancel = startDshGoFeed(
    'overview',
    { sessionId: 'sess-overlap' },
    (data) => emits.push(data),
    { protocol: 1, locale: 'en' },
    { getTowerUi: () => source, scheduler },
  )
  assert.equal(requests.length, 1)
  await flush()
  scheduler.tick()
  scheduler.tick()
  await flush()
  assert.equal(requests.length, 1, 'ticks while a read is in flight are skipped')
  assert.equal(emits.length, 0)

  deferred[0](snapshot([mission('M1')], { missions: 1 }))
  await flush()
  assert.equal(emits.length, 1)
  assert.equal(emits[0].state, 'on')

  scheduler.tick()
  assert.equal(requests.length, 2)
  scheduler.tick()
  await flush()
  assert.equal(requests.length, 2)
  deferred[1](snapshot([mission('M1')], { missions: 1 }))
  await flush()
  assert.equal(emits.length, 1, 'settling with the same payload emits nothing')

  scheduler.tick()
  assert.equal(requests.length, 3)
  deferred[2](snapshot([mission('M1'), mission('M2')], { missions: 2 }))
  await flush()
  assert.equal(emits.length, 2)
  assert.equal(emits[1].totals.missions, 2)
  cancel()
  assert.equal(scheduler.count, 0)

  // A rejected deferred read degrades honestly and frees the in-flight slot.
  const rejecting = createScheduler()
  const rejectDeferred = []
  const rejectEmits = []
  const stopReject = startDshGoFeed(
    'strip',
    { sessionId: 'sess-reject' },
    (data) => rejectEmits.push(data),
    { protocol: 1, locale: 'en' },
    {
      getTowerUi: () => ({
        snapshot: () =>
          new Promise((_resolve, reject) => {
            rejectDeferred.push(reject)
          }),
      }),
      scheduler: rejecting,
    },
  )
  await flush()
  assert.equal(rejectEmits.length, 0)
  rejectDeferred[0](new Error('read rejected'))
  await flush()
  assert.equal(rejectEmits.length, 1)
  assert.deepEqual(rejectEmits[0], { text: 'Tower unavailable', icon: 'tool', tone: 'muted' })
  stopReject()
  assert.equal(rejecting.count, 0)
})

test('feed: cancel aborts the in-flight read, clears the timer and discards late results; missing sessions never read', async () => {
  const scheduler = createScheduler()
  const requests = []
  let resolveRead
  let signal
  const source = {
    snapshot(request, requestSignal) {
      requests.push(request)
      signal = requestSignal
      return new Promise((resolve) => {
        resolveRead = resolve
      })
    },
  }
  const emits = []
  const cancel = startDshGoFeed(
    'overview',
    { sessionId: 'sess-cancel' },
    (data) => emits.push(data),
    { protocol: 1, locale: 'zh' },
    { getTowerUi: () => source, scheduler },
  )
  assert.equal(requests.length, 1)
  cancel()
  assert.equal(signal.aborted, true)
  assert.equal(scheduler.count, 0)
  resolveRead(snapshot([mission('M1')], { missions: 1 }))
  await flush()
  assert.equal(emits.length, 0, 'a late result after cancel is discarded')
  scheduler.tick()
  await flush()
  assert.equal(requests.length, 1)
  cancel()

  const noSessionScheduler = createScheduler()
  const noSessionRequests = []
  const noSessionEmits = []
  const stopNoSession = startDshGoFeed(
    'overview',
    {},
    (data) => noSessionEmits.push(data),
    { protocol: 1, locale: 'zh' },
    {
      getTowerUi: () => ({
        snapshot(request) {
          noSessionRequests.push(request)
          return snapshot([], {})
        },
      }),
      scheduler: noSessionScheduler,
    },
  )
  assert.equal(noSessionEmits.length, 1)
  assert.equal(noSessionEmits[0].state, 'unavailable')
  assert.equal(noSessionRequests.length, 0)
  assert.equal(noSessionScheduler.count, 0)
  stopNoSession()

  for (const scope of [null, undefined, { sessionId: '' }, { sessionId: '   ' }, { sessionId: 7 }]) {
    const emits2 = []
    const scheduler2 = createScheduler()
    let reads = 0
    const stop = startDshGoFeed(
      'strip',
      scope,
      (data) => emits2.push(data),
      { protocol: 1, locale: 'en' },
      {
        getTowerUi: () => {
          reads += 1
          return { snapshot: () => snapshot([], {}) }
        },
        scheduler: scheduler2,
      },
    )
    assert.equal(emits2.length, 1)
    assert.equal(emits2[0].text, 'Tower unavailable')
    assert.equal(emits2[0].tone, 'muted')
    assert.equal(reads, 0)
    assert.equal(scheduler2.count, 0)
    stop()
  }

  // A non-function emit still yields a safe no-op cancel.
  const noop = startDshGoFeed('overview', {}, null, {}, {})
  assert.equal(typeof noop, 'function')
  assert.doesNotThrow(() => noop())
})
