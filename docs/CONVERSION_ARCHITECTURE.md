# Conversion architecture (Phase 2) and state machine

Phase 2 adds a provider-neutral conversion domain on top of the Phase 1 asset journal. It proves the full
operation through a deterministic mock provider. It does not integrate a live provider.

## 1. What is implemented

- **Domain model:** `conversion_quotes` (immutable), `conversions` (state machine snapshot + authorization
  bounds + provider facts + signed receipt), `conversion_events` (append-only transition/provider log).
  Migration `0021_conversion_domain.sql`. All org-scoped, RLS enabled.
- **Provider-neutral quote interface:** `ConversionProvider` (`getQuote`, `execute`, `readBack`) with explicit
  `live`, `mode` and capability/pair declarations. A pair not declared by the provider is refused before a call.
- **Quote validation:** exact integer arithmetic only (`lib/conversion/validation.ts`):
  `fee < from`, `to = floor((from - fee) * rateNumerator / rateDenominator)`, `0 < minTo <= to`, known asset
  ids, exact network/mint identity, supplier pair support, unexpired timestamp and bounded slippage. A quote
  carries a SHA-256 `fingerprint` over all financial fields.
- **Authorization:** `authorizeConversion` binds owner `(kind, id)`, reference, expected quote fingerprint,
  optional source/destination asset allow-lists, maximum source amount, maximum fee, minimum destination
  amount and maximum slippage. Expired or changed quotes are refused. A quote can be authorized once; a
  reference is unique per organization.
- **Reservation:** `reserveConversion` moves the full source amount from the owner's `available` bucket to
  `reserved` through the asset journal, under a conversion advisory lock, before any provider call.
- **Execution:** `executeConversion` resolves the provider and checks its `execute` capability before moving
  `RESERVED → SUBMITTED`; an unavailable provider or missing capability leaves the conversion `RESERVED`. It
  commits `SUBMITTED`, calls the provider **outside** any database transaction, then applies the result under a
  conversion lock. A thrown provider error is treated as an unknown outcome (`IN_DOUBT`) unless it is a clear
  preflight refusal. Repeating execution never calls the provider twice; the caller uses `readConversion`.
- **Settlement:** only an explicit settled result with a received amount at or above
  `max(quote.minTo, authorized minTo)`, an actual fee and a provider reference credits the destination. A
  missing field or a changed provider reference parks in `REVIEW_REQUIRED`. Settlement posts one balanced
  journal entry per asset (`conversion:<id>:settle`) and issues a signed `envelope-conversion-receipt/1`
  receipt.
- **Read-back and recovery:** `readConversion` queries the provider for `SUBMITTED`, `PENDING`, `CONFIRMING`,
  `IN_DOUBT` and `SETTLED` conversions. Pending/confirming never credits destination. Timeout and lost
  response park in `IN_DOUBT` and keep the reservation. Rejected/failed releases the reservation. Reversal
  after settlement posts a reversal entry and releases the restored reservation.
- **Deterministic mock provider:** `MockConversionProvider` has fixed exact rate pairs, fixed fee/slippage,
  injectable clock and failure scenarios.
- **Conversion receipts:** signed with the gateway Ed25519 key. The receipt separates `offline` (what the
  signature and quote fingerprint prove) from `external` (what only the provider can confirm) and states that
  a valid signature does not prove the provider moved money.

## 2. State machine

| State | Meaning | Allowed next steps |
|---|---|---|
| `QUOTED` | Quote stored; no owner bound | `AUTHORIZED`, `EXPIRED` |
| `AUTHORIZED` | Owner, bounds and reference bound; no funds moved | `RESERVED`, `EXPIRED` |
| `RESERVED` | Source amount in the owner's reserved bucket | `SUBMITTED`, `EXPIRED` |
| `SUBMITTED` | Provider call started; outcome not known yet | `PENDING`, `CONFIRMING`, `SETTLED`, `IN_DOUBT`, `REJECTED`, `FAILED`, `REVERSED`, `REVIEW_REQUIRED` |
| `PENDING` / `CONFIRMING` | Provider accepted and is still processing; reservation kept | `CONFIRMING`, `SETTLED`, `IN_DOUBT`, `REJECTED`, `FAILED`, `REVERSED`, `REVIEW_REQUIRED` |
| `IN_DOUBT` | Timeout, lost response, or not found; reservation kept | `SETTLED`, `PENDING`, `CONFIRMING`, `REJECTED`, `FAILED`, `REVERSED`, `REVIEW_REQUIRED` |
| `SETTLED` | Destination credited once; signed receipt stored | `REVERSED` or `REVIEW_REQUIRED` (reversal blocked) |
| `EXPIRED` | Quote expired before reservation/execution; funds released if reserved | terminal |
| `REJECTED` / `FAILED` | Provider refused/failed; reservation released | terminal |
| `REVERSED` | Provider reversal applied; settlement reversed and source released | terminal |
| `REVIEW_REQUIRED` | Incomplete result, fee above authorization, slippage outside tolerance, mismatched provider reference, or reversal blocked by spent destination | operator review only |

