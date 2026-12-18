# Multi-asset financial foundation — implementation report

Milestone: **Envelope Multi-Asset Financial Foundation** (Phase 1 of the agentic-finance roadmap).
Date: 18 December 2026. Branch: `freebuff/multi-asset-foundation`.

**Status in one sentence:** the additive asset registry, asset-specific accounts, exact arithmetic,
immutable double-entry journal, reconciliation and tests are implemented and verified on PostgreSQL 16;
no provider conversion or live financial integration is claimed or added.

**Later work:** the Phase 1 audit fixes (migration `0020`, tenant-composite foreign keys, deferred per-entry
balance trigger, reversal race fix, scoped posting reads), Phase 2 conversion domain and Phase 3 provider
evaluation/adapter boundary are recorded in `docs/PHASE_1_3_IMPLEMENTATION_REPORT.md`.

---

## A. Repository assessment

### Branches inspected

| Ref | Commit | Contents |
|---|---|---|
| `origin/main` | `7c8290a` | Original PayPal implementation; the November 21 restoration commit returned main to this state. |
| `freebuff/milestone-4.6c-membership-integrity` | `bb45e6f` | Newer milestone work: provider-neutral rails, multi-rail accounting, settlement fencing, organization identity, tenant isolation/RLS, membership administration. |
| `freebuff/concordium-integration` | `5e20142` | `milestone-4.6c` plus Concordium agent identity / x402 evidence (migrations 0018) and the Remotion launch-film project. |
| other `freebuff/milestone-*` branches | older commits | Ancestors of `bb45e6f`, preserved untouched. |

### Baseline selected

`freebuff/concordium-integration` at `5e20142` was selected as the most complete verified baseline: it
contains all of `milestone-4.6c` and the Concordium additions, and it was the current working branch at the
start of this task. A new implementation branch, `freebuff/multi-asset-foundation`, was created from it.
No branch was merged, reset, rebased, deleted or rewritten. `main` was not touched.

### Baseline problems found and handled

1. **Typecheck regression from the film/skills addition.** `npm run lint` (`tsc --noEmit`) failed because
   the root `tsconfig.json` included `video/` and the installed skill packs under `agent/`, which import
   `remotion` (not installed at the repository root) and contain sample `.tsx` files. Fix: exclude `video`,
   `agent` and `.agents` in `tsconfig.json`. The Next.js app, `lib/`, `sdk/`, `scripts/` and `tests/` are
   still fully typechecked. After the fix, `npm run lint` exits 0.
2. **No PostgreSQL in the VM.** The baseline test run without `TEST_DATABASE_URL` ran only pure tests
   (285 passed, 274 skipped) — not a full run. PostgreSQL 16.16 was unpacked rootless into `/tmp/pgroot`
   and run on `127.0.0.1:5433`, and the full suite was run against it.
3. **Order-dependent baseline failure.** Running the whole suite with `REAL_DATABASE_URL` set produced
   753 passed / 1 failed: `tests/concurrency.postgres.test.ts` › "the same provider event eight times at
   once is applied once and changes nothing twice" expected 1 `paypal_events` row but found 4. Run alone,
   the same file passed 8/8. Cause: the concurrency suite's `beforeEach` truncated most tables but not
   `paypal_events`/`paypal_calls`, so events left by earlier suites in the same process made its global
   count wrong. Fix: add both tables to that `beforeEach` truncate list. This is a test-isolation fix; no
   production code changed for it, and no test was deleted or weakened.

### Architectural truth inventory

