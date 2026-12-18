# Phase 1 audit, Phase 2 conversion domain, Phase 3 provider boundary — implementation report

Date: 18 December 2026. Branch: `freebuff/multi-asset-foundation`. Base commit: `9b99883` (Phase 1
foundation). The work in this report is committed locally (see final hand-off for the commit hash); nothing
was pushed, and `main` was not touched.

## 1. Phase 1 audit — issues found and fixed

| # | Issue found | Fix | Test evidence |
|---|---|---|---|
| 1 | `journalPostingsFor(entryId)` returned postings from any organization | Signature now requires `orgId`; query filters on entry id and org id | `asset-accounting.test.ts` › organization isolation: another tenant's postings read is empty |
| 2 | Two concurrent reversals with different references could race past the `already` check and produce a raw unique-index error | Reversal target advisory lock (`asset-journal-reversal|org|entry`) in the sorted lock order; original existence/org/kind/already-reversed checks run under the lock; direct reversal of a reversal refused in `postJournalEntry` | `asset-concurrency.postgres.test.ts` › two concurrent reversals: exactly one succeeds, the other gets `already reversed`, one reversal entry |
| 3 | Reconciliation read four queries on separate snapshots (could see a concurrent posting mid-flight and report false findings) | `reconcileAssetJournal` runs in one `repeatable read` transaction; orphan-key parsing no longer splits owner ids on `|` | All reconciliation assertions; asset tests pass |
| 4 | Database allowed a raw posting whose `org_id` differed from its entry or account (service checked only) | Migration `0020_phase1_integrity.sql`: unique `(id, org_id)` on entries and accounts; composite FKs `journal_postings(entry_id, org_id) → journal_entries(id, org_id)` and `journal_postings(account_id, org_id) → ledger_accounts(id, org_id)` | `asset-accounting.test.ts` › raw cross-tenant posting refused with FK error |
| 5 | Per-entry balance was only a service invariant; raw SQL could commit an unbalanced entry | Migration `0020`: deferred constraint trigger `journal_postings_balanced` checks every `(entry_id, asset_id)` sum at commit; `reconcileAssetJournal` remains an independent check | `asset-accounting.test.ts` › raw unbalanced entry refused at commit and not stored |
| 6 | `ledger_accounts_owner_complete` allowed a liability account with no owner fields | Migration `0020`: tightened check requires owner fields exactly when `type = 'liability'`; Drizzle schema check updated | Migration upgrade check passes; existing asset tests pass |
| 7 | Minor: `assertAsset` had a dead branch; balance reads did not validate owner kind/asset; asset-filtered journal listing applied `limit` before de-duplication | Simplified `assertAsset`; `assetBalancesFor`/`assetBalanceOf` validate filters; asset-filtered entries use an `inArray` subquery | Asset tests pass |
| 8 | Documentation claimed per-entry balance was not database-enforced and did not mention 0020/scoping | Updated `docs/ACCOUNTING_INVARIANTS.md`, `docs/MULTI_ASSET_ARCHITECTURE.md`, `docs/MULTI_ASSET_IMPLEMENTATION_REPORT.md` | Docs match code and migration |

## 2. Phase 2 — provider-neutral conversion domain

Added:

- `lib/conversion/types.ts` — states, provider contract, results, receipt/error types.
- `lib/conversion/validation.ts` — exact integer quote validation and fingerprint.
- `lib/conversion/mock-provider.ts` — deterministic simulator with fixed exact pairs, injectable clock and
  failure scenarios (refusal, timeout, lost response, pending/confirming, changed quote, fee too high,
  slippage outside, partial result, reversal, unknown status).
- `lib/conversion/registry.ts` — provider registry (`mock` by default; unknown ids refused).
- `lib/conversion/service.ts` — quote request, authorization bounds/scope, reservation, execution, read-back,
  settlement, failure release, reversal, signed conversion receipts, org-scoped reads.
- `lib/conversion/index.ts` — exports.
- `drizzle/0021_conversion_domain.sql` — `conversion_quotes` (immutable), `conversions` (state machine),
  `conversion_events` (append-only), RLS policies, amount/state checks.
