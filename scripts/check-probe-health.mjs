// Daily probe-health census: reads the public history and flags target cells that
// are collecting far fewer successful samples than their peers, from a few
// intermittently missing cells up to a whole provider or origin going dark.
//
// WHY: a data/config mistake — pointing Linode object-storage probes at the
// bucket-list root '/' — silently dropped samples for 22 cells while everything
// else looked fine, and on 2026-11-29 every Azure target stopped resolving. Neither
// fails CI or is visible without aggregating the history. This runs daily and opens
// (or refreshes) ONE tracking issue for a human to diagnose. It never edits data or
// config.
//
// DATA SOURCE: the public status branch history.json (no AWS creds needed).
// It stores per cell (keyed origin\tprovider\tregion) a 24h window of samples:
// successful rounds as [ts, ms] and failed attempts as [ts, -1] sentinels, about
// 29 per cell at the 50-min cadence. Only SUCCESSFUL samples (ms >= 0) count.
//
// METHOD: per origin, the typical (modal) success count over cells that succeeded
// at all is the "expected" number. A cell is "starved" if it has < STARVED_FRACTION
// of that count (including zero). Starved cells are grouped by provider, because a
// real regression shows up as a COHORT, not one-off noise. An origin whose cells
// all fail is reported separately. Six consecutive failures or provider success below 99% also trigger alerts.
//
// OUTPUT: --json prints a machine summary the workflow uses to decide whether to
// open an issue (hasProblem = a provider cohort or a whole origin is unhealthy).
// Exit 0 always unless the history fetch/parse fails (then non-zero so the
// workflow surfaces real breakage).

import { pathToFileURL } from 'node:url'

const HISTORY_URL = process.env.HISTORY_URL || 'https://raw.githubusercontent.com/cloudpickr/cloudping.me/status/history.json'
const FETCH_TIMEOUT_MS = 20000

// A cell with < this fraction of its origin's typical sample count is "starved".
const STARVED_FRACTION = 0.5
// Only origins whose typical window has at least this many samples are trusted
// (a brand-new origin hasn't accrued enough history to judge peers against).
const MIN_TYPICAL = 10
// A provider/host is flagged only if this many of its cells are starved AND they
// are a meaningful share of that group — so one-off transient loss stays quiet.
const COHORT_MIN_CELLS = 8
const COHORT_MIN_FRACTION = 0.3