| Capability | Existing implementation | Tested? | Actual limitations | Next action |
|---|---|---|---|---|
| Agent identity | Ed25519 keys, agent accounts/passports (`lib/envelope/core.ts`, `lib/gateway/bank.ts`); Concordium CIS-8004 identities | Yes — existing suites, `concordium-*` tests, gateway tests | No key rotation/recovery | Keep; add key rotation later |
| Delegated authority | Signed envelope chains, attenuation via `narrowingViolations`, revocation | Yes — `envelope-core`, `narrowing`, `attacks` | None found in this audit; revocation is owner/ancestor controlled | Preserve |
| Spending policies | Caps (`limit`, `perPayment`, payees, purposes, expiry, `approveOver`), aggregate ancestor budgets, account caps/freeze, card limits | Yes — gateway/attacks/invariants tests | No envelope daily/weekly/monthly windows, category, geography or multi-party policy engine | Keep; policy engine is a later milestone |
| Multi-currency accounting | **New:** 12-asset canonical registry, per-owner asset balances, immutable double-entry journal, reconciliation (`lib/assets/`, `lib/accounting/journal.ts`, migration 0019). Existing: USD-only `ledger` + `position_entries` | Yes — new asset tests (20 + 3 concurrency) on PostgreSQL 16; existing accounting tests | New asset journal is **not wired** to existing payment rails, receipts, UI or provider positions; no valuation/FX; existing USD ledger remains single-entry | Phase 2: conversion domain + posting adapter |
| Agent treasury | Accounts with hold mode, transfers, cards (signed merchant permissions), freeze, withdrawals, receipts | Yes — `bank`, `cards`, `accounts-promises`, concurrency | USD/PayPal-shaped; not multi-asset; cards are not network cards | Bridge asset balances into treasury in Phase 4 |
| Stablecoin conversion | None | — | No quote engine, execution, state machine or provider adapter | Phase 2 (mock), Phase 3 (provider) |
| Fiat integration | PayPal adapter (simulated + sandbox modes) behind rail capabilities | Simulator: suites. Sandbox: historical evidence in `docs/evidence/`; **not rerun** this session (no credentials) | USD only; no NGN/EUR/GBP/etc. fiat integration; no live credentials | Evaluate Yellow Card / Flutterwave (below) |
| Blockchain transfers | Concordium x402 evidence + agent identity tables (0018); no general on-chain transfer rail | Concordium unit tests; no live chain run this session | Not connected to the asset journal; no wallet custody | Keep separate until an approved partner ensures custody/controls |
| Agent-to-agent transfers | Envelopes, promises, signed acceptance, book transfers between accounts | Yes — existing suites + real-Postgres concurrency | Uses USD `ledger`; not multi-asset | Extend on asset journal in Phase 4/5 |
| Financial reconciliation | USD: reserves vs provider balance, statement match, position reconciliation, disputes. **New:** `reconcileAssetJournal` | Yes — `books`, `accounting`, `position-verification`, new journal tests | Provider reconciliation is USD/PayPal and was not rerun against sandbox; asset journal reconcile is internal only (no provider positions yet) | Add provider-side asset reconciliation with first provider |
| Human approvals | Owner `approveOver` threshold; signatures verify; over-threshold waits for owner | Yes — `approval` tests | Single approver; no multi-party | Later policy milestone |
| Organization security | OIDC auth, users, organizations, memberships, roles, invitations, org selection, tenant context, RLS | Yes — identity/membership/tenant tests; targeted RLS suite passed; full suite result below | RLS request-role grants are operator-provisioned; new asset tables need the same grant | Documented; operator step |
| SDK and MCP | `sdk/` HTTP client, verification helpers, `scripts/mcp.ts` read-oriented tools | Yes — `sdk.test.ts`, `mcp.test.ts`; `sdk:build` | No asset/conversion methods (correct: no provider capability exists yet) | Add only when the gateway exposes real capability |
| Key management | Gateway signing key sealed with env secret (`lib/keystore.ts`); owner key in browser local storage | Existing tests | No KMS/HSM, passkeys, rotation, recovery, key versions in receipts | Production blocker; later milestone |

Testing history note: the November 17 report records 486 passing tests and November 27 PostgreSQL 16/18
GitHub checks. Those are historical signals. This session reran the current suite on PostgreSQL 16.16 only
(no PostgreSQL 18 server was available in this VM), and no PayPal sandbox credentials were present.

---

## B. Architecture assessment

### Reused (not rebuilt)

- Ed25519 authority, attenuation, aggregate budget enforcement under the root lock, settlement leases and
  fencing, receipts v1/v2 verification — untouched.