- `tests/conversion-validation.test.ts`, `tests/conversion.test.ts`,
  `tests/conversion-concurrency.postgres.test.ts`.
- `docs/CONVERSION_ARCHITECTURE.md` — architecture, state machine, journal mapping, limits.
- `package.json`: `test:concurrency` now also runs `tests/conversion-concurrency.postgres.test.ts`.

Key guarantees verified by tests:

- Quote validation is exact integer arithmetic: fee in source asset, output equals
  `floor((from - fee) * rateNumerator / rateDenominator)`, minimum output and slippage bounds checked,
  expired/wrong-network/wrong-pair/unknown-asset quotes refused.
- Authorization enforces owner/asset scope, max source, max fee, minimum destination, max slippage, quote
  fingerprint and expiry; expired/changed quotes refused.
- Source funds are reserved in the asset journal before provider execution; reservation and execution are
  idempotent and serialised by a conversion advisory lock.
- Only an explicit settled result with a received amount at or above the protected minimum credits the
  destination, once, with a balanced double-entry settlement entry and a signed conversion receipt.
- Failure handling: rejected/failed returns reserved funds; timeout/lost response parks in `IN_DOUBT` with
  reservation kept; read-back resolves; pending/confirming never credits destination; stale out-of-order
  results never downgrade terminal states; mismatched provider reference, incomplete result, fee above
  authorization and slippage outside tolerance park in `REVIEW_REQUIRED` without crediting destination;
  settlement reversal reverses the journal entry and releases restored funds, or parks for review when the
  destination balance was spent.
- Real PostgreSQL concurrency tests: concurrent reservations reserve once and post one entry; concurrent
  executions credit destination once and post one settlement entry.

## 3. Phase 3 — first fiat/stablecoin provider evaluation and adapter boundary

- Evaluation in `docs/PROVIDER_EVALUATION.md`: Flutterwave selected as first candidate over Yellow Card based
  on documented conversion/workflow separation and Solana/Base USDC network listing; onboarding/credentials
  remain gated; fees/settlement guarantees not publicly verified; legal/compliance review still required.
- Added `lib/conversion/flutterwave-provider.ts`: explicit env config, live-mode approval gate, explicit
  candidate pair allow-list (`fiat:NGN ↔ stablecoin:USDC:solana`), fail-closed status mapping, injected wire
  transport boundary; no guessed endpoints or auth flow.
- Registered `flutterwave` in the conversion provider registry; without an approved wire transport it refuses
  with `PROVIDER_NOT_CONFIGURED` and never falls back to the mock provider.
- Added `tests/flutterwave-provider.test.ts` (config/gates/mapping with fake transport) and
  `tests/flutterwave-conversion.test.ts` (offline service + journal integration with fixture payloads).
- **Not done / blocked:** no live Flutterwave sandbox run. There are no credentials, approved account,
  verified endpoint/auth contract or partnership approval in this environment. The Phase 3 requirement of a
  complete sandbox-tested vertical slice is **not met**; the delivered slice is contract-tested offline only,
  and receipts/records label it as sandbox adapter boundary, not live verified. No live conversion, custody,
  deposit or withdrawal exists.

## 3b. Recheck after the first push to main (18 December 2026)

The recheck of Phase 1–3 found and fixed four conversion issues:

1. `executeConversion` moved a conversion to `SUBMITTED` before resolving the provider and checking its
   `execute` capability. An unconfigured provider or missing capability could leave the conversion stuck in
   `SUBMITTED` with funds reserved. Both are now checked inside the locked transaction before the state
   change; a failure leaves the conversion `RESERVED`.
2. A provider exception that carried a `ConversionError` was treated as a refusal and released reserved funds,
   even if the exception happened after dispatch. Only clear preflight errors release; every other exception
   is treated as an unknown outcome (`IN_DOUBT`, reservation kept).
3. A settled result without an actual fee or a provider reference was accepted (missing fee was guessed from
   the quote). Both are now required; otherwise the conversion parks `REVIEW_REQUIRED` with
   `INCOMPLETE_PROVIDER_RESULT` and nothing is credited.
