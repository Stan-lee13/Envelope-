# Accounting invariants (multi-asset foundation)

Each invariant below states where it is enforced and which test proves it. "Service" means
`lib/accounting/journal.ts`; "DB" means a constraint, index or trigger in migration `0019`.

| # | Invariant | Enforced by | Proved by |
|---|---|---|---|
| 1 | An asset is identified by full id/canonical id, never a ticker; canonical ids and ids are unique | Registry import validation + unique index on `assets.canonical` + asset tests | `tests/asset-registry.test.ts`; `tests/asset-accounting.test.ts` › registry seed test |
| 2 | Same ticker on different networks / a native coin vs a token are different assets | Registry (`id`, `canonical`, `chainId`, `mint`, `tokenStandard`) | `asset-registry.test.ts` › "keeps the same ticker or symbol on different networks or standards apart" |
| 3 | Money is exact integer atomic units; no floating-point value is accepted or produced | `lib/assets/amount.ts` (bigint only; rejects numbers, exponents, signs, commas, excess decimals) + `numeric(78,0)` columns | `asset-registry.test.ts` › arithmetic cases; `asset-accounting.test.ts` › "stores and returns exact atomic values beyond Number.MAX_SAFE_INTEGER" |
| 4 | Decimal precision is per asset (0 for JPY, 2 for fiat, 6 for USDC/USDT, 9 for SOL), not assumed | Registry `decimals`; amount functions use the asset | `asset-registry.test.ts` › exhaustive round-trip; asset separation test |
| 5 | One ledger account holds exactly one asset; a posting's asset must equal its account's asset | Service check + composite FK `journal_postings(account_id, asset_id) → ledger_accounts(id, asset_id)` | `asset-accounting.test.ts` › "refuses a posting whose asset is not its account's asset…" (service and raw insert) |
| 6 | Every journal entry balances to zero for **each** asset it touches | Service (`unbalancedAssets`) refuses before insert; migration `0020` adds a **deferred constraint trigger** (`journal_postings_balanced`) that refuses an unbalanced entry at commit; `reconcileAssetJournal` re-checks every entry | `asset-accounting.test.ts` › unbalanced entry refused; raw SQL unbalanced entry refused; conversion entry test proves per-asset sum 0 independently |
| 7 | Across an organization, each asset's postings sum to zero (double entry) | `reconcileAssetJournal` finding `asset_unbalanced`; construction: every entry balances | reconciliation assertions in every accounting test |
| 8 | A posting is never zero | Service + DB check `journal_postings_non_zero` | "refuses a posting whose asset is not its account's asset, and refuses unbalanced entries" › zero posting |
| 9 | Entries and postings are immutable; corrections are reversal or adjustment entries | DB triggers `journal_entries_immutable`, `journal_postings_immutable` | "makes journal entries immutable at the database level and corrects only by reversal" (UPDATE/DELETE on both tables refused) |
| 10 | An entry can be reversed at most once; a reversal cannot itself be reversed | Partial unique index `journal_entries_one_reversal` + service checks | same test: second reversal refused with "already reversed" |
| 11 | Reversal negates the original exactly and leaves the original untouched | `reverseJournalEntry` posts negated lines in a new entry; immutability keeps the original | same test: original postings identical, balance returns to zero, reversal entry links `reverses_entry_id` |
| 12 | The same `(org, kind, ref)` posts once; same ref with different content is refused | Service idempotency check under advisory lock; unique index `journal_entries_ref_once`; `fingerprint` comparison | `asset-accounting.test.ts` › idempotency test; `asset-concurrency.postgres.test.ts` › eight concurrent identical fundings → one entry |
| 13 | Balances can never be negative (available, reserved, pending, frozen) | Service computes exact new value and refuses overdraw; DB check `asset_balances_non_negative` (defence in depth) | overdraw test (nothing half-posted); reserve/release test |
| 14 | Reserved funds are not available; available + reserved are separate buckets of the journal | Separate liability accounts per bucket; service updates each bucket by `-atomic`; table check | overdraw/reserve test; concurrency reservation test |
| 15 | A materialised balance always equals the journal-derived balance of its owner accounts | Service writes entry, postings and balances in one transaction; `reconcileAssetJournal` compares every bucket | every test calls reconcile; drift test shows a tampered balance is reported as `balance_mismatch` and never silently repaired |
| 16 | One organization cannot post to, read, or reverse another organization's accounts or journal | Service `orgId` checks on account, entry and reversal; composite tenant foreign keys added in `0020`; RLS policies on four tables; `journalPostingsFor(entryId, orgId)` requires an organization | "isolates organizations…" test (posting and reversal refused; scoped reads and postings); raw cross-tenant posting refused |
| 17 | A sender must have a provisioned account; a recipient is provisioned on demand; an unprovisioned sender is never auto-opened | `provisional()` in service | "requires provisioned accounts…" test |
| 18 | Funding with a named provider rail requires that the asset declares the provider | `fundAssetAccount` checks `asset.providers` | "requires provisioned accounts…" test (`paypal` refused for USDC Solana) |
| 19 | Concurrent operations on one balance never overdraw or double-credit | Transaction advisory locks in sorted order; transactional updates; unique indexes | `tests/asset-concurrency.postgres.test.ts` (3 tests, real PostgreSQL 16, pool of 8): 10 concurrent debits of 3 from 10 → exactly 3 succeed, balance 1; 8 duplicate fundings → 1; 4 concurrent reserves of 4 from 10 → exactly 2 |
| 20 | Historical records and existing PayPal/USD behaviour are unchanged | Additive migrations 0019–0021; no edits to existing tables/functions | `scripts/migration-upgrade-check.mjs` checks; existing suite (see implementation report for measured results) |
| 21 | Concurrent reversals by different references cannot both succeed | Advisory lock on `asset-journal-reversal|org|entry` plus unique partial index; loser gets a clean 409 | `asset-concurrency.postgres.test.ts` › two concurrent reversals: exactly one succeeds, other `already reversed` |

