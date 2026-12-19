# Multi-asset architecture (Phase 1 foundation)

**What this document is:** the additive multi-asset foundation implemented in migration
`0019_multi_asset_foundation.sql` and `lib/accounting/journal.ts`, what it guarantees, and what it does
**not** do yet. It is the first milestone of the roadmap in the agentic-finance directive: asset identity,
asset-specific accounts, exact arithmetic, a double-entry journal foundation and backward compatibility.

## 1. What is and is not shipped

| In this milestone | Not in this milestone |
|---|---|
| Canonical asset registry (`lib/assets/registry.ts`, `assets` table, 12 seeded assets) | Provider conversion (quotes, rates, slippage) |
| Exact `bigint` atomic arithmetic with per-asset decimals (`lib/assets/amount.ts`) | Fiat or stablecoin deposits/withdrawals through a provider |
| Per-organization chart of accounts (`ledger_accounts`) | Wiring the existing PayPal/USD flows into the new asset journal (internal bridged USD agent balances are mirrored; provider fee/float reconciliation remains) |
| Per-owner, per-asset balances (`asset_balances`: available / reserved / pending / frozen) | Real conversion execution or FX valuation |
| Immutable double-entry journal (`journal_entries`, `journal_postings`) | Agent treasury/UI changes |
| Service API: provision, fund, transfer, reserve, release, reverse, reconcile | Blockchain transfer integration (a Concordium x402 evidence path exists elsewhere, unconnected to this ledger) |
| DB migration `0019`, upgrade check, tests, documentation | KMS/HSM key management, passkeys |

The existing PayPal/USD path (`roots`, `blocks`, `spends`, `accounts`, `ledger`, `position_entries`,
receipts, SDK, MCP) is unchanged. No existing table, column, row, signed object or receipt is modified.

## 2. Two accounting layers, kept apart on purpose

The repository already had two USD books (`docs/MULTI_RAIL_ACCOUNTING.md`):

- `ledger` — what the gateway owes an agent (internal claim, single-entry per movement);
- `position_entries` — what arrived at / left a provider account (external movement).

This milestone adds a third, additive layer for multi-asset accounting:

- `assets` — canonical identity and metadata;
- `ledger_accounts` — per-organization chart of accounts, each account holding one asset;
- `journal_entries` + `journal_postings` — an immutable double-entry journal with exact atomic units;
- `asset_balances` — materialised balance per organization/owner/asset bucket, provable against the journal.

Why a separate layer instead of altering `accounts.balance_minor` and `ledger`? Because those columns are
part of the working PayPal/USD system, signed v1/v2 receipts and historical rows. Migrating them in place
would risk the existing guarantees for no Phase 1 benefit. The new layer is the foundation Phase 2
(conversion) and Phase 4 (treasury) build on; a later milestone can bridge legacy USD balances with an
explicit, tested migration.

## 3. Data model (migration 0019)

```
organizations ──< ledger_accounts >── assets
                      │  (type: asset|liability|equity|income|expense|clearing,
                      │   owner_kind/owner_id/bucket on liability accounts)
                      │
journal_entries ──< journal_postings >── ledger_accounts
      (org, kind, ref unique,                   (account_id, asset_id) FK proves
       fingerprint, reverses_entry_id)           a posting's asset = its account's asset)
                      │
              asset_balances (org, owner_kind, owner_id, asset_id unique;
                   available_atomic, reserved_atomic, pending_atomic, frozen_atomic numeric(78,0) >= 0)
```

- **`assets`** — seeded from the code registry (12 rows). See `docs/ASSET_MODEL.md`.
- **`ledger_accounts`** — every account belongs to one organization and one asset. A liability account is
  mapped to `(owner_kind, owner_id, bucket)` and backs one bucket of one `asset_balances` row. Other types
  (`asset`, `clearing`, `income`, `expense`, `equity`) carry the other side of entries. A check constraint
  enforces that owner fields are either all set (and type `liability`) or all null.
- **`asset_balances`** — one row per organization × owner (organization or agent) × asset, with four
  non-negative buckets as exact integer strings (`numeric(78,0)`). One agent can hold NGN, USD, USDC on
  Solana and USDC on Base independently — each is a separate row and separate ledger accounts.
- **`journal_entries`** — one balanced entry per event. Unique on `(org_id, kind, ref)`. Carries a
  SHA-256 `fingerprint` of its postings so the same reference with different content is refused.
  `reverses_entry_id` links a reversal to its original; a partial unique index allows at most one reversal.
