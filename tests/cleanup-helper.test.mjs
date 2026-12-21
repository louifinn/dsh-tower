import './helpers/ptc-stub.mjs'
// Seeded retry contracts for the shared test teardown helper (#341).
//
// ENOTEMPTY from a Windows recursive delete is the same handle race as EPERM:
// a just-exited child can still hold a handle while the tree is logically empty.
// These tests inject the errno directly so the retry, quarantine and permanent
// paths run deterministically on every OS without relying on real handle timing.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CLEANUP_ATTEMPTS,
  TRANSIENT_CLEANUP_ERRORS,
  removeOnce,
  removeTemp,
} from './helpers/cleanup.mjs'

function errno(code, message = `synthetic ${code}`) {
  const error = /** @type {Error & {code?: string}} */ (new Error(message))
  error.code = code
  return error
}

function tempTree(prefix = 'dsh-tower-enotempty-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, 'repo', '.git', 'HEAD'), 'ref: refs/heads/main\n')
  return root
}

test('cleanup helper lists ENOTEMPTY as transient and keeps the bounded budget', () => {
  assert.deepEqual([...TRANSIENT_CLEANUP_ERRORS].sort(), ['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM'])
  assert.ok(Number.isInteger(CLEANUP_ATTEMPTS) && CLEANUP_ATTEMPTS >= 24, 'the retry budget must stay bounded but generous')
})

test('removeTemp: a transient ENOTEMPTY is retried and then succeeds', () => {
  const root = tempTree()
  try {
    let attempts = 0
    const slept = []
    removeTemp(root, {
      renameOutOfTheWay: false,
      remove(target) {
        attempts += 1
        if (attempts <= 2) throw errno('ENOTEMPTY')
        removeOnce(target)
      },
      sleep(ms) {
        slept.push(ms)
      },
    })
    assert.equal(attempts, 3, 'two transient ENOTEMPTY failures must be followed by a successful third attempt')
    assert.deepEqual(slept, [25, 50], 'ENOTEMPTY uses the same linear backoff between attempts')
    assert.equal(fs.existsSync(root), false, 'the tree must be removed once the retry succeeds')
  } finally {
    if (fs.existsSync(root)) removeTemp(root, { renameOutOfTheWay: false })
  }
})

test('removeTemp: ENOTEMPTY moves the tree to quarantine and removes the sibling', () => {
  const root = tempTree()
  try {
    const renamed = []
    const removedPaths = []
    const slept = []
    removeTemp(root, {
      rename(from, to) {
        renamed.push({ from, to })
        fs.renameSync(from, to)
      },
      remove(target) {
        removedPaths.push(target)
        if (removedPaths.length === 1) throw errno('ENOTEMPTY')
        removeOnce(target)
      },
      sleep(ms) {
        slept.push(ms)
      },
    })
    assert.equal(renamed.length, 1, 'the first transient ENOTEMPTY must move the tree aside')
    assert.equal(renamed[0].from, root)
    assert.ok(renamed[0].to.startsWith(`${root}.cleanup-`), 'the quarantine must be a fresh sibling name')
    assert.deepEqual(removedPaths, [root, renamed[0].to], 'the retry after quarantine must delete the sibling, not the original path')
    assert.deepEqual(slept, [25])
    assert.equal(fs.existsSync(root), false)
    assert.equal(fs.existsSync(renamed[0].to), false, 'the quarantine must not be left behind')
  } finally {
    if (fs.existsSync(root)) removeTemp(root, { renameOutOfTheWay: false })
  }
})

test('removeTemp: ENOTEMPTY keeps retrying in place when the quarantine rename is refused', () => {
  const root = tempTree()
  try {
    const removedPaths = []
    const slept = []
    removeTemp(root, {
      rename() {
        throw errno('EPERM', 'directory handle blocks the rename')
      },
      remove(target) {
        removedPaths.push(target)
        if (removedPaths.length <= 2) throw errno('ENOTEMPTY')
        removeOnce(target)
      },
      sleep(ms) {
        slept.push(ms)
      },
    })
    assert.deepEqual(removedPaths, [root, root, root], 'a refused rename must keep retrying the original path')
    assert.deepEqual(slept, [25, 50])
    assert.equal(fs.existsSync(root), false)
  } finally {
    if (fs.existsSync(root)) removeTemp(root, { renameOutOfTheWay: false })
  }
})

test('removeTemp: persistent ENOTEMPTY exhausts the bounded attempts and names the original path and code', () => {
  const root = tempTree()
  let quarantine = null
  try {
    let attempts = 0
    const removedPaths = []
    const slept = []
    assert.throws(
      () =>
        removeTemp(root, {
          attempts: 4,
          rename(from, to) {
            quarantine = to
            fs.renameSync(from, to)
          },
          remove(target) {
            attempts += 1
            removedPaths.push(target)
            throw errno('ENOTEMPTY', `held tree at ${target}`)
          },
          sleep(ms) {
            slept.push(ms)
          },
        }),
      (error) => {
        assert.equal(error?.cause?.code, 'ENOTEMPTY', 'the underlying errno stays as the cause')
        assert.ok(error.message.includes(root), 'the failure names the original path')
        assert.ok(quarantine && !error.message.includes(quarantine), 'the failure reports the original path, not the quarantine sibling')
        assert.ok(error.message.includes('after 4 attempt(s): ENOTEMPTY'), 'the failure reports the exhausted attempt count and code')
        return true
      },
    )
    assert.equal(attempts, 4, 'a permanently held tree still fails after the bounded attempt budget')
    assert.ok(quarantine && quarantine.startsWith(`${root}.cleanup-`))
    assert.deepEqual(removedPaths, [root, quarantine, quarantine, quarantine], 'every retry after the first failure targets the quarantine sibling')
    assert.deepEqual(slept, [25, 50, 75], 'the last allowed attempt must not sleep')
    assert.equal(fs.existsSync(root), false)
  } finally {
    if (quarantine && fs.existsSync(quarantine)) removeTemp(quarantine, { renameOutOfTheWay: false })
    else if (fs.existsSync(root)) removeTemp(root, { renameOutOfTheWay: false })
  }
})

test('removeTemp: a non-transient code still fails on the first attempt without renaming or sleeping', () => {
  const root = tempTree()
  try {
    let attempts = 0
    assert.throws(
      () =>
        removeTemp(root, {
          remove() {
            attempts += 1
            throw errno('EIO')
          },
          rename: () => assert.fail('a non-transient error must not move the tree'),
          sleep: () => assert.fail('a non-transient error must not sleep'),
        }),
      (error) => error?.cause?.code === 'EIO' && error.message.includes(root) && error.message.includes('after 1 attempt(s): EIO'),
    )
    assert.equal(attempts, 1)
  } finally {
    if (fs.existsSync(root)) removeTemp(root, { renameOutOfTheWay: false })
  }
})
