# Transaction identity and Stage 2 status

`lib/accounting/transaction.ts` defines `envelope-transaction/1`, one deterministic identity per financial
operation across the layers that record it.

| Field | Payment (`payment:<spendId>`) | Conversion (`conversion:<conversionId>`) |
| --- | --- | --- |
| Authority | root id, spend id, chain block ids | authorizedBy (session user); no Envelope chain yet |
| Owner | agent leaf block | organization or agent from the conversion |
| Provider | rail name and provider references (capture, payout, item, payout transaction, refund) | provider id and provider reference |
| Accounting | journal entry ids — currently empty: PayPal flows do not post to the multi-asset journal yet | reserve, release, settlement and reversal journal entry ids |
| Receipt | receipt version, signing gateway, whether signed | conversion receipt version, gateway, whether signed |
| Proof | `/api/proof/<root>/<spend>` | null (conversion evidence is the signed receipt and event trail) |

Rules:

- The id is deterministic from the operation id. It is never random and never changes.
- A missing link is `null` or empty. Nothing is invented or inferred.
- `publicTransactionIdentity` removes the organization id, provider references, journal entry ids and session
  authorizer. It is what `GET /api/proof/:root/:spend` returns to unauthenticated and cross-organization callers.
- The identity is read-only. It is computed from existing rows; it writes no record and moves no money.

## What this proves and what it does not

The identity proves that a payment or conversion is traceable to one reference. It does not prove settlement or
make two accounting books agree. A payment's `accounting.journalEntryIds` stays empty until a safe journal
integration exists for that rail. It is shown as empty on purpose, not filled with a guessed entry.

## Unified reconciliation and liquidity guard (Stage 2, second slice)

- **Read-only unified reconciliation** (`lib/accounting/bridge.ts`, `GET /api/accounting/reconciliation`): compares
  the three books for one organization side by side — legacy internal (`accounts.balance_minor`, `ledger`),
  attributed provider positions (`position_entries`), and the asset journal (`asset_balances` plus
  `reconcileAssetJournal`). It posts nothing, nets nothing and merges nothing. Every difference is a finding
  (`error`, `warning` or `info`) with `ok` false when any error exists.
- **Legacy USD bridge preview:** `planLegacyUsdBridge` / `previewLegacyUsdBridge` define the canonical mapping
  `legacy agent account USD minor units → asset owner { agent, agent } on fiat:USD` (2 decimals, so 1 minor unit =
  1 atomic unit) and the deterministic opening reference `legacy-usd-opening:<agent>`. A legacy balance that is not
  in the journal is shown as `opening_needed` with `write: "none"`; the preview never posts the entry. The
  route exposes the preview so the mapping can be reviewed against real data before any migration writes true.
- **Minimum liquidity buffer:** `ENVELOPE_LIQUIDITY_BUFFER_<CURRENCY>_MINOR` (fallback
  `ENVELOPE_LIQUIDITY_BUFFER_MINOR`) is subtracted from spendable liquidity before a payout
  (`assessLiquidity` in `lib/accounting/liquidity.ts`). Unset means zero; a malformed value fails closed (503).
  No fee rate or reserve percentage is inferred. Recorded fees still sit in their own `fee` bucket.
- **Operator view:** the same route returns deployment-wide positions and totals only when the request carries
  the operator bearer secret (`ENVELOPE_OPERATOR_SECRET`), labelled `scope: "deployment"`.

## Controlled legacy USD bridge (Stage 2, third slice)

- **Table `legacy_usd_bridge`** (migration `0023_legacy_usd_bridge.sql`, RLS enabled, added to
  `REQUIRED_RLS_TABLES`): one row per bridged legacy agent account. Unique indexes on `(org_id, agent)`,
  `(org_id, opening_ref)` and `opening_entry_id` plus the composite FK to `journal_entries(id, org_id)` make a
  second opening entry for the same account impossible and tie the bridge row to the same organization.
- **`postLegacyUsdBridge({ orgId, actor })`** (`lib/accounting/bridge.ts`): one transaction under the organization
  lock. For each unbridged legacy account with a positive difference it posts one balanced funding opening entry
  from the operator USD source to asset owner `{ agent, agent }` on `fiat:USD`, under the deterministic reference
  `legacy-usd-opening:<agent>`, with metadata `{ bridge: "legacy-usd-v1", agent, legacyAtomic }`. It then inserts
  the bridge row and replans inside the same transaction; an unfinished row rolls everything back. Repeating the
  call posts nothing and returns `duplicate: true`. It refuses negative/invalid legacy balances, a negative
  difference (journal already above legacy), and a changed balance after bridging (`bridged_changed`); a second
  opening is never posted.
- **One-count proof in reconciliation:** `unifiedReconciliation` now returns `bridgeRecords` and `doubleCount`.
  A bridged account is counted from the asset journal only; an unbridged legacy account is counted from legacy
  only. `authoritativeUsdAtomic = legacyCountedMinor + assetJournalCountedAtomic` (asset journal excludes
  unbridged legacy agents). `naiveBothBooksAtomic` is reported only to show what double counting would produce;
  it is never used as a liability. `doubleCounted` is true (and an error finding is added) only if an agent
  appears in both counted sets. Liquidity coverage now compares `authoritativeUsdAtomic` with attributed
  provider positions.
- **Bridge entry checks:** reconciliation verifies every bridge row against its opening journal entry. Missing,
  reversed or metadata-mismatched entries are errors (`bridge_entry_missing`, `bridge_entry_reversed`,
  `bridge_entry_mismatch`). A post-bridge legacy change is `legacy_bridged_balance_changed`.
- **Operator route:** `POST /api/accounting/bridge/legacy-usd` (operator bearer `ENVELOPE_OPERATOR_SECRET`, 503 when
  unset, 403 without it) runs the bridge for the organization named in the body. It moves no provider money and
  changes no legacy account or ledger row.
- **Tests:** pure tests for bridged/changed planning and the route classification; real-PostgreSQL tests for
  posting, repeat idempotency, concurrent calls (one posts, one duplicate, one entry), mixed bridged/unbridged
  double-count arithmetic, post-bridge change refusal, diverged-balance refusal and reversed opening entry
  detection.

## Next Stage 2/3 items

1. **Asset-aware authority.** The signed Envelope carries fiat-style caps. Autonomous agent conversions and
   non-fiat agent spending need a versioned, signed authority that names asset, network, provider and fee ceiling
   (Stage 8.2 / 4.3), before any autonomous agent conversion route is exposed.
2. **Live PayPal flows in the asset journal.** The bridge lifts existing USD balances into the journal. New
   captures, payouts, refunds and fees still post to the legacy books and `position_entries`; wiring those live
   events into the asset journal under shared idempotent references is the next vertical loop (Stage 3).
3. **Fees and float:** fee exposure is visible in the position and reconciliation, but no fee rate is inferred;
   fee recovery or a provider-specific reserve needs real provider data.
