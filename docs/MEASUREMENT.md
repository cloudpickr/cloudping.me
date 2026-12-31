# Measurement contract

cloudping reports HTTP round-trip latency from **two different vantage points**.
They are intentionally different measurements, and this document is the shared
contract they both follow so the numbers are produced consistently even though
they can never be identical.

## Two vantage points, two questions

| | From You | Health |
|---|---|---|
| Where it runs | The end user's **browser** | Cloud **probe origins** (AWS Lambda / GCP Cloud Run / Azure App Service / Vercel Function) |
| Question answered | "How fast is **my** connection to this region?" | "How fast is the path from cloud datacenter X to region Y?" |
| Code | `src/fns/time.ts` (`ping`) | `src/fns/probe-server.ts` (`runProbe`) |
| Data flow | Live, in the browser | Probed every ~50 min by GitHub Actions, published to `latest.json`, read via `/api/health-matrix` |

The vantage points are physically different network origins. You cannot move a
user's browser into a datacenter, so **the two pages will never show the same
number for the same region, and that is expected** — they are answering
different questions. Comparing a "From You" value directly against a "Health"
cell is a category error; the UI labels each accordingly.

## What is shared vs. what is not

Shared, in `src/fns/measure-core.ts` (transport-free, side-effect-free pure
helpers, safe on both browser and server):

- **Cache-buster contract** — every measured request appends the
  `_cloudping=<timestamp>-<random>` query param (`CACHE_BUSTER_PARAM`,
  `withCacheBuster`) so no cache layer can serve a stale response and skew timing.
- **Implausible-sample floor** — `MIN_PLAUSIBLE_MS` and `filterPlausible`: readings below 1 ms are dropped except for server probes measuring their own region.
  Those probes count positive sub-millisecond responses as 1 ms at display resolution.
- **Statistics** — one definition of `percentile` (nearest-rank), `fastest`
  (min), `median`, and `summarize` (raw count + min + p50/p80/p95). Both vantage
  points compute the same statistic the same way.

Deliberately **not** shared:

- **Transport (the actual `fetch`)** — the browser must use `mode: 'no-cors'`
  (opaque responses, no headers, credentials omitted) to reach arbitrary region
  endpoints without CORS; the server uses a normal `GET` with a `user-agent`
  header and drains the body. These are irreconcilable, so each vantage point
  owns its own request code.
- **Per-vantage parameters** — warmup count, sample count, and timeout are
  configuration that legitimately differs:

  | Parameter | From You (browser) | Health (server) |
  |---|---|---|
  | warmup requests | 1 | pool: 1 successful request, retry once on failure; isolated self: 2; near re-measure: 1 |
  | timed samples per round | 1 | 4 |
  | timeout | 8000 ms | 3000 ms (first warmup request 7000 ms) |
  | reported statistic | p50 / p80 / p95 | fastest (min); 24h P50 for the 24h view |

  The server timeout is a uniform 3000 ms per request, with one exception: the
  **first warmup request** of a round gets a larger `COLD_CONNECT_TIMEOUT_MS`
  (7000 ms) budget (`Math.max(timeoutMs, COLD_CONNECT_TIMEOUT_MS)`). Ultra-long
  antipodal paths (e.g. Tokyo/Sydney → Oracle Valparaíso, >25,000 km with no
  direct South-Pacific cable) need ~5.5 s to complete the cold TLS+TCP
  handshake; aborting at 3 s destroyed the socket before the handshake finished,
  so every round failed. Widening only the first warmup lets the connection pool
  warm once with a generous budget, after which all timed samples still use the
  tight 3000 ms timeout — so reported latencies stay accurate (a real warm RTT,
  not the cold-connect time).

  Pool jobs stop warming after the first completed and drained response. Four
  timed attempts and the minimum of three plausible successes remain unchanged;
  the self-cell and serial near-cell passes retain their full warmup sequences.
  A failed first warmup still gets a second attempt, so an unreachable target
  retains the 7000 + 3000 ms budget. Reducing the cold-connect ceiling would
  reintroduce the observed Valparaíso failure; reducing the regular ceiling
  could reject an observed ~2200 ms reconnect. Neither is reduced here.

  Regions marked `probe_disabled` are omitted from server-side results and
  failure-rate denominators. They remain available to the browser. Recovery
  requires checking the endpoint separately and removing the flag; they are no
  longer automatically rechecked every round. Compare failure rates on the same
  set of enabled cells when assessing a rollout.

  The Lambda wrapper disables optional post-measurement DNS/SYN/TLS diagnostics
  by default; set `PROBE_REACHABILITY_DIAGNOSTICS=1` while investigating a route.
  Set it on the deployed function separately: `lambda/deploy.sh` replaces the
  environment with the required origin/auth variables, restoring the default.
  Failure detection, mainland/Hong Kong counters, egress-IP checks, CPU/event-loop
  telemetry and the snapshot are retained. Other callers keep the previous
  diagnostic default. Round logs now separate `measurementMs` and
  `diagnosticsMs` (the latter also includes the final egress-IP check).

  A browser page-load budget (fast, cheap on battery/data) and a serverless
  probe round (thorough, bounded GB-seconds) want different values, so these
  stay with each caller rather than in the shared core.