- Provider-neutral rail boundary (`lib/rails/`) and multi-rail accounting (`position_entries` etc.) — untouched.
- Organization tenancy, RLS policy pattern, migration discipline, `UserFacingError`, existing test harness.

### Weakness corrected by this milestone

- The existing `ledger` is single-entry and currency-tagged only by string; `accounts.balance_minor` is one
  integer per account; there was no canonical asset identity, no per-asset accounts, no journal that balances
  per asset, and no DB-level immutability. An asset with 0, 6 or 9 decimals could not be represented safely,
  and two assets could not be reconciled independently.

### Decisions

1. **Additive layer, not an in-place rewrite.** New tables (`assets`, `ledger_accounts`, `asset_balances`,
   `journal_entries`, `journal_postings`) and services; no existing column/table changed. Keeps PayPal/USD
   behaviour, historical rows and signed receipts intact.
2. **Code registry is the source of truth.** The `assets` rows are seeded in migration 0019 and checked
   field-for-field against `lib/assets/registry.ts`, so a seed/code drift fails a test.
3. **Full identity, CAIP conventions.** Fiat = `iso4217:`, native = CAIP-2, tokens = CAIP-19; internal ids
   include the network. A bare ticker resolves to nothing.
4. **Exact `bigint` atomic arithmetic, decimal strings at edges; `numeric(78,0)` in the database.** No JS
   floats anywhere in money.
5. **Double-entry sign convention** (debit positive, credit negative), one asset per ledger account enforced
   by a composite foreign key; per-entry per-asset balance enforced in the posting service and re-checked by
   reconciliation.
6. **Immutability in the database** (triggers) with corrections only through reversal entries; one reversal
   per entry via a partial unique index.
7. **Honest capability flags.** Only `fiat:USD` lists `paypal`; nothing is marked convertible, deposit-capable
   or withdrawal-capable without a supporting adapter. `RLUSD` omitted until its on-chain identity is verified.
8. **Advisory locks in fixed order + exact balance computation** so concurrent debits/reserves cannot
   overdraw and duplicates post once.

### New architecture

See `docs/MULTI_ASSET_ARCHITECTURE.md` (data model, chart of accounts, API, examples, concurrency,
compatibility), `docs/ASSET_MODEL.md` (identity, metadata, seed table) and `docs/ACCOUNTING_INVARIANTS.md`
(invariant → enforcement → test matrix, and what is not yet enforced).

---

## C. Research findings

Primary documentation surveyed for this milestone (official sources; documentation content as retrieved in
December 2026). This is desk research, not a legal opinion or a commercial agreement.

