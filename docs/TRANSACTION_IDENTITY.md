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
| Proof | `/api/proof/<root>/<spend>` | `/api/proof/conversion/<conversionId>` (signed-only conversion evidence) |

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
  difference (journal already above legacy), a broken/reversed/missing opening entry, and a legacy change that
  has no mirrored journal entry (`bridged_changed`); a second opening is never posted. Asset-journal-only
  activity after the bridge (conversion, transfer, spending) is allowed and does not invalidate the bridge.
- **One-count proof in reconciliation:** `unifiedReconciliation` now returns `bridgeRecords` and `doubleCount`.
  A bridged account is counted from the asset journal only; an unbridged legacy account is counted from legacy
  only. `authoritativeUsdAtomic = legacyCountedMinor + assetJournalCountedAtomic` (asset journal excludes
  unbridged legacy agents). `naiveBothBooksAtomic` is reported only to show what double counting would produce;
  it is never used as a liability. `doubleCounted` is true (and an error finding is added) only if an agent
  appears in both counted sets. Liquidity coverage now compares `authoritativeUsdAtomic` with attributed
  provider positions.
- **Bridge entry checks:** reconciliation verifies every bridge row against its opening journal entry. Missing,
  reversed or metadata-mismatched entries are errors (`bridge_entry_missing`, `bridge_entry_reversed`,
  `bridge_entry_mismatch`). An orphan bridge record is a warning (`legacy_bridge_orphaned`). A legacy change
  that is not covered by a mirror is `legacy_bridged_balance_changed`. Negative or invalid legacy balances are
  listed in `doubleCount.invalidLegacyAgents` and never reduce the authoritative USD total.
- **Operator route:** `POST /api/accounting/bridge/legacy-usd` (operator bearer `ENVELOPE_OPERATOR_SECRET`, 503 when
  unset, 403 without it) runs the bridge for the organization named in the body. It moves no provider money and
  changes no legacy account or ledger row.
- **Tests:** pure tests for bridged/changed planning and the route classification; real-PostgreSQL tests for
  posting, repeat idempotency, concurrent calls (one posts, one duplicate, one entry), mixed bridged/unbridged
  double-count arithmetic, post-bridge change refusal, diverged-balance refusal and reversed opening entry
  detection.

## Stage 3: mirrored live USD account movements

`lib/accounting/legacy-mirror.ts` mirrors new legacy USD agent balance movements into the asset journal for
**bridged** accounts, inside the same database transaction as the legacy ledger insert. Each mirrored row posts
one balanced `fiat:USD` journal entry under the deterministic reference `legacy-usd-mirror:<legacy ledger row id>`
with metadata `{ mirror: "legacy-usd-mirror-v1", agent, ledgerId, legacyKind, legacyRef, rail, deltaMinor }`.
A credit to the agent debits the rail clearing account `asset:provider:<rail>:fiat:USD` and credits the agent's
available bucket; a debit does the opposite. One legacy USD minor unit is one atomic unit.

Wired live paths: held-account capture income, internal book transfers (`transfer_out`/`transfer_in`), card
charges, payouts/withdrawals, payout reversals, refunds and refund reversals. Unbridged accounts and non-USD
currencies are not mirrored: unbridged balances are lifted once by the controlled opening bridge. External
provider positions (`position_entries`) stay in their own book; this loop closes the internal USD account
liability only.

Post-bridge bridge validity uses the mirrored delta: expected legacy balance = opening legacy amount + sum of
mirrored deltas for the agent. An asset-only change (conversion, asset transfer) is valid. A legacy balance
change without a matching mirror stays `bridged_changed` and is refused. `unifiedReconciliation` still counts a
bridged owner from the asset journal only, so mirrored flows are never counted twice.

For a focused payment, the owning organization's proof graph also shows each mirror entry as an
`Asset journal` node with its reference, legacy row, clearing rail and a recomputed debit/credit balance
check. The payment's `transaction.accounting.journalEntryIds` names those entries. The public projection
hides the journal nodes and strips the accounting ids, because mirrored rows expose payee balances.

**Tests:** `tests/legacy-mirror.postgres.test.ts` covers a simulated PayPal capture, book transfer, payout
and refused-payout reversal, card charge, refund and refused-refund reversal for bridged accounts. Each
case proves the journal entry balances, the mirror is idempotent, legacy and asset balances agree, the
bridge stays valid and the objective count does not double count. It also checks the organization proof
graph shows the mirror entry as balanced while the public projection hides it. `tests/conversion-authority.postgres.test.ts` runs the bridge →
signed-agent conversion loop. `tests/migrations-0023-0024.postgres.test.ts` checks the new schema constraints and
RLS. All three require `TEST_DATABASE_URL` (real PostgreSQL).

## Next Stage 3/4 items

1. **Asset-aware authority** is implemented for conversions (`lib/conversion/authority.ts`): signed chain,
   attenuation, intent, per-block aggregate budget under an authority lock, and `POST /api/conversions/agent`.
2. **Live PayPal flows in the asset journal** now cover internal USD agent balance movements for bridged
   accounts, and mirrored entries are wired into the organization's payment proof graph. Remaining: reconcile
   provider-position fee/float accounts with asset-journal provider accounts, mirror non-USD legacy flows
   (no mapping exists yet), and add a public signed-only conversion receipt proof.
3. **Fees and float:** fee exposure is visible in the position and reconciliation, but no fee rate is inferred;
   fee recovery or a provider-specific reserve needs real provider data.