- **Self-cell and near cells measured serially, off the fan-out (server only)**
  — the self-cell (origin's own region) is pulled out of the concurrent pool
  entirely and measured alone after it drains; every other near cell (pooled
  latency under a threshold, OR in the same country as the origin) is then
  re-measured serially too, keeping `min(pool, serial)`. On a small (~0.28 vCPU)
  Lambda the 12-way fan-out intermittently exhausts the CFS CPU quota and parks
  the whole process for tens of ms; `performance.now()` elapsed absorbs that wait
  even on a warm socket (confirmed by a spin probe: 4–5× wall/CPU inflation).
  That park adds a roughly fixed offset, so it barely dents far cells (150 ms+)
  but inflates near cells (true 3–30 ms) by 2–6×. Measuring them alone on a quiet
  loop restores the true value; the min-only update is monotonic (a serial
  reading can only lower a value). The candidate gate deliberately includes a
  geographic prior (same country) as well as the pooled-latency threshold:
  parking can inflate a truly-near cell's pooled value ABOVE the threshold, and
  gating purely on that contaminated value would wrongly exclude it from the very
  pass meant to correct it — a regression that once silently reappeared. A short
  settle gap precedes the serial passes so the pool's socket-teardown/GC tail
  doesn't park the first serial samples. It is deliberately a POST-pass, not a
  pre-pass: a pre-pass was reverted because the first outbound call also pays the
  invocation's startup JIT/network-path-init cost. Near cells are therefore
  measured differently from far cells — the diagonal and same-metro cells are
  already flagged "on-net" (non-comparable) in the `/health` UI.


## Rationale

This split follows a cross-model design review (see the design discussion in
the PR history): keep the **methodology** consistent (one cache-buster, one set
of statistics, one artifact-floor concept) while keeping the **transport** and
the **tuning parameters** separate, because forcing identical transport or
identical aggregation across two physically different vantage points would add
complexity without making the numbers any more comparable.

### Health reliability

Each fresh origin–target result counts once. Missing origins and carried columns
add no attempts. First-pass successes equal final successes minus recoveries.
The 99.99% goal applies to final successes divided by observed attempts over
24 hours. A retry must pass the original three-of-four rule. Retry recovery
uses actual retries as its denominator. A missed round is a separate coverage
problem and must still be monitored.

After first-pass diagnostics, a failed path may receive one more measurement
after a two-second pause. Up to four workers start retries for up to 15 seconds,
subject to origin deadlines. Late failures remain failures. The status branch
keeps sparse retry events in retries.json for 24 hours. Each event records the
round timestamp, first error, recovery flag and final error.

Through 2026-12-21 01:30 UTC, probes with spare time also sample OVH Singapore
storage and Oracle Kulai compute endpoints. comparisons.json retains paired
first-pass results for seven days. Compare success and latency by origin and
verify regional routing before considering a change. Candidate data never
enters latency or success-rate calculations.

### Vendor endpoint consistency

Keep the endpoint service type consistent within each vendor. For KakaoCloud
kr-central-2, compare the Object Storage root with /cloudping-probe on the
same host until 2026-12-31 00:00 UTC. Both paths measure receipt of HTTP
headers, including 404 responses. DNS, TCP, TLS and HTTP checks after failures
describe a separate diagnostic request. They cannot prove where the original
request failed. Only KakaoCloud retries get a 5-second request timeout.
The initial cold connection budget remains 7 seconds.

The daily census also flags six consecutive failures per path and vendor
success below 99% after at least ten attempts. The tracking issue closes
after clear daily checks at least 24 hours apart with no intervening alert.

### Regional retry selection and fleet recovery

The KakaoCloud path trial ended December 31, 2026. All 1,665 paired
observations agreed, including 185 failures with TCP timeouts on follow-up.
The 5-second KakaoCloud retry trial ended with no recoveries in the last
113 retries. The normal 3-second budget applies again.

After a failed KakaoCloud, KT Cloud or DigitalOcean ams3 measurement, check
up to four current IPv4 answers in parallel within the retry pass. Only if
some connect and others fail, retry on the first responding address in DNS
order. Keep the original URL, TLS hostname verification and three-of-four
sample threshold. Discard the selection after the round. The optional fifth
retry event field records address counts and selection, never IPs. See the
Probe workflow summary for the rolling recovery counts.

Confirmed fleet events require two adjacent rounds with at least the prior
observed fleet size and 90% successful responses from that fleet. Missing
samples, stale columns and failures in control fleets cannot by themselves
establish recovery.