| Provider / protocol | Documented capability | Access requirements / gaps | Primary source |
|---|---|---|---|
| **Yellow Card** | NGN bank-transfer rails (receive/send); crypto deposits, external-wallet withdrawals, conversion to local fiat; NGN→USDT direct settlement; crypto-send reference lists USDC on ERC-20/Stellar and USDT on TRC-20. Not established that every coin/network combination works with NGN. | Sandbox keys follow approval and a signed agreement. Onboarding: intro call, pre-integration form, KYB documents, AML review, executed partnership agreement. No credentials held here. | docs.yellowcard.engineering/docs/africa, /docs/channels-api, /docs/accept-stablecoin-payments, /docs/direct-settlement, /reference/initiate-crypto-conversion, /docs/getting-started-api |
| **Flutterwave** | Stablecoin guide **separates** funding a stablecoin wallet by converting eligible fiat from transferring stablecoins to an external wallet; cross-stablecoin transfers (e.g. USDC→USDT) stated unsupported. Funding fiat shown: NGN (eligible conversion fiat also USD, GBP, EUR, GHS). Networks listed: Solana (USDT/USDC), Ethereum (USDT/USDC/RLUSD), Base (USDC), Polygon (USDT/USDC). | Requires API keys, a live production-approved F4B account, funds and IP allowlisting. Mock transfers are referenced; a stablecoin-specific sandbox flow is not clearly confirmed. | developer.flutterwave.com/docs/payout-outflow/stablecoins, /docs/testing |
| **Circle** | Developer-controlled (programmable) wallets, on-chain transfer API; CCTP for permissionless USDC burn-and-mint cross-chain transfer. Circle Mint APIs support fiat deposits/minting and USDC redemption/payouts but Circle Mint is for institutional customers; Digital Asset Accounts are permissioned. | Not established as a generally open developer on/off-ramp; API access requires entity authorization / contacting Circle. | developers.circle.com/wallets/dev-controlled, /api-reference/wallets/developer-controlled-wallets/create-developer-transaction-transfer, /cctp, /circle-mint, /digital-asset-accounts |
| **Crossmint** | Agentic wallets described as non-custodial, with delegated agent signers, on-chain spending/counterparty/time limits and revocation by the user; documents agents paying x402 and MPP endpoints. | A complete agent-wallet chain list was not verified; Base appears in the x402 example. Not a decision to integrate; wallet vs rail role still needs evaluation. | docs.crossmint.com/agents/wallets/overview, /agents/payment-methods/stablecoin-wallets/authorize-agent, /remove-agent-access, /agents/payment-flows/x402 |
| **Google AP2** | A mandate is a cryptographically verifiable credential of user intent/authorization (checkout or payment permission). AP2 documents a separate Payment Receipt with status and PSP/network confirmation identifiers. | A mandate alone is **not** proof of settlement. Compatibility layer is a later evaluation; Envelope's authority protocol is not replaced by AP2. | ap2-protocol.org/topics/core-concepts, /ap2/payment_mandate, github.com/google-agentic-commerce/AP2 |
| **x402 / MPP** | HTTP 402 payment flows. x402: server returns 402 with terms, client submits payment authorization, payment verified/settled, resource returned. MPP: challenge, payment credential and receipt; documented intents include one-time charges, streaming sessions, subscriptions. | No unrestricted auto-payment interceptor should be built; each payment must pass Envelope authority/policy. | docs.x402.org/introduction; mpp.dev/overview, /protocol |
| **CBN Nigeria circular PSP/DIR/PUB/CIR/001/004 (5 Nov 2026)** | Official PDF reachable. Covers custodial wallets, fiat/virtual-asset conversion and payment gateways as regulated activities requiring the applicable CBN licence/authorisation. Custodial-wallet controls include safeguarding, segregation, reconciliation, secure key management and recovery; client assets may not be used for the provider's own purposes. Gateways must show merchant due diligence/monitoring, approved settlement timing, refund/chargeback arrangements and conversion/settlement routes. Cross-border transfers involving approved instruments need express Bank approval; agent/distributor appointments may need prior approval; outsourcing does not transfer regulatory responsibility. | This repository does not provide the licences or a licensed partner. No public deposits, live custody, or live fiat/stablecoin conversion were added. Specialist legal review is required before any live activity; the summary here is not legal advice. | cbn.gov.ng/Out/2026/CCD/REGULATIONS%20FOR%20THE%20OPERATIONS%20OF%20NON-SECURITY%20VIRTUAL%20ASSETS%20IN%20NIGERIA.pdf |

### Competitive position (documented capabilities only)

- **Yellow Card / Flutterwave** are fiat/stablecoin access rails in African markets; they do not offer
  Envelope's signed attenuating authority or ancestor-aggregate budgets, and their commercial onboarding
  gates access.
- **Circle** supplies USDC infrastructure (wallets, transfers, CCTP, institutional Mint). It is an
  infrastructure partner candidate, not a controller of agent authority.
- **Crossmint** supplies non-custodial agent wallet infrastructure with signer limits and revocation — closer
  to wallet-level policy enforcement than to multi-provider accounting/authority orchestration.
- **AP2, x402, MPP** are protocols (mandates/credentials, machine payment flows), not custodians or payment
  processors; a mandate or credential is not settlement.
