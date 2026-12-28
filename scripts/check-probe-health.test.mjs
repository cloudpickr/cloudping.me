// Run: node --test scripts/check-probe-health.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyze } from './check-probe-health.mjs'

const NOW = 1_800_000_000
const samples = (ok, fail = 0, age = 0) => Array.from({ length: ok + fail }, (_, i) => [NOW - age - i * 3000, i < fail ? -1 : 50])

// One origin: `healthy` aws cells plus `n` cells of `provider` with the given samples.
function history(n, cell, provider = 'azure', healthy = 40) {
  const h = {}
  for (let i = 0; i < healthy; i++) h[`o1\taws\tr${i}`] = samples(28)
  for (let i = 0; i < n; i++) h[`o1\t${provider}\tz${i}`] = cell
  return h
}
const cohort = (r, p = 'azure') => r.cohorts.find((c) => c.provider === p)

test('a provider whose cells are attempted but never succeed is flagged', () => {
  const r = analyze(history(49, samples(0, 28)), NOW)
  assert.equal(r.hasProblem, true)
  assert.equal(cohort(r).starvedCells, 49)
})

test('dead cells do not drag the origin typical count down', () => {
  // More dead cells than healthy ones: typical must still come from successes.
  const r = analyze(history(60, samples(0, 28), 'azure', 20), NOW)
  assert.equal(r.hasProblem, true)
})

test('retired cells (no recent attempt at all) stay ignored', () => {
  const r = analyze(history(49, samples(0, 28, 7 * 3600)), NOW)
  assert.equal(r.hasProblem, false)
  assert.equal(r.totalStarved, 0)
})

test('empty cells are ignored', () => {
  assert.equal(analyze(history(49, []), NOW).hasProblem, false)
})

test('healthy providers and scattered loss stay quiet', () => {
  assert.equal(analyze(history(49, samples(28)), NOW).hasProblem, false)
  assert.equal(analyze(history(3, samples(27, 1), 'aws'), NOW).hasProblem, false)
})

test('a whole origin that never succeeds is reported even with healthy peers', () => {
  const h = history(0, [])
  for (let i = 0; i < 12; i++) h[`o2\taws\tr${i}`] = samples(0, 28)
  const r = analyze(h, NOW)
  assert.deepEqual(r.deadOrigins, [{ origin: 'o2', cells: 12 }])
  assert.equal(r.hasProblem, true)
})

test('an origin with some successes is not reported as dead', () => {
  assert.deepEqual(analyze(history(3, samples(0, 28)), NOW).deadOrigins, [])
})

test('single path with six latest failures alerts independently of provider rate', () => {
  const h = history(1, samples(22, 6).reverse(), 'aws')
  assert.equal(analyze(h, NOW).paths.length, 1)
  assert.equal(analyze(h, NOW).lowRates.length, 0)
  assert.equal(analyze(history(1, samples(23, 5), 'aws'), NOW).hasProblem, false)
})
test('provider threshold is strictly below 99 percent', () => {
  const h = history(4, samples(25))
  h['o1\tazure\tz0'] = samples(24, 1)
  assert.equal(analyze(h, NOW).hasProblem, false)
  h['o1\tazure\tz0'] = samples(23, 2)
  assert.equal(analyze(h, NOW).lowRates[0].successes, 98)
})