4. A changed provider reference was refused only at settlement; a pending/confirming result could overwrite the
   bound reference. Any result carrying a different reference now parks `REVIEW_REQUIRED`
   (`PROVIDER_REF_MISMATCH`). Also, `FLUTTERWAVE_ENV` must be exactly `sandbox` or `live`, the Flutterwave
   adapter checks the declared pair before execution, and `expectedToAtomic` rejects non-positive rates or
   invalid fee/source amounts.

Verification of the recheck: `npm run lint` exit 0; 4 conversion files, 21/21 tests passed; asset and
concurrency tests re-run (below).

## 4. Verification

Environment: PostgreSQL 16.16 on `127.0.0.1:5433` (rootless unpack), `kept_test` database, `DB_POOL_MAX=8`,
Node 20.x, Ubuntu 24.04. No PostgreSQL 18, no provider credentials.

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run lint` | pass, exit 0 |
| Asset + conversion + Flutterwave targeted tests | `npx vitest run tests/asset-registry.test.ts tests/asset-accounting.test.ts tests/asset-concurrency.postgres.test.ts tests/conversion-validation.test.ts tests/conversion.test.ts tests/conversion-concurrency.postgres.test.ts tests/flutterwave-provider.test.ts tests/flutterwave-conversion.test.ts` | pass — 8 files, 46/46 tests |
| Migration upgrade check | `DATABASE_URL=… node scripts/migration-upgrade-check.mjs` | pass, exit 0 — additive 0000→0021; legacy records unchanged; 0020 constraints/trigger and 0021 tables/triggers/RLS present |
| Full suite | all 55 test files in three disjoint groups, then the two env-gated files separately | pass — Group A: 16 files / 281 tests; Group B: 14 files / 288 tests; Group C: 20 files / 201 tests (2 env-gated files skipped there); env-gated files: 2 files / 16 tests. Total 55 files, 800 tests passed, no failures |
| Concurrency script | `REAL_DATABASE_URL=… npm run test:concurrency` | pass — 3 files, 14/14 tests (payments concurrency, asset concurrency, conversion concurrency) |
| Production build | `NODE_OPTIONS=--max-old-space-size=2048 NEXT_TELEMETRY_DISABLED=1 npm run build` | pass, exit 0 |
| SDK build | `npm run sdk:build` | pass, exit 0 (`sdk/dist/index.js` and types built) |

### Failures and gaps seen during this work

- Earlier Phase 1 full-suite attempts were interrupted by a runner restart.
- On the first final Group B run, one Phase 1 test failed because it asserted the legacy `ledger` and
  `accounts` tables had zero rows, which depended on file order after other suites used those tables. The
  test now records the counts before the asset scenario and asserts they are unchanged; the re-run passed.
- A targeted first run of the Flutterwave tests failed on an error-message regex (the error used its
description as the message and carried the code in `error.code`); the test was corrected to match the
  message text and the re-run passed.
- No live provider/sandbox call was made; Flutterwave transport is injected and tests use fixtures.
- PostgreSQL 18 was not available here.
- No UI or HTTP API was added for conversion.

## 5. Limits and next milestone

Implemented: Phase 1 audit fixes, provider-neutral conversion domain with deterministic mock provider,
Flutterwave adapter boundary with safety gates and offline contract tests.

Not implemented / blocked:

- Live Flutterwave (or Yellow Card) sandbox integration and wire transport; requires credentials, approved
  account, verified API contract, webhook signature verification and legal/compliance review.
- Operator workflow/endpoints for `REVIEW_REQUIRED`, `IN_DOUBT` resolution beyond automated read-back.
- HTTP API/SDK/MCP/UI exposure for conversions.
- Multi-provider routing, partial fills, mark-to-market valuation.

Next milestone: obtain approved Flutterwave sandbox access and legal review, implement the verified HTTP
transport and webhook verification behind `FlutterwaveTransport`, run sandbox acceptance tests, and only then
consider live conversion. Phase 4 remains asset-aware agent treasury.