- **Envelope's differentiation to build on:** the authority chain that can be split but never widened,
  aggregate enforcement across ancestors, provider-neutral rail contracts, immutable asset journal and
  independently checkable evidence. No claim is made that Envelope has no competitors or that any competitor
  lacks capabilities not checked above.

### Consequences for this milestone

- Phase 1 stays provider-free: registry, accounts, journal, tests, docs.
- For Phase 3, Flutterwave's documented separation of conversion vs external payout matches this
  architecture; Yellow Card's approval-gated sandbox is a commercial dependency. Provider selection should
  wait for real access, and any live activity requires legal review (CBN circular above).
- Do not register RLUSD as tradable until its contract/network details are verified and a provider supports it.

---

## D. Implementation

### Files created

| File | Purpose |
|---|---|
| `lib/assets/registry.ts` | Canonical asset registry, validation, lookup, capability honesty, legacy currency map |
| `lib/assets/amount.ts` | Exact `bigint` atomic arithmetic, strict parsing/formatting, minor-unit bridge |
| `lib/assets/index.ts` | Public exports |
| `lib/accounting/journal.ts` | Chart of accounts, asset balances, double-entry posting engine, reversal, reconciliation |
| `drizzle/0019_multi_asset_foundation.sql` | Additive tables, constraints, immutability triggers, 12-asset seed, RLS policies |
| `tests/asset-registry.test.ts` | Pure tests: identity separation, validation, exact arithmetic |
| `tests/asset-accounting.test.ts` | DB tests: multi-asset balances, journal, immutability, reversal, precision, tenancy, reconciliation, compatibility |
| `tests/asset-concurrency.postgres.test.ts` | Real multi-connection PostgreSQL concurrency tests for asset balances |
| `docs/ASSET_MODEL.md` | Asset identity/metadata documentation |
| `docs/MULTI_ASSET_ARCHITECTURE.md` | Architecture, schema, API, examples, limits |
| `docs/ACCOUNTING_INVARIANTS.md` | Invariants, enforcement, tests, non-guarantees |
| `docs/MULTI_ASSET_IMPLEMENTATION_REPORT.md` | This report |

### Files modified

| File | Change |
|---|---|
| `lib/db/schema.ts` | Adds Drizzle definitions for the five new tables and their types; nothing existing changed |
| `lib/accounting/index.ts` | Re-exports the journal/asset-account functions and types |
| `drizzle/meta/_journal.json` | Adds migration 0019 entry |
| `scripts/migration-upgrade-check.mjs` | Adds checks for the multi-asset tables, seed, immutability triggers and unchanged legacy ledger |
| `package.json` | `test:concurrency` now also runs `tests/asset-concurrency.postgres.test.ts` |
| `tests/concurrency.postgres.test.ts` | `beforeEach` truncates `paypal_events` and `paypal_calls` (test isolation fix) |
| `tsconfig.json` | Excludes `video`, `agent`, `.agents` from the app typecheck |

### Database migration

`0019_multi_asset_foundation.sql`: forward-only, additive: 5 tables, unique/partial/foreign indexes, check
constraints, composite account/asset FK, 2 immutability triggers, 12 seed rows, RLS enabled with 4 policies.
No existing table is altered or dropped. No destructive step.

### New interfaces (high level)

`provisionAssetAccount`, `ensureLedgerAccount`, `fundAssetAccount`, `transferAsset`, `reserveAsset`,
`releaseAssetReserve`, `postJournalEntry`, `reverseJournalEntry`, `assetBalanceOf`, `assetBalancesFor`,
`journalEntriesFor`, `journalPostingsFor`, `reconcileAssetJournal`, `assetRows`, plus registry/amount helpers.
None is exposed through the HTTP API, SDK or MCP yet: there is no provider capability behind them, so there is
nothing honest to offer an external caller yet.

### Backward compatibility

- No existing migration edited; no existing table/column/row changed; signed records and receipts untouched.
- Existing PayPal/USD code paths unchanged.
- Existing test suites pass (measured below), including accounting, RLS, position verification and rail
  contract tests.

---

## E. Verification