async function getJson(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function mode(nums) {
  const counts = new Map()
  let best = nums[0]
  let bestC = 0
  for (const n of nums) {
    const c = (counts.get(n) || 0) + 1
    counts.set(n, c)
    if (c > bestC) {
      bestC = c
      best = n
    }
  }
  return best
}

export function analyze(history, nowSec = Math.floor(Date.now() / 1000)) {
  // Group sample counts by origin to derive each origin's "typical" window size.
  const byOrigin = new Map()
  const cells = []
  // A cell whose newest ATTEMPT (success or [ts, -1] failure) is older than this
  // is treated as RETIRED (a key we no longer probe — e.g. an old region id left
  // in history after a rename, or a probe_disabled region). Such cells never get
  // new entries, so counting them as "starved" is a false alarm; they age out on
  // their own. Live cells get an attempt every ~50 min, so a few hours of silence
  // means the cell is genuinely gone. A cell that is still attempted but NEVER
  // succeeds is the worst case (e.g. a vendor's endpoints disappearing) and must
  // count as starved: requiring a success here once hid a total outage of every
  // Azure target.
  const RETIRED_AFTER_SEC = 6 * 3600
  for (const [key, samples] of Object.entries(history)) {
    const parts = key.split('\t')
    if (parts.length !== 3) continue
    const [origin, provider, region] = parts
    // Count only SUCCESSFUL samples. history now also stores failed attempts as
    // [ts, -1] sentinels (see probe.yml); they must not count toward a cell's
    // sample total, or a cell that fails every round would look as sampled as a
    // healthy one and never trip the starvation census.
    const attempts = Array.isArray(samples) ? samples.filter((s) => Array.isArray(s) && s.length === 2 && Number.isFinite(s[1])) : []
    const n = attempts.filter((s) => s[1] >= 0).length
    const newest = attempts.reduce((m, s) => Math.max(m, s[0]), 0)
    // Skip retired cells entirely — they're neither healthy nor a real problem.
    if (attempts.length === 0 || nowSec - newest > RETIRED_AFTER_SEC) continue
    const recent = attempts
      .slice()
      .sort((a, b) => b[0] - a[0])
      .slice(0, 6)
    cells.push({ origin, provider, region, n, attempts: attempts.length, streak: recent.length === 6 && recent.every((s) => s[1] < 0) })
    // Never-succeeding cells must not drag the origin's typical count toward 0.
    if (n === 0) continue
    if (!byOrigin.has(origin)) byOrigin.set(origin, [])
    byOrigin.get(origin).push(n)
  }

  // An origin whose attempted cells ALL never succeed has no typical count and
  // spreads thinly across provider cohorts, so report it on its own.
  const originCells = new Map()
  for (const c of cells) {
    const o = originCells.get(c.origin) || { total: 0, dead: 0 }
    o.total++
    if (c.n === 0) o.dead++
    originCells.set(c.origin, o)
  }
  const deadOrigins = [...originCells].filter(([, o]) => o.total >= COHORT_MIN_CELLS && o.dead === o.total).map(([origin, o]) => ({ origin, cells: o.total }))

  const typicalByOrigin = new Map()
  for (const [origin, ns] of byOrigin) typicalByOrigin.set(origin, mode(ns))

  // Mark starved cells (well below their origin's typical), skipping origins with
  // too little history to judge.
  const starved = []
  for (const c of cells) {
    const typical = typicalByOrigin.get(c.origin) || 0
    if (typical < MIN_TYPICAL) continue
    if (c.n < typical * STARVED_FRACTION) starved.push({ ...c, typical })
  }

  // Total cells per provider (denominator for cohort fraction).
  const totalByProvider = new Map()
  for (const c of cells) totalByProvider.set(c.provider, (totalByProvider.get(c.provider) || 0) + 1)

  // Cohort by provider.
  const starvedByProvider = new Map()
  for (const c of starved) {
    if (!starvedByProvider.has(c.provider)) starvedByProvider.set(c.provider, [])
    starvedByProvider.get(c.provider).push(c)
  }

  const cohorts = []
  for (const [provider, list] of starvedByProvider) {
    const total = totalByProvider.get(provider) || list.length
    const fraction = list.length / total
    const flagged = list.length >= COHORT_MIN_CELLS && fraction >= COHORT_MIN_FRACTION
    // Representative worst examples (lowest sample counts) for the issue body.
    const examples = [...list]
      .sort((a, b) => a.n - b.n)
      .slice(0, 5)
      .map((c) => `${c.origin} → ${c.provider}:${c.region} (${c.n}/${c.typical})`)
    cohorts.push({ provider, starvedCells: list.length, totalCells: total, fraction: Number(fraction.toFixed(2)), flagged, examples })
  }
  cohorts.sort((a, b) => b.fraction - a.fraction)

  const paths = cells.filter((c) => c.streak || (c.n === 0 && c.attempts >= 6))
  const rates = new Map()
  for (const c of cells) {
    const rate = rates.get(c.provider) || { provider: c.provider, successes: 0, attempts: 0 }
    rate.successes += c.n
    rate.attempts += c.attempts
    rates.set(c.provider, rate)
  }
  const lowRates = [...rates.values()].filter((r) => r.attempts >= MIN_TYPICAL && r.successes * 100 < r.attempts * 99)
  return {
    paths,
    lowRates,
    totalCells: cells.length,
    totalStarved: starved.length,
    cohorts,
    deadOrigins,
    hasProblem: paths.length > 0 || lowRates.length > 0 || deadOrigins.length > 0 || cohorts.some((c) => c.flagged),
  }
}

async function main() {
  const wantJson = process.argv.includes('--json')
  const history = await getJson(HISTORY_URL)
  const result = analyze(history)
  result.generatedAt = new Date().toISOString()

  if (wantJson) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return
  }

  console.log('# Probe health census\n')
  console.log(`cells: ${result.totalCells} | starved: ${result.totalStarved}\n`)
  for (const c of result.cohorts) {
    const flag = c.flagged ? '⚠️  COHORT' : '·'
    console.log(`${flag} ${c.provider}: ${c.starvedCells}/${c.totalCells} cells starved (${(c.fraction * 100).toFixed(0)}%)`)
    if (c.flagged) for (const e of c.examples) console.log(`    - ${e}`)
  }
  for (const r of result.lowRates) console.log(`Provider below 99%: ${r.provider} ${r.successes}/${r.attempts}`)
  for (const c of result.paths) console.log(`Six consecutive failures: ${c.origin} → ${c.provider}:${c.region}`)
  for (const o of result.deadOrigins) console.log(`⚠️  ORIGIN ${o.origin}: all ${o.cells} attempted cells never succeeded`)
  console.log(
    result.hasProblem
      ? '\nA path, provider or origin is unhealthy — a human should diagnose (endpoint/config/rate-limit).'
      : '\nNo unhealthy cohort. Scattered starved cells (if any) are normal transient loss.'
  )
}

// Run only when executed directly (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
