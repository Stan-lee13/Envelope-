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

## Next Stage 2 items

1. **Post the legacy USD bridge (controlled migration).** Review the preview against real accounts, then post
   opening entries with the deterministic references in one idempotent, verified migration and prove a
   transaction cannot be counted in both books. Until then the journal remains authoritative for conversions and
   internal asset balances only.
2. **Asset-aware authority.** The signed Envelope carries fiat-style caps. Autonomous agent conversions and
   non-fiat agent spending need a versioned, signed authority that names asset, network, provider and fee ceiling
   (Stage 8.2 / 4.3), before any autonomous agent conversion route is exposed.
3. **Fees and float:** fee exposure is visible in the position and reconciliation, but no fee rate is inferred;
   fee recovery or a provider-specific reserve needs real provider data.