Environment: Ubuntu 24.04.5, Node 20.x (project engines >=20.11), **PostgreSQL 16.16** unpacked rootless into
`/tmp/pgroot` and listening on `127.0.0.1:5433`, database `kept_test`, `DB_POOL_MAX=8`. No PostgreSQL 18 was
available. No PayPal sandbox credentials and no external provider credentials were used.

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run lint` | pass, exit 0 |
| New asset unit + DB tests | `npx vitest run tests/asset-registry.test.ts tests/asset-accounting.test.ts` | pass — 2 files, 20/20 tests (standalone rerun after the final RLS assertion edit) |
| New asset concurrency | `REAL_DATABASE_URL=… DB_POOL_MAX=8 npx vitest run tests/asset-concurrency.postgres.test.ts` | pass — 1 file, 3/3 tests |
| Targeted existing regression set | `npx vitest run tests/accounting.test.ts tests/tenant-rls.test.ts tests/position-verification.test.ts tests/rails-contract.test.ts` | pass — 4 files, 50/50 tests |
| Migration upgrade check | `DATABASE_URL=… node scripts/migration-upgrade-check.mjs` | pass — exit 0, additive; 12 assets seeded; triggers present; legacy records unchanged |
| Full suite (PostgreSQL 16.16, real connections) | `npx vitest run` with `TEST_DATABASE_URL`, `DATABASE_URL`, `DB_POOL_MAX=8` (and `REAL_DATABASE_URL` for the env-gated files) | pass — all 50 test files, **777/777 tests passed, 0 failed**. See note below on how the run was split. |
| Full concurrency script | `REAL_DATABASE_URL=… npm run test:concurrency` | pass, exit 0 — 2 files, 11/11 tests (8 existing + 3 asset concurrency) |
| Production build | `NODE_OPTIONS=--max-old-space-size=2048 NEXT_TELEMETRY_DISABLED=1 npm run build` | pass, exit 0. A first plain `npm run build` compiled but was killed (exit 137) during type/lint under the VM's 4 GiB limit; the capped rerun passed. |
| SDK build | `npm run sdk:build` | pass, exit 0 |

### Full-suite run note

The full suite was executed as three disjoint file groups to avoid collisions on this shared runner, plus the
two environment-gated files with `REAL_DATABASE_URL` set. Every test file and test was covered, with no
test skipped in the combined result:

- Group A — 14 files, 273 passed; 0 failed (includes `invariants`, `asset-registry`, `concordium-*`, `narrowing`).
- Group B — 12 files, 276 passed; 0 failed (includes `attacks`, `gateway`, `accounting`, `asset-accounting`, `payout-*`, `position-verification`).
- Group C — 22 files: 20 files / 201 passed; the 2 PostgreSQL-only files were skipped without `REAL_DATABASE_URL` and run next.
- Env-gated files — `member-administration.concurrent.postgres.test.ts` and `settlement-recovery.postgres.test.ts`: 2 files, 16 passed; 0 failed.
- Concurrency script — 2 files, 11 passed; 0 failed.

Total: 50 files, 777 tests passed, 0 failed. The added asset tests account for 23 tests (20 unit/DB + 3
concurrency); the baseline had 754 tests (753 passed, 1 order-dependent failure fixed above).
Earlier uninterrupted attempts were cut short by a runner restart and by a stale background test process
colliding on the shared test database; neither produced product-code failures, and the clean grouped runs
above replaced them.

### Failures and things not verified

- No live provider (PayPal sandbox, Yellow Card, Flutterwave, Circle, Crossmint) was contacted. No live fiat
  or stablecoin movement exists. Payment provider behaviour was exercised only through the simulator/mock
  suites already in the repository.
- PostgreSQL 18 was not run (the CI workflow matrix covers 16 and 18; only 16 was available here).
- No browser/UI check was done: this milestone adds no UI. Asset APIs are internal/server-side only.
- The new asset journal is not connected to the existing payment ledger; full multi-asset treasury behaviour
  is not claimed.

---

## F. Limitations

| Kind | What it covers |
|---|---|
| Real implementation | Asset registry, exact arithmetic, schema, posting engine, reversal, balances, reconciliation, RLS policies, migration 0019 |
| Deterministic simulation / test doubles | `fundAssetAccount` operator funding and the tests' in-memory use (no provider is called) |
| Sandbox integration | None added in this milestone; existing PayPal adapter was not run against sandbox this session |
| Research-only | Yellow Card, Flutterwave, Circle, Crossmint, AP2/x402/MPP, CBN circular (documented above) |
| Planned capability | Phase 2 conversion domain & mock provider; Phase 3 provider integration; Phase 4 multi-asset treasury; Phase 5 agentic commerce; Phase 6 production key management/compliance |
| Blocked capability | Live conversion/custody requires provider access and legal/licensing review; RLUSD identity not verified; PostgreSQL 18 and sandbox credentials unavailable here |

Not enforced yet (detailed in `docs/ACCOUNTING_INVARIANTS.md`): no mark-to-market valuation model in the
journal; asset journal not linked to provider positions; RLS grants are an operator step; TRUNCATE is not
blocked by immutability triggers. Per-entry balance is now also enforced by a deferred database trigger in
migration `0020`.

---

## G. Next milestone

**Phase 2 — provider-neutral conversion architecture.**

Exact next task: implement the conversion domain and a deterministic mock conversion provider on top of
`lib/accounting/journal.ts`:

1. Asset-pair support check from the registry (no pair assumed; no provider claimed).
2. Quote model with source/destination asset, amounts in atomic units, fee and rate as exact decimals,
   provider reference, issued/expiry timestamps, slippage tolerance and minimum output.
3. Deterministic authorization: organization/agent scope, source/destination asset permission, maximum
   amount, fee/slippage/rate bounds, quote validity, reservation of source funds before execution, quote bound
   to the authorized transaction.
4. Explicit conversion state machine: `QUOTED → AUTHORIZED → RESERVED → SUBMITTED → PENDING/CONFIRMING →
   SETTLED`, with `EXPIRED`, `REJECTED`, `FAILED`, `IN_DOUBT`, `REVERSED`, `REVIEW_REQUIRED`; no destination
   credit before provider confirmation; no release while uncertain; no blind retry.
5. Post multi-asset journal entries (clearing accounts) for reservation, settlement, fee and reversal through
   `postJournalEntry`; produce a verifiable conversion receipt that distinguishes gateway signature from
   provider/chain settlement evidence.
6. Deterministic mock conversion provider with contract tests: valid/expired/changed quote, invalid asset,
   wrong network, fee above authorized, slippage out of tolerance, provider refusal/timeout/lost response,
   duplicate execution, delayed/partial/out-of-order results, reversal, destination credited once.
7. Run against real PostgreSQL concurrency; update `docs/MULTI_ASSET_IMPLEMENTATION_REPORT.md`-style report and
   state machine documentation.

Acceptance: all new conversion tests and the existing suite pass on PostgreSQL 16 (and 18 in CI); no claim of
external movement; reconciliation stays clean after every failure-injection scenario; docs match code.

---

## H. Repository hygiene

| Item | Value |
|---|---|
| Current branch | `freebuff/multi-asset-foundation` (created from `freebuff/concordium-integration` @ `5e20142`) |
| Commit | local commit on `freebuff/multi-asset-foundation` (hash shown in the hand-off message and `git log -1`) |
| Working-tree status | clean after the commit, except the pre-existing untracked `agent/` directory |
| Pushed | No — local commit only; not pushed (no push requested for this milestone) |
| Manual GitHub settings | None required. Optional operator step for a deployment using `ENVELOPE_TENANT_ROLE`: grant SELECT on `assets, ledger_accounts, asset_balances, journal_entries, journal_postings` to that role (same as migrations 0016/0018). |
| Pre-existing untracked | `agent/` (duplicate of `.agents/skills` from the earlier skills install) remains untracked and untouched. |
| History | No force-push, no branch deletion, no history rewrite, no change to `main`, visibility or repository settings. |
