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

## Next Stage 2 items

1. **Safe PayPal journal integration.** The legacy `position_entries` and `ledger` records are the current books
   for PayPal flows. The multi-asset journal is not yet authoritative for them. Before posting captures, payouts or
   refunds to the asset journal, define the canonical owner/account mapping and the opening entries, then prove a
   transaction is not counted in both systems. Until then, the journal remains authoritative for conversions and
   internal asset balances only.
2. **Provider fee and liquidity accounting.** Fees are recorded on the provider position (`postFee`) and read
   during statement reconciliation, but there is no reserved fee buffer or minimum liquidity rule. Add those with
   real provider data, not invented rates.
3. **Unified reconciliation.** Report legacy ledger balances, provider positions and asset journal balances side
   by side, with explicit discrepancies and attribution. Do not net or merge them silently.
4. **Asset-aware authority.** The signed Envelope carries fiat-style caps. Autonomous agent conversions and
   non-fiat agent spending need a versioned, signed authority that names asset, network, provider and fee ceiling.
