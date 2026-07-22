# Data Search Stabilization Design

## Status

Approved direction: plan A, staged stabilization. This document is the contract for
implementation. It applies only to confirmed findings from the 2026-07-22 audit.
No production database or paid API call is required for acceptance.

## Goals

1. Make crawling, extraction, search expansion, and budget accounting correct under
   concurrent pipeline execution and cancellation.
2. Make the dashboard and paid search/chat endpoints safe to expose intentionally.
3. Replace queue and graph representations that cannot express ownership, leases, or
   retry state with additive, migration-safe structures.
4. Remove known hot-path database work and establish regression tests for each fixed
   failure mode.

## Non-Goals

- Rewriting the crawler, dashboard, or database from scratch.
- Changing existing entity identifiers, URL hashes, extracted records, or user-tuned
  taxonomy rows.
- Calling paid providers during automated tests.
- Treating an internal HTTP tunnel as an authorization boundary.

## Compatibility Contract

- Existing SQLite files migrate in place through additive, idempotent migrations. A
  migration is run in a transaction where SQLite permits it; each migration records
  completion in a schema migration table. Migration code is tested against a copy of
  an old-schema fixture and is safe to re-run.
- Local dashboard use remains unauthenticated when listening only on loopback. Binding
  to a non-loopback address requires a nonempty `ADMIN_TOKEN`, unless an explicit,
  prominently named insecure-development override is set.
- Existing completed queue rows and `llm_spend` rows remain readable. Pending work is
  preserved; expired legacy `fetching` work becomes retryable rather than discarded.
- Public crawling becomes the default. Crawling private, loopback, link-local, or
  otherwise reserved network addresses requires an explicit local-only opt-in. This is
  a deliberate security behavior change, not an implicit compatibility mode.
- Every lifecycle owner closes its database and releases its usage scope in `finally`.

## Alternatives Considered

### A. Staged stabilization (selected)

Fix correctness and exposure boundaries first, then migrate queue/graph structures,
then split modules and calibrate retrieval. Each change has a narrow regression test
and can be committed independently.

### B. One pipeline rewrite

Replace all four lines with one general job engine and redesign the database in a
single migration. This would be cleaner in isolation but risks existing resumability,
real databases, and operational recovery at the same time.

### C. Tests and local patches only

Fast but leaves the global budget sink, non-atomic queues, and implicit full graph
rebuilds in place. It does not meet the audit objective.

## P0: Correctness, Cost, and Exposure

### 1. Scoped usage accounting

`src/llm/usage.ts` currently has one mutable process-global spend sink and one mutable
search-call sink. `runFocusCrawl` and `runExtract` both install and uninstall them;
in parallel mode one job can replace or clear the other job's ledger. The pipeline's
own ledger is not installed. This can lose spend events and let a budget be exceeded.

Use `AsyncLocalStorage` to carry an explicit `UsageSink` through an asynchronous run.
`BudgetLedger` supplies the sink but does not own global process state. `runPipeline`
creates one ledger scope that covers all children; standalone commands create one
scope each. Nested scopes restore their parent automatically. Usage records include
provider and kind, so Serper and Tavily calls are no longer stored as a misleading
shared `serper` counter.

Acceptance tests:

- Two overlapping scoped ledgers record only their own synthetic LLM and search events.
- A nested scope restores its parent after both normal completion and rejection.
- Parallel pipeline accounting records all events and its budget check observes them.
- A failed crawl/extract still closes its database and leaves no installed sink.

### 2. Cancellation that stops work before cleanup

The current `withTimeout(Promise.race(...))` marks a row skipped while the original
fetch/classify/extract promise can still write state. The stall watchdog can close the
database while worker promises are alive.

Introduce an abort-aware operation boundary. A row owns an `AbortController`; timeout
aborts its signal and then awaits the operation's settlement. Pass the signal to HTTP
fetching, response reads, robots requests, classifier requests, and render contexts.
For work that cannot be interrupted (native embedding), wait for it before cleanup;
do not claim it was cancelled. A watchdog requests abort for all active rows, then
awaits workers before metrics are saved and the database is closed.

Acceptance tests:

- Timeout aborts a controllable fetch and causes no late page/label/frontier writes.
- A worker that settles after cancellation cannot use a closed database.
- Watchdog shutdown waits for all workers and persists exactly one run result.