- **`journal_postings`** — signed atomic integers (debit positive, credit negative), never zero. A composite
  foreign key `(account_id, asset_id) → ledger_accounts(id, asset_id)` makes an account/asset mismatch
  impossible even in raw SQL.

**Immutability:** triggers `journal_entries_immutable` and `journal_postings_immutable` raise an exception on
any `UPDATE` or `DELETE`. Corrections are reversal or adjustment entries. (TRUNCATE is not blocked; it is a
database-owner administrative operation used by tests and restores, not an application path.)

**Phase 1 audit hardening (migration 0020):** composite foreign keys make a posting's organization match both
its entry and its account; a tightened check requires owner-mapped accounts to be liability accounts and
non-liability accounts to carry no owner fields; a deferred constraint trigger (`journal_postings_balanced`)
refuses a commit where any entry does not balance per asset; advisory locks on reversals make concurrent
reversals of one entry resolve to one success and one clean `already reversed` refusal; reconciliation runs in
one repeatable-read snapshot; `journalPostingsFor` requires an organization.

**RLS:** enabled on `ledger_accounts`, `asset_balances`, `journal_entries`, `journal_postings` with the same
policy shape as migrations 0016/0018: a request-role transaction sees only rows whose `org_id` equals
`current_setting('envelope.org_id', true)`; an unset context reads nothing. Like 0018, grants for the request
role are an operator step:

```sql
GRANT SELECT ON assets, ledger_accounts, asset_balances, journal_entries, journal_postings TO envelope_request;
```

Tenant isolation is also enforced in the service (`orgId` check on every account, balance, entry and
reversal), so it does not depend on RLS being enabled for the connecting role.

## 4. Sign convention and chart of accounts

Debit positive, credit negative. Asset and expense accounts are debit-normal; liability, equity and income
accounts are credit-normal. For an owner liability account, the owner's balance for that bucket is the
**negative** of the sum of its postings. The posting engine updates `asset_balances` by `-atomic` for each
posting on an owner-mapped account, under an advisory lock, and refuses the whole entry if any bucket would go
negative.

Accounts are created once by code (deterministic id from `sha256(orgId|code)`):

- `liability:<ownerKind>:<ownerId>:<bucket>:<assetId>` — one per owner/bucket/asset, created by
  `provisionAssetAccount()`.
- `asset:operator:<assetId>` — operator/internal funding source used by `fundAssetAccount()` when no rail is
  named. It is labelled operator funding, not a provider arrival.
- `asset:provider:<rail>:<assetId>` — provider asset account, usable only when the asset's registry row lists
  that provider in `providers`; otherwise funding with that rail is refused.
- `clearing:...` — created by a caller (`ensureLedgerAccount`) for conversion clearing. Phase 1 does not post
  conversion entries itself; the test demonstrates a two-asset conversion entry that balances per asset.

## 5. Service API (`lib/accounting/journal.ts`, re-exported from `lib/accounting`)

| Function | What it does |
|---|---|
| `provisionAssetAccount({orgId, ownerKind, ownerId, assetId})` | Creates the four bucket liability accounts and the balance row. Idempotent. |
| `ensureLedgerAccount(spec)` | Creates any chart account once; a conflicting definition for an existing code is refused. |
| `fundAssetAccount({orgId, ownerKind, ownerId, assetId, amount, ref, rail?})` | Posts an opening/internal funding entry: debit asset account, credit owner available. If `rail` is given, the asset must declare that provider. Calls no provider. |
| `transferAsset({orgId, from, to, assetId, amount, ref})` | Moves one asset between two provisioned owners in the same organization. The sender must exist (never auto-created). |
| `reserveAsset` / `releaseAssetReserve` | Move value between the owner's available and reserved buckets for one asset. |
| `postJournalEntry(input)` | Generic balanced entry. Validates accounts, assets, balance, idempotency; updates materialised balances atomically. |
| `reverseJournalEntry({orgId, entryId, ref, reason?})` | Posts the negated postings as a new `reversal` entry, once. The original is untouched. |
| `assetBalanceOf` / `assetBalancesFor` | Read materialised balances with atomic and formatted decimal strings. |
| `journalEntriesFor` / `journalPostingsFor(entryId, orgId)` | Read entries (optionally by kind/ref/asset) and postings, always scoped to the organization. |
| `reconcileAssetJournal(orgId)` | Read-only proof: per-entry per-asset balance, per-asset total, every materialised bucket equals the journal, no negative/orphan balances. |
| `assetRows()` | Read the seeded `assets` rows (used to verify code/DB registry agreement). |