## Concordium settlement accounting (added with settlement-attempt protocol)

- **Unsupported assets are refused before money moves.** `preparePayment` rejects configured PLTs with `422 ASSET_NOT_SETTLEABLE`; `capabilities().assets` lists CCD only and `assetProblems` reports PLTs. Only native CCD has a journal posting path (`concordiumRegistryAssetId`).
- **External direct-wallet funding is not operator money.** When a direct-wallet CCD settlement posts, the funding leg uses the explicitly labelled account `concordium:external-wallet-funding:<network>:<asset>` with metadata `fundingSource: "external-direct-wallet"`, `custody: "none"`. It is a bookkeeping contra-account for an external wallet event, not a claim that Envelope holds the funds; owner liability/expense postings are unchanged.
- **One settlement attempt per payment.** Migration `0029` adds `settle_attempt_id`, `settle_phase` (`claimed` | `verified` | `submitting`) and `settle_claimed_at`; a claim is an exclusive conditional update on `settle_payload_hash IS NULL`. Same-hash arrivals read the existing state; a different hash is refused. After phase `submitting` with no transaction hash, no automatic resubmission occurs; the payment is reported `in_doubt` and needs manual recovery. See `tests/concordium-settlement-claim.postgres.test.ts`.
- **Provider reconciliation does not prove chain balances.** Journal reconciliation proves the internal journal invariants only; it does not prove external chain balances or finality.

## What is not yet enforced (stated plainly)

- **Per-entry balance is now enforced in the database** by migration `0020`'s deferred constraint trigger
  (`journal_postings_balanced`), as well as by the service and reconciliation. TRUNCATE still bypasses
  triggers (database-owner operation used by tests/restores).
- **Valuation/rate invariants** are enforced in the Phase 2 conversion domain (`lib/conversion/`): exact
  integer rate numerator/denominator, fee in source asset, minimum output and slippage bounds are validated
  and snapshotted on every conversion. The asset journal itself still stores atomic amounts, not a
  mark-to-market valuation.
- **No provider-position coverage yet.** The new journal does not post to `position_entries`; the existing
  provider-position reconciliation remains USD/PayPal-scoped. Linking asset ledger accounts to real provider
  movements comes with the first provider integration.
- **RLS depends on operator grants.** Policies are enabled on the new tables, but the request role must be
  granted SELECT on them (operator step, documented in `docs/MULTI_ASSET_ARCHITECTURE.md`). Service-level
  `orgId` checks do not depend on that role.
- **TRUNCATE is not blocked by the immutability triggers.** It is a database-owner operation (used by tests
  and restores), not reachable through application code.
- **Bounds:** atomic values are limited to `numeric(78,0)`; the service rejects values that do not fit
  before insert.