### 3. Provider selection and durable retry

Both pipeline modes and the standalone command currently gate search expansion on
`SERPER_API_KEY`, so a Tavily-only configuration does no work. Tavily also loops on
HTTP 429 without delay or a retry bound. Search failures are permanently marked
`skipped`, including transient errors.

Create `hasSearchCredentials(settings)` and use it at every entry point. Give both
retrievers a bounded exponential-backoff policy with abort support. The durable queue
state described in P1 is introduced with the provider fix so retryable failures return
to scheduled work rather than being silently lost.

Acceptance tests:

- Tavily-only settings start expansion; missing selected-provider credentials fail
  before any queue mutation.
- Repeated 429 responses wait and terminate at the configured attempt limit.
- A transient search failure is claimable again after its scheduled retry time.

### 4. Network egress and renderer limits

Seeds, search results, outlinks, redirects, and Playwright subresources can target
loopback or private addresses. With the configured SOCKS endpoint on the host, this is
an SSRF path to container, host, or cloud metadata services. Static fetches cap bytes,
but rendered DOM and full-page screenshots are unbounded.

Add a single `CrawlUrlPolicy` at every ingress and after every redirect. It permits
only `http` and `https`, rejects credentials and private/special-use literals, resolves
hostnames and rejects private/special-use answers, and uses a short DNS cache. The
policy is also enforced at the SOCKS/proxy deployment boundary; local pre-resolution
alone cannot prevent remote-DNS rebinding. Playwright uses request routing to apply
the same rule to navigation and subresources. Add maximum rendered HTML bytes,
viewport/full-page image dimensions, and screenshot bytes; over-limit render results
are skipped with a stable reason. An explicit `CRAWL_ALLOW_PRIVATE_NETWORK` opt-in is
accepted only on loopback development deployments.

Acceptance tests:

- URL policy rejects non-HTTP URLs, localhost, IPv4/IPv6 private and link-local
  literals, metadata ranges, and DNS answers in those ranges.
- It accepts ordinary public HTTP(S) URLs and rejects a redirect to a private target.
- Candidate/frontier insertion rejects invalid schemes before persistence.
- Render interception blocks a private subresource and size limits avoid storing a
  screenshot or raw HTML above configured caps.

### 5. Server authorization and untrusted rendering

`0.0.0.0` is the default host, `ADMIN_TOKEN` defaults to empty, and expensive search
and chat endpoints have neither authorization nor rate limiting. The dashboard emits
database URLs into HTML with `href` escaping but no scheme validation. Search/chat
return raw upstream error text in several paths.

At server startup validate the host/token combination. Use a timing-safe bearer-token
comparison. Protect all endpoints that invoke LLMs, external search, indexing, or
large exports; retain loopback-only zero-config development behavior. Add a bounded
in-memory per-client token bucket and request concurrency cap. Bound query, message,
history, page-size, snapshot recent, and cache cardinality. Extract `safeHttpHref` as a
testable utility and render non-HTTP URLs as text. Return stable public errors while
logging diagnostic detail server-side. Mark retrieved records as untrusted data in LLM
context and delimit them so their instructions cannot change the system task.

Acceptance tests:

- Non-loopback startup without a token fails; loopback without a token remains valid.
- Costly endpoints return 401/429 as appropriate and do not call an LLM when denied.
- Unsafe URLs never appear as active links; normal HTTPS links still render.
- Overlong chat/history/query input is rejected before retrieval or provider calls.
- Client responses do not include synthetic upstream paths, SQL, or error messages.

### 6. Distributed training evaluation

`training/evaluation.py` gathers predictions only from the local process. In
multi-process training, checkpoint selection therefore uses one shard's metrics.

Allow evaluation to receive an accelerator or a minimal gather callback. Gather logits
and target tensors with `gather_for_metrics` before computing aggregate metrics. Keep
single-device `evaluate_run` behavior unchanged.

Acceptance tests:

- A fake two-rank gather changes a local-incomplete result to the expected global
  metric.
- Existing single-device metric tests remain unchanged.

## P1: Durable Data and Hot Paths

### 1. Leased queues