Amount inputs are decimal strings in the asset's own units (`"12.50"` USD, `"0.000001"` USDC Solana) or
`bigint` atomic units. A JavaScript number is never accepted as an amount.

## 6. Example entries

```
Fund 500,000 NGN (operator source):
  debit  asset:operator:fiat:NGN                         +50,000,000
  credit liability:organization:org-1:available:fiat:NGN -50,000,000

Transfer 25 USDC (Solana) from agent-a to agent-b:
  debit  liability:agent:agent-a:available:stablecoin:USDC:solana  +25,000,000
  credit liability:agent:agent-b:available:stablecoin:USDC:solana  -25,000,000

Reserve 40 USD from available:
  debit  liability:agent:agent-a:available:fiat:USD  +4,000
  credit liability:agent:agent-a:reserved:fiat:USD   -4,000

Conversion-style entry (demonstrated in tests; not executed by any provider):
  NGN:   debit agent A available +50,000,000 ; credit clearing NGN  -50,000,000   (balances at 0)
  USDC:  debit clearing USDC +3,000,000,000  ; credit agent B available -3,000,000,000 (balances at 0)
```

This keeps each asset independently balanced. No exchange rate is inferred from raw atomic units; valuation
and rate data are Phase 2 (`conversion` domain).

## 7. Concurrency

Every posting takes transaction-scoped advisory locks in a fixed sorted order: the idempotency key
(`asset-journal|org|kind|ref`), the reversal target key when reversing (`asset-journal-reversal|org|entry`),
and each affected owner/asset balance row (`asset-balance|org|kind|owner|asset`). It then reads the current balance, computes the exact new value and
writes the entry, postings and balances in one transaction. Concurrent debits of one balance serialise; the
losers see the updated balance and are refused if it is insufficient. Duplicate references serialise on the
idempotency key, so one entry is created and the rest return it as `duplicate: true`. Proven against
PostgreSQL 16 with `DB_POOL_MAX=8` in `tests/asset-concurrency.postgres.test.ts`.

## 8. Backward compatibility

- No existing migration was edited; `0019` is additive. `scripts/migration-upgrade-check.mjs` brings a
  scratch database to `0009`, writes legacy records, applies every later migration (including `0019`) and
  proves counts, captured amount, balance, ledger provenance, attribution and the new tables/seed/triggers.
- Existing signing domains, receipts v1/v2, ledger entries, positions, settlement leases and webhook handling
  are untouched. The full existing suite runs unchanged against the same database.
- The only change outside new files is `tsconfig.json` excludes for `video/`, `agent/` and `.agents/` (the
  film and installed skill packs are not part of the Next.js typecheck) and a test-isolation fix in
  `tests/concurrency.postgres.test.ts` (truncate `paypal_events`/`paypal_calls` in `beforeEach`). Both are
  documented in the implementation report.

**Stage 2 bridge (migration `0023`):** `legacy_usd_bridge` records one bridged legacy agent account per row. `postLegacyUsdBridge` posts the deterministic opening `legacy-usd-opening:<agent>` once under an organization lock; unique indexes and the composite FK to `journal_entries(id, org_id)` prevent a second opening. `unifiedReconciliation` counts a bridged owner from the asset journal only and an unbridged legacy owner from legacy only, and reports `naiveBothBooksAtomic` only as the wrong sum that double counting would produce. See `docs/TRANSACTION_IDENTITY.md`.

**Stage 3 mirrors:** new legacy USD agent balance movements for bridged accounts post a balanced `fiat:USD` journal entry in the same transaction under `legacy-usd-mirror:<legacy ledger row id>`; unbridged accounts are lifted once by the bridge. Post-bridge asset-only activity is allowed. See `docs/TRANSACTION_IDENTITY.md`.

## 9. Next milestone (Phase 2)

Build the provider-neutral conversion domain on top of this layer: quote interface with time-bound quotes,
deterministic conversion authorization, a conversion state machine (`QUOTED` … `SETTLED`/`IN_DOUBT`),
reservation and destination credit rules, conversion receipts, and a deterministic mock conversion provider
that posts multi-asset journal entries through `postJournalEntry`. Acceptance: no claim of external movement
from a conversion; no destination credit before provider confirmation; expired/changed quotes refused;
per-asset journal balance and reconciliation hold under failure injection and real-Postgres concurrency.
Do not connect a live provider until that passes.
