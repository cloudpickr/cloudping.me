// Run: node --test scripts/check-cn-reachability.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluate } from './check-cn-reachability.mjs'

const ROUND = 50 * 60 * 1000

// `n` consecutive blackhole rounds (newest = now), preceded by `healthy` good ones.
function rounds(origin, n, healthy = 3) {
  const now = Date.now()
  return Array.from({ length: n + healthy }, (_, i) => {
    const ts = now - i * ROUND
    return { ts, at: new Date(ts).toISOString(), origin, blackhole: i < n }
  })
}

const stuckOf = (entries) => evaluate(entries).stuck.map((s) => [s.origin, s.streak, s.threshold])

test('non-accepted origins keep the default T2 threshold of 4', () => {
  assert.deepEqual(stuckOf(rounds('aws-us-east-2', 3)), [])
  assert.deepEqual(stuckOf(rounds('aws-us-east-2', 4)), [['aws-us-east-2', 4, 4]])
  assert.deepEqual(stuckOf(rounds('aws-ap-southeast-2', 4)), [['aws-ap-southeast-2', 4, 4]])
})

for (const origin of ['aws-ap-northeast-1', 'aws-ap-northeast-2', 'aws-ap-southeast-1']) {
  test(`accepted origin ${origin}: quiet through 11 rounds, fires at 12`, () => {
    assert.deepEqual(stuckOf(rounds(origin, 7)), []) // longest streak seen so far
    assert.deepEqual(stuckOf(rounds(origin, 11)), [])
    assert.deepEqual(stuckOf(rounds(origin, 12)), [[origin, 12, 12]])
  })
}

test('hasProblem stays false for an accepted-origin streak below the threshold', () => {
  // Plenty of healthy US observations keep the T1 rate well under 40%.
  const entries = [...rounds('aws-ap-northeast-2', 7), ...rounds('aws-us-east-1', 0, 40)]
  const r = evaluate(entries)
  assert.equal(r.freqFlagged, false)
  assert.equal(r.hasProblem, false)
})

test('spread to a US/EU origin still raises a problem', () => {
  const entries = [...rounds('aws-ap-northeast-2', 7), ...rounds('aws-eu-central-1', 4, 40)]
  assert.equal(evaluate(entries).hasProblem, true)
})