Replace `pending/done/skipped` and `pending/enqueued/rejected` queue models with
`pending/processing/done/failed` plus `attempt_count`, `next_attempt_at`,
`lease_owner`, `lease_until`, `last_error`, and completion timestamps. Claim with one
SQLite `UPDATE ... RETURNING` transaction. Only the owner of a valid lease can
acknowledge it. Expired leases become pending with backoff; terminal failure is visible
and manually retryable. Candidate scoring gets the same model.

### 2. Explicit schema phases

Split the current `applySchema` behavior into connection configuration, migration,
seed, derived backfill, and graph synchronization. Command startup selects needed
write phases once. `queueStats` and read/report paths use a query-only connection and
never issue DDL, seed data, derived updates, or full edge rebuilds. A missing schema
produces an actionable error instead of pretending a read operation is read-only.

### 3. Source-aware graph assertions

The current `edges` primary key excludes source. An extract edge can mask a backfill
edge, and an instance whose entity/domain changes retains obsolete edges. Introduce
`edge_assertions` with a source-aware composite key and `first_seen/last_seen`.
`edges` becomes a refreshed materialized projection for existing graph readers. A
producer replaces only its own assertions; the projection remains compatible with
existing queries. Migrate old `edges` into assertions using their recorded source.

### 4. Dashboard query batching

Replace per-row `githubGet`, `protocolGet`, and `domainSummaryGet` calls with chunked
bulk loaders returning maps keyed by canonical name/domain. Ensure summary tables once
at startup/migration, not from every read getter. Preserve page DTOs and response
shape.

### 5. Run and external-usage records

Migrate the ad-hoc `pipeline_runs(started_at)` table to a run record with an id,
mode, started/finished timestamps, status, error summary, and counters. Add a generic
external usage record with provider, operation, units, and cost, while keeping legacy
`llm_spend` data queryable through compatibility views or explicit migration.

Acceptance tests for P1:

- Two database connections cannot claim the same queue item; a dead worker lease is
  recovered once and retains its attempt history.
- Old schema fixture migrates without losing queue, spend, edge, or run information.
- Editing an instance's entity/domain removes its old graph relationship while leaving
  unrelated source assertions intact.
- A 200-row dashboard page has a bounded number of query preparations/executions and
  matches the previous response data.
- Repeated `queueStats` reads do not write or invoke graph rebuilding.

## P2: Maintainability, Dependency Health, and Quality Signals

1. Split `server.ts`, dashboard data/page generation, extraction registry, and pipeline
   orchestration by boundary: HTTP validation/auth, search/chat, dashboard query DTOs,
   lifecycle coordination, and persistence adapters.
2. Upgrade Vitest/Vite to a patched supported major after compatibility tests. Current
   audit reports a critical Vitest UI file-read/execute advisory and Vite/esbuild
   advisories. Keep `@huggingface/transformers` under a documented local-model/trusted
   artifact policy until its upstream dependency chain has a fix.
3. Add an offline golden-query corpus from fixture data. Measure retrieval recall and
   ordering before changing vector baseline or score-ratio thresholds. Validate and
   skip corrupt or inconsistent vector dimensions instead of silently mixing them.
4. Make taxonomy ownership explicit: code seed changes do not silently overwrite
   user overrides. Store overrides separately and version code-owned seed data.
5. Add lint/format/type/test CI gates and a small security regression suite. Add the
   local `others/.ssh` helper path to ignore rules after confirming it is not intended
   as a shared project artifact.

## Delivery Order

1. P0 network policy, cancellation, scoped accounting, provider retry, server boundary,
   safe link rendering, and distributed evaluation. Each is an independent commit with
   regression tests.
2. P1 migrations and queue/graph/run records, followed by query batching.
3. P2 module splits, dependency update, retrieval benchmark, and CI hygiene.

Each increment runs TypeScript tests, strict type checking, build, and relevant Python
tests. Migration tests use temporary databases only. Final verification also runs the
full suite in the remote project container, starts the dashboard against a temporary
database, and checks authenticated/unauthenticated HTTP behavior without using a paid
provider.

## Self-Review

- Scope is staged, with P0 limited to confirmed correctness and security failures.
- Migration behavior is additive and preserves existing data; no destructive reset is
  permitted.
- Compatibility is explicit for loopback development, legacy records, and local-only
  private crawling.
- Every asynchronous, external, or concurrent behavior has a failure-oriented test.
- P2 dependency work does not claim to solve upstream vulnerabilities without a
  published fix.
