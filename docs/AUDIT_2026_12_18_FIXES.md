# Audit and Integrity Fixes — 18 December 2026

## A. Repository baseline

- Verified live HEAD: `5c76d1a175c425f5f674a8dc39a420eab39f3525` (`Harden conversion execution, settlement and Flutterwave preflight`).
- `origin/main` fetched through the repository integration resolves to the same commit. No newer commits exist on `main`.
- Work branch: `freebuff/9326bb1154a5487a74a05010`.
- Migrations present: `0000` through `0021_conversion_domain.sql` (22 files, latest `0021`).
- Baseline checks before edits: `npm run lint` passed; `npm test` ran 16 files / 302 tests passed and 39 files / 305 tests skipped because no PostgreSQL server is available in this VM.
- After edits: `npm run lint` passed; `npm test` ran 17 files / 305 tests passed, 39 files / 308 tests skipped (same reason); `npm run build` passed.
- Database-backed regression tests (including the new ones) were **not executed here**; they must run in CI (`postgres-acceptance.yml`, PostgreSQL 16 and 18).

## B. Review findings verified against the code

| Finding | Verdict | Evidence / fix |
| --- | --- | --- |
| 3.1 Pending capture double-counted | **Confirmed** | `lib/accounting/positions.ts` `postCaptureSettled`: available credit used `ref:settled`, but the pending reversal reused the original `(rail,currency,bucket,kind,ref)` and was dropped by `ON CONFLICT DO NOTHING`. The "capture not completed" path in `lib/gateway/service.ts` had the same collision. Both now use distinct references. Fixed. |
| 3.2 Refund attributed to wrong owner | **Confirmed** | `lib/gateway/bank.ts` `finishRefund` posted the provider refund against `acct.owner` (payee's owner) while the capture was posted against `root.principal`. Refund now posts against the spend's root principal (the payer whose capture funded the position). Fixed. |
| 3.3 Anonymous PayPal sandbox holds | **Confirmed** | `registerRoot` fell back to `holds.authorize` with no payer order. Now refused unless a local/sandbox demo explicitly allows it (`sandboxInstrumentAllowed`): never in production, never in live mode, sandbox requires `ENVELOPE_ALLOW_SANDBOX_INSTRUMENT=1`. Fixed. |
| 3.4 Treasury mode not checked before capture | **Confirmed** | `assertTreasuryPolicy()` ran only in payout liquidity checks. `settleOnce` now calls it before any capture; throws 503 in production when unset/invalid. Startup also reports `TREASURY_MODE_NOT_SET`. Fixed. |
| 3.5a Concordium lock differs from PayPal | **Confirmed** | `store.ts` used `hashtext(rootId)` while PayPal uses `hashtextextended('envelope-root|'||id, 0)`. All Concordium reserve/release/settle paths now use the same lock. Fixed. |
| 3.5b Cross-root blocks / invalid chain | **Confirmed** | `reserveAuthority` now requires blocks under the exact root, the root first, valid parent links, active/unexpired blocks, matching currency and integer positive amount. Fixed. |
| 3.5c Reservation/insert race | **Confirmed** | `preparePayment` reserved first and inserted later. New `reserveAndInsertPayment` commits both in one locked transaction and returns the existing payment on duplicate intent. Fixed. |
| 3.5d Expired reservations | **Confirmed** | Added `releaseExpiredReservations` (only `RESERVED`/`AWAITING_SIGNATURE`), called from `sweepUnfinished`. Submitted/in-doubt payments are never swept. Fixed. |
| 3.6 Concordium settlement re-check | **Confirmed** | `settlePayment` now re-validates the stored requirement against its hash and payment terms, checks the verified/chain payer against the bound account when set, records the transaction hash before reading finality, never retries `settle` when a hash exists, and never releases on `not_found`. Fixed. |
| 3.7 Merchant x402 idempotency | **Confirmed** | `x402Settle` called the facilitator before claiming the row. The intent is now claimed atomically before any facilitator call; duplicates return existing state, finalized duplicates get idempotent delivery, pending records can be finalized from their recorded transaction; the resource is released only on `FINALIZED`. Fixed. |
| 3.8 Concordium not in asset journal / proof | **Confirmed, open** | Concordium settlement still updates side reservation counters and `concordium_payments`, not the double-entry journal or proof graph. Not fixed in this change. Do not present Concordium as a complete accounting-integrated rail. |
| 3.9 Concordium precision/authority labels | **Confirmed, open** | `atomicToMinorExact` folds CCD atomic units into 2-decimal Envelope minor units and labels CCD authority budgets like fiat. Exact divisibility is enforced (no rounding), but asset-aware authority is still required. Not fixed. |
| 3.10 Public agent/proof exposure | **Partially confirmed** | `GET /api/agents/:key` returned `agentProfile` (balance, ledger, refused codes, limits) plus cards. Fixed with `publicAgentProfile` (identity/receiving data only). Proof endpoints still expose envelope/payment detail including memos/refused spends and were not changed; review before exposing publicly. |
| 3.11 Bank/statement cross-organization data | **Confirmed** | `GET /api/bank` returned deployment-wide `reserves`; `GET /api/bank/statement` returned the whole provider statement to any organization session. Now `/api/bank` returns only the organization's books unless the operator bearer secret (`ENVELOPE_OPERATOR_SECRET`) is present, and `/api/bank/statement` requires that operator credential (403 otherwise). UI labels deployment-level figures as hidden/scoped. Fixed. |
| 3.12 RLS coverage | **Open** | Table list and RLS migrations unchanged. New review of tenant-sensitive tables (conversions, concordium_payments, etc.) still required. |
| 3.13 Gateway signing identity / tenancy | **Open** | Not changed. |
| 3.14 Production simulator fallback | **Confirmed** | Startup only blocked `ENVELOPE_RAIL_PROVIDER=mock`. `productionSecurityProblems` now also requires explicit `PAYPAL_MODE` (`sandbox`/`live`), refuses `simulated`, requires PayPal credentials when selected, and requires `ENVELOPE_TREASURY_MODE`. Fixed. |
| 3.15 AI routes bypass demo gating | **Confirmed** | `/api/ai/turn` and `/api/ai/audit` ran in production and `modelConfig` accepted a caller-supplied `x-vercel-oidc-token` header. Both routes now return 404 in production (`demoEnabled()`), and the caller header was removed. Fixed. |
| 4.1 Conversion read-back errors release funds | **Confirmed** | `readConversion` mapped thrown `ConversionError` to `{kind:"failed"}`, releasing reserves. Now maps every thrown read-back error to `{kind:"unavailable"}` which parks `IN_DOUBT` and keeps the reservation. Only explicit provider `rejected`/`failed` results release. Fixed. |

## C. Changes made

Modified files:

- `lib/accounting/positions.ts` — unique pending-settlement reversal reference.
- `lib/gateway/bank.ts` — refund provider-position owner = spend root principal.
- `lib/gateway/service.ts` — sandbox-instrument guard; treasury policy before capture; distinct failed-pending-capture reference; `publicAgentProfile`; startup helper.
- `lib/security/startup.ts` — production PayPal mode/credentials and treasury mode validation.
- `lib/ai/model.ts`, `app/api/ai/turn/route.ts`, `app/api/ai/audit/route.ts` — remove caller credential header; production demo gate.
- `lib/api/handlers.ts`, `lib/api/route-policy.ts`, `app/bank/view.tsx` — scoped bank reporting; operator-only provider statement/reserves; public agent projection.
- `lib/conversion/types.ts`, `lib/conversion/service.ts` — `unavailable` read-back outcome; IN_DOUBT parking.
- `lib/concordium/store.ts` — shared authority lock; chain/root validation; atomic reserve+insert; locked release/settle; expired-reservation sweep; conditional merchant finalization.
- `lib/concordium/api.ts` — atomic prepare; settlement re-validation and safe retries; merchant claim-before-facilitator lifecycle.
- `lib/gateway/settlement.ts` — sweep calls expired Concordium reservation release.
- `tests/audit-fixes.test.ts` — new regression tests (3 pure, 3 real-PostgreSQL).

No migrations were added. No existing tests were removed or weakened.

## C2. Continuation changes (second pass)

- **Public proof projection (3.10):** `lib/gateway/proof.ts` now takes the caller's organization scope. Without a session in the envelope's organization the response is the sanitized public view (`publicView: true`): the signed chain, request, acceptance, capture, payout/credit and receipt checks stay; refusal nodes, payee account/card/transfer nodes, free-text memos/notes, email addresses in labels and the live provider authorization id are removed. `GET /api/proof/:root` and `/api/proof/:root/:spend` pass the session scope.
- **Aggregate approval threshold (3.16 split bypass):** under the root lock, `admit()` now sums committed spends/promises (statuses RESERVED, PROMISED, CAPTURED, PAID, PAYOUT_PENDING, UNCLAIMED, REFUND_DUE) in the trailing 24 hours for **every block in the delegation chain** that has `approveOver`. A request that pushes the aggregate over the threshold is denied with `NEEDS_OWNER_APPROVAL`, across child envelopes, nested agents and concurrent requests. A promise naming the owner as `releaseBy` remains the owner-approval path. `tests/invariants.test.ts` model updated to match.
- **RLS verification coverage (3.12):** `REQUIRED_RLS_TABLES` now covers all 18 organization-scoped tables with RLS policies (the original 8 plus Concordium identity/payment tables, multi-asset journal tables and the three conversion tables). The production check and `tests/tenant-rls.test.ts` use that list. Deployment-level provider tables (`position_entries`, `rail_accounts`, `position_attributions`, `reconciliation_runs`, `paypal_calls`, `paypal_events`) are deliberately excluded: they key on a principal/owner or the provider account, not an organization. `FORCE ROW LEVEL SECURITY` remains deliberately off (owner/engine role runs settlement and background work).
- **Concordium payment restriction (Stage 6 option B):** `concordiumPaymentRestriction()` disables `prepare`, `settle` and the merchant x402 sale in production by default (503) because settlement is not yet posted to the asset journal or proof graph and CCD amounts still use 2-decimal authority minor units. An explicit `ENVELOPE_CONCORDIUM_PAYMENTS_ENABLED=1` overrides it after that work is done. Identity, badge and wallet-binding features stay available. `/api/health` now reports `treasury.mode` and whether it was explicitly configured.
- **Conversion tenant scoping (4.2):** `readConversionRow()`, the authorization lookup and the quote reads inside the reserve/execute transactions now filter by `orgId` in SQL instead of loading globally and checking afterward. Another organization's quote or conversion is reported as `QUOTE_NOT_FOUND`/`CONVERSION_NOT_FOUND` (404), so ids cannot be probed across tenants. The cross-tenant conversion test was tightened to expect the non-enumerating 404 codes.
- `.env.example` documents `ENVELOPE_ALLOW_SANDBOX_INSTRUMENT`, `ENVELOPE_OPERATOR_SECRET`, and `ENVELOPE_CONCORDIUM_PAYMENTS_ENABLED`.
- Added real-PostgreSQL regression tests for aggregate approval thresholds (split + promise + concurrent) and the sanitized proof projection, plus a pure test for the Concordium production restriction.

## C3. Stage 5 conversion operations (third pass)

- **Permissions:** `conversion.read`, `conversion.quote`, `conversion.authorize`, `conversion.execute`, `conversion.readback`, `conversion.review.propose`, `conversion.review.approve`. `conversion.authorize`, `conversion.execute`, `conversion.readback` and `conversion.review.approve` are money permissions, so a suspended organization is refused. Finance/admin execute; approver approves reviews and cannot quote/execute/read-back; auditor and developer read only.
- **Session-only API:** 10 routes under `/api/conversions` (list, detail, assets, providers, quote, quote by id, authorize, reserve, execute, read-back). Every route is classified `session` + `required` with its permission enforced centrally. The organization comes from the session. Authorize forces owner = session organization, `authorizedBy` = signed-in user, and requires the exact quote fingerprint. Handlers return 401 when no session is present (also protects the in-browser gateway).
- **Production guard:** `requestQuote` and `executeConversion` refuse any non-live provider in production (`LIVE_PROVIDER_REQUIRED`, 503). Mock stays for local development and tests. The provider list reports each provider's configured state, mode and capabilities; `flutterwave` reports as not configured.
- **No agent conversion path:** autonomous agent conversions need asset-aware delegated authority, which the signed Envelope does not carry yet. No agent route exists; this is a deliberate restriction.
- **Service helpers:** `quoteById(orgId, quoteId)` (org-scoped), `describeConversionProviders()`. Conversion owner/quote reads remain scoped in SQL (4.2).
- **UI:** new `/conversions` page with quote form, full quote review, reference input, authorize → reserve → execute → read-back steps, event trail, receipt verification note, and clear mock/sandbox/live labels. Added to the site map and header.
- **Docs:** route matrix regenerated; permission matrix and conversion architecture updated. Review propose/approve permissions are reserved; no manual "set to SETTLED" route exists.
- **Tests:** added permission-separation assertions, conversion route-policy assertions (all session/required/permission), production mock refusal pure test, and conversion GET routes in the session-required 401 list. Cross-tenant conversion behavior remains covered by the existing DB test with 404 codes.

## C4. Conversion production guard, two-person review and Stage 2 start (fourth pass)

- **Production guard completed:** `authorizeConversion` and `reserveConversion` now refuse a non-live provider in production (`LIVE_PROVIDER_REQUIRED`, 503) before any state or funds change, matching `requestQuote` and `executeConversion`.
- **Two-person conversion review:** migration `0022_conversion_reviews.sql` adds `conversion_reviews` (RLS enabled, added to `REQUIRED_RLS_TABLES`). New service functions `proposeConversionReview`, `decideConversionReview`, `conversionReviewsFor`, `conversionReviewById`. Proposals need a reason and recorded evidence (10–500 chars), are limited to one open proposal per conversion, and only apply to `IN_DOUBT`/`REVIEW_REQUIRED` conversions with a stuck reserve. The proposer cannot decide their own proposal. Approval releases only the reserve and sets `FAILED` (`RELEASED_BY_REVIEW`); a settled conversion is refused. Rejection leaves funds reserved. Every step appends a conversion event.
- **Review permissions wired:** `POST /api/conversions/:id/reviews` (`conversion.review.propose`), `POST /api/conversions/reviews/:id/decide` (`conversion.review.approve`), `GET /api/conversions/reviews` (`conversion.read`). All session-required, org-scoped, with route-policy entries and regenerated route matrix. Detail endpoint returns the conversion's reviews.
- **UI:** conversion detail shows a review proposal form for stuck conversions and a list of reviews; an open-review queue shows Approve/Reject actions. Mock/sandbox/live labels and two-person warning stay visible.
- **Stage 2 started — common transaction identity:** `lib/accounting/transaction.ts` (`envelope-transaction/1`) builds deterministic identities for payments (`payment:<spendId>`) and conversions (`conversion:<id>`), linking authority, owner, provider references, journal entry ids, receipt metadata and proof path. Wired into `GET /api/proof/:root/:spend` (public projection strips provider/journal/org fields) and `GET /api/conversions/:id`. `docs/TRANSACTION_IDENTITY.md` records what it proves and the remaining Stage 2 items (PayPal journal bridge, fee/liquidity buffer, unified reconciliation, asset-aware authority).
- **Migration count:** 23 files (`0000`–`0022`).
- **Tests:** added DB tests for production refusal at authorize/reserve and for the full review workflow (self-approval refused, reject keeps reserve, approve releases once, settled conversion refused); pure test for transaction identity; review routes added to route-policy and session-required checks. Truncation lists updated for `conversion_reviews`.

## C5. Stage 2 continuation — unified reconciliation, bridge preview and liquidity buffer (fifth pass)

- **Unified read-only reconciliation:** `lib/accounting/bridge.ts` compares legacy internal balances (`accounts`, `ledger`), attributed provider positions (`position_entries`) and the asset journal (`asset_balances` + `reconcileAssetJournal`) side by side. It never merges or nets them; each difference is a finding (`error`/`warning`/`info`) and `ok` is false when any error exists. Findings cover legacy ledger mismatch, non-USD legacy ledger, asset-journal findings, bridge differences, negative/unverified provider positions, recorded fees and provider liquidity shortfall.
- **Legacy USD bridge preview:** canonical mapping is `legacy agent account USD minor units → asset owner { agent, agent } on fiat:USD` (2 decimals, exact 1:1 atomic mapping) with deterministic opening reference `legacy-usd-opening:<agent>`. The preview reports `opening_needed` and `write: "none"`; it posts nothing. Posting the real bridge remains a controlled, reviewed migration, not part of this pass.
- **Explicit minimum liquidity buffer:** `lib/accounting/liquidity.ts` adds `ENVELOPE_LIQUIDITY_BUFFER_<CURRENCY>_MINOR` / `ENVELOPE_LIQUIDITY_BUFFER_MINOR` (unset = 0, malformed = 503). `spendable = available − fees − unverified − buffer`; `liquidityAt` and `requireProviderLiquidity` use it. No fee rate or reserve percentage is inferred.
- **Operator route:** `GET /api/accounting/reconciliation` is a session route with `statement.read` (`lib/api/route-policy.ts`, route matrix regenerated, `SESSION_READS` updated). An organization gets only its own three-book view; deployment-wide positions/totals need `ENVELOPE_OPERATOR_SECRET` and are labelled `scope: "deployment"`.
- **Tests:** `tests/unified-reconciliation.test.ts` has pure tests for buffer parsing, spendable arithmetic, bridge mapping and the route classification, plus real-PostgreSQL tests for the preview/reconciliation and the buffer guard (skipped locally without `TEST_DATABASE_URL`).

## C6. Controlled legacy USD bridge (sixth pass)

- **Migration `0023_legacy_usd_bridge.sql`** adds `legacy_usd_bridge` (unique on org+agent, org+opening ref and opening entry; composite FK to `journal_entries(id, org_id)`; RLS enabled). Migration count is now 24 files (`0000`–`0023`). `REQUIRED_RLS_TABLES` includes `legacy_usd_bridge`.
- **`postLegacyUsdBridge`** posts one deterministic opening entry (`legacy-usd-opening:<agent>`) per unbridged legacy USD account under the organization lock, records the bridge row, replans in the same transaction and rolls back if anything is unfinished. It is idempotent (repeat returns `duplicate: true`, no new row or entry), serialises concurrent calls, and refuses invalid balances, negative differences and post-bridge changes. No legacy row is changed and no provider money moves.
- **No-double-count proof:** `unifiedReconciliation` returns `bridgeRecords` and `doubleCount`. Bridged agents count from the asset journal only; unbridged legacy agents count from legacy only; `authoritativeUsdAtomic` is the one-count liability and coverage uses it. `naiveBothBooksAtomic` is shown as the wrong naive sum and never used. Bridge rows are verified against their opening entries (missing, reversed, metadata mismatch are errors).
- **Operator API:** `POST /api/accounting/bridge/legacy-usd` is an operator-key route (503 without `ENVELOPE_OPERATOR_SECRET`, 403 without the bearer credential). Route matrix regenerated.
- **Tests:** `tests/unified-reconciliation.test.ts` now has pure tests for bridged/changed planning and route policy, plus 6 real-PostgreSQL tests covering preview, post, repeat idempotency, mixed one-count arithmetic, concurrent calls, changed/diverged refusal and reversed opening detection.

## D. Verification

- `npm run lint` (`tsc --noEmit`): passed.
- `npm test`: 18 files passed / 39 skipped; 315 tests passed / 318 skipped (633 total) after this pass. Skipped suites require `TEST_DATABASE_URL` (no PostgreSQL available in this environment). This includes the new pure tests in `tests/unified-reconciliation.test.ts`; its 6 database tests were skipped here.
- `npm run build`: passed.
- Route matrix regenerated with `npx tsx scripts/route-matrix.ts`.
- Not run here: `npm run test:concurrency`, `npm run db:upgrade-check`, real PostgreSQL 16/18 acceptance. Run via the existing CI workflow.

## E. Remaining risks (do not enable live customer funds)

- Concordium payments are not integrated with the asset journal, proof graph or reconciliation; precision/asset-aware authority is unfinished. Treat the Concordium payment path as restricted/experimental.
- RLS coverage and background-worker role separation have not been re-audited or extended.
- Public proof endpoints still expose detailed payment/envelope data; do not treat them as fully sanitized public projections.
- Approval-threshold splitting (`approveOver`) across multiple child payments remains per-request; no aggregate velocity/approval check was added.
- Provider fee/liquidity buffers, Flutterwave live transport, webhook replay at real providers, recall/dispute real-sandbox evidence, and browser key storage remain as documented gaps.
- No real provider integration has been externally verified by this change.

## F. Next milestone

Run the full PostgreSQL 16/18 acceptance workflow in CI, then choose one stage:

1. Connect Concordium settlement to the asset journal with an explicit asset-aware authority extension (or restrict the Concordium prepare/settle routes clearly), and
2. Add aggregate approval-threshold enforcement across the delegated tree.
