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

## 3a. HTTP API and UI (Stage 5)

All routes are session routes: the organization comes from the server-validated session, never the body. The
route policy in `lib/api/route-policy.ts` names each permission and `lib/api/next.ts` enforces it.

| Route | Permission | What it does |
| --- | --- | --- |
| `GET /api/conversions` | `conversion.read` | The caller organization's conversions. |
| `GET /api/conversions/:id` | `conversion.read` | One conversion, its event trail, provider facts and receipt-signature check. |
| `GET /api/conversions/assets` | `conversion.read` | Canonical asset registry (exact decimals, status, provider support). |
| `GET /api/conversions/providers` | `conversion.read` | Each registered provider: configured or not, mode (mock/sandbox/live), declared capabilities. |
| `POST /api/conversions/quotes` | `conversion.quote` | Calls the provider for a quote and stores a `QUOTED` conversion. Moves no money. |
| `GET /api/conversions/quotes/:id` | `conversion.read` | One immutable quote, org-scoped; another org's quote is 404. |
| `POST /api/conversions/:id/authorize` | `conversion.authorize` | Human authorization. Owner is forced to the session organization, `authorizedBy` to the user, and the exact quote fingerprint must match. |
| `POST /api/conversions/:id/reserve` | `conversion.execute` | Posts the asset-journal reserve entry. Idempotent. |
| `POST /api/conversions/:id/execute` | `conversion.execute` | Calls the provider outside the transaction. Uncertain outcomes park `IN_DOUBT` and keep the reserve. |
| `POST /api/conversions/:id/readback` | `conversion.readback` | Explicit, rate-limited provider read-back. A thrown/unavailable read keeps the reserve. |
| `GET /api/conversions/reviews` | `conversion.read` | Exception reviews of the caller's organization (proposal, evidence, decision). |
| `POST /api/conversions/:id/reviews` | `conversion.review.propose` | Proposes returning reserved source funds of an `IN_DOUBT` or `REVIEW_REQUIRED` conversion, with a reason and recorded evidence. Moves no money. |
| `POST /api/conversions/reviews/:id/decide` | `conversion.review.approve` | Approves or rejects an open proposal. The proposer can never decide it. Approval releases only the reserve and sets the conversion to `FAILED` (`RELEASED_BY_REVIEW`). |

**Production guard:** `requestQuote`, `authorizeConversion`, `reserveConversion` and `executeConversion` refuse
a non-live provider when `NODE_ENV=production` (`LIVE_PROVIDER_REQUIRED`, 503). The guard runs before any state
or funds change. The mock provider stays available for local development and tests only.

**Two-person exception review:** migration `0022_conversion_reviews.sql` adds `conversion_reviews` (RLS
enabled, in `REQUIRED_RLS_TABLES`). A proposal needs a reason and recorded evidence (10–500 characters each).
At most one proposal can be open per conversion. The approver must be a different user from the proposer,
whatever their role. Approval posts a release journal entry for the reserve, marks the conversion `FAILED` with
both identities and the evidence in the event log, and never marks it `SETTLED`. A conversion that is settled,
or was settled before, is refused (`NOT_RELEASABLE`). A proposal becomes stale if the conversion changed before
decision (`REVIEW_STALE`).

**No agent route:** an autonomous agent conversion needs explicit, asset-aware delegated authority. The signed
Envelope currently carries fiat-style caps only, so an agent cannot convert through this API. Human session
authorization is required until that authority extension exists.

**Review roles:** `conversion.review.propose` is held by owner, admin and finance; `conversion.review.approve`
is held by owner and approver only, and counts as a money permission (a suspended organization is refused).
The server enforces the two-person rule per user. No route accepts "SETTLED".

**Transaction identity:** `GET /api/conversions/:id` includes `transaction` (`envelope-transaction/1`, id
`conversion:<id>`) linking the organization, authorizer, provider references, journal entry ids and receipt
metadata. See `lib/accounting/transaction.ts` and `docs/TRANSACTION_IDENTITY.md`.

**UI:** `app/conversions/view.tsx` shows the asset and provider mode clearly, requests a quote, requires the
person to enter a reference, shows the full quote (pay, fee, receive, protected minimum, atomic rate, slippage,
expiry, fingerprint), then walks `authorize → reserve → execute → read-back`, with the event trail and receipt
signature check. Mock, sandbox and live modes are labelled separately.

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