Locked states (`SETTLED`, `EXPIRED`, `REJECTED`, `FAILED`, `REVERSED`, `REVIEW_REQUIRED`) are never downgraded
by a late or out-of-order provider result. Destination credit and the settlement journal entry are idempotent
(`conversion:<id>:settle`), so duplicate callbacks/read-backs cannot credit twice.

## 3. Journal mapping on settlement

Source asset (`from`):

- debit owner `reserved` liability `+fromAmount` (reserved balance falls to zero)
- credit `clearing:conversion:<fromAsset>` `-(fromAmount - actualFee)`
- credit `income:conversion:fees:<fromAsset>` `-actualFee` (when fee > 0)

Destination asset (`to`):

- debit `clearing:conversion:<toAsset>` `+received`
- credit owner destination `available` liability `-received`

Each asset balances to zero independently. The settlement metadata records the conversion id, provider,
provider reference, quote fingerprint, exact rate, received amount, actual fee, protected minimum and
slippage. A rejected/failed conversion posts a `release` entry returning reserved funds to available; a
settled reversal posts a `reversal` entry and a `release` entry.

## 4. Service API (`lib/conversion`, re-exported from `lib/conversion/index.ts`)

| Function | Purpose |
|---|---|
| `requestQuote({orgId, providerId?, fromAssetId, toAssetId, fromAmountAtomic})` | Calls the provider, validates the quote exactly, stores quote + conversion in `QUOTED` and returns both. |
| `authorizeConversion({orgId, quoteId, ref, owner, expectedQuoteFingerprint?, bounds?, scope?})` | Validates bounds/scope/fingerprint/expiry; moves to `AUTHORIZED`. |
| `reserveConversion({orgId, conversionId})` | Posts the journal reserve entry and moves to `RESERVED`; idempotent. |
| `executeConversion({orgId, conversionId})` | Moves to `SUBMITTED`, calls provider outside the transaction, applies the result. |
| `readConversion({orgId, conversionId})` | Calls provider read-back and applies result (settle/release/park). |
| `conversionById` / `conversionByRef` / `conversionsFor` / `conversionEventsFor` | Org-scoped reads. |
| `verifyConversionReceipt(receipt)` | Verifies the receipt's Ed25519 signature. |
| `validateProviderQuote`, `quoteFingerprint`, `expectedToAtomic` | Pure validation helpers. |
| `MockConversionProvider` | Deterministic simulator with scenario, clock and read-back queue hooks. |
| `getConversionProvider` / `registerConversionProvider` / `listConversionProviders` | Provider registry; unknown ids refuse. |

Amounts are atomic integer strings (`bigint` internally) or decimal strings only at edges. A JavaScript
number is never accepted as money.

## 5. Failure scenarios covered by tests

`tests/conversion-validation.test.ts`, `tests/conversion.test.ts` and
`tests/conversion-concurrency.postgres.test.ts` cover: valid quote; expired before authorization,
reservation and execution; changed quote fingerprint and changed provider quote; invalid asset; unsupported
pair; wrong network; fee above authorized bound and provider fee above quote; slippage outside tolerance;
provider refusal; timeout; lost response; pending/confirming with delayed confirmation; partial provider
result; out-of-order stale result after settlement; mismatched provider reference; reversal after settlement;
reversal blocked when destination funds were spent; duplicate execution; destination credited once;
concurrent reservations and concurrent executions on real PostgreSQL; cross-tenant refusal.

## 6. Limits and honesty

- The mock provider is a simulator (`mode: "mock"`, `live: false`). No provider was contacted.
- No HTTP API, SDK or UI exposes conversion yet; the service API is server-side only.
- `REVIEW_REQUIRED` states require an operator workflow (not implemented in Phase 2).
- A quote is single-use; there is no partial fill or multi-provider routing.
- Live conversion requires a provider with credentials/approval and legal review (see
  `docs/PROVIDER_EVALUATION.md`).
