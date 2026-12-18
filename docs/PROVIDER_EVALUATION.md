# First fiat/stablecoin provider evaluation (Phase 3)

## Scope and evidence

Desk research from the Phase 1 research record (official documentation retrieved December 2026). No
credentials, sandbox keys, partnership agreement or live account exist in this repository. No live provider
call was made. This document compares the two candidate providers and records what was built and what is
blocked.

| Criterion | Yellow Card | Flutterwave |
|---|---|---|
| Business onboarding feasibility | Approval-gated: intro call, pre-integration form, KYB documents, AML review, signed partnership agreement. Not self-serve. | API keys and a live production-approved F4B account; mock transfers documented. Stablecoin sandbox flow not clearly confirmed. |
| Nigerian support | Yes: NGN bank-transfer rails (receive/send). | Yes: NGN listed as eligible conversion fiat. |
| NGN support | Yes, core market. | Yes, eligible conversion fiat (also USD, GBP, EUR, GHS shown). |
| Stablecoin pairs | Crypto deposits, external-wallet withdrawals, conversion to local fiat; NGN→USDT direct settlement; crypto-send reference lists USDC ERC-20/Stellar and USDT TRC-20. Not established that every coin/network works with NGN. | Stablecoin guide separates funding a stablecoin wallet by converting eligible fiat from transferring stablecoins to an external wallet. Cross-stablecoin transfer (e.g. USDC→USDT) stated unsupported. |
| Network coverage | Narrower/different from Envelope's registry (e.g. Stellar, TRC-20); Solana USDC support not confirmed for NGN conversion. | Networks listed: Solana (USDT/USDC), Ethereum (USDT/USDC/RLUSD), Base (USDC), Polygon (USDT/USDC). |
| Sandboxes | Sandbox keys follow approval and signed agreement. | Testing docs reference mock transfers; stablecoin-specific sandbox flow not clearly confirmed. Live account approval required. |
| Actual API capability | African rails, channels API, crypto conversion reference, direct settlement. | Payout/outflow API including stablecoin guide, separate conversion vs external payout steps. |
| Transaction fees | Not verified publicly for our use case. | Not verified publicly for our use case. |
| Settlement guarantees | Not verified; depends on agreement. | Not verified; depends on approval/account terms. |
| Customer-account requirements | KYB/AML and signed agreement. | Production-approved account, API keys, IP allowlisting, funds. |
| Compliance responsibilities | Provider onboarding/AML; Envelope still needs licensing/legal review in Nigeria (CBN circular 5 Nov 2026 noted in the Phase 1 research). | Same: partner approval does not transfer Envelope's regulatory responsibility; legal review required. |
| Fit with Envelope's first use case | Strong NGN rails and direct NGN→USDT settlement, but onboarding is commercial/relationship-gated and Solana USDC pair not confirmed. | Documented separation of conversion and external payout matches the Phase 2 architecture; Solana and Base USDC are listed networks; onboarding requires live approval. |

## Decision

**Flutterwave is selected as the first integration candidate** because its documented split between
funding/conversion and external stablecoin transfer fits the Phase 2 conversion boundary, and its listed
networks include Solana USDC and Base USDC already in Envelope's asset registry. Yellow Card remains a second
candidate; it is not integrated now.

## What was implemented (adapter boundary and contract tests)

- `lib/conversion/flutterwave-provider.ts`:
  - config comes only from explicit environment variables (`FLUTTERWAVE_CLIENT_ID`,
    `FLUTTERWAVE_CLIENT_SECRET`, `FLUTTERWAVE_BASE_URL`; sandbox by default);
  - live mode is refused unless legal/partner approval and `ENVELOPE_ALLOW_LIVE_CONVERSIONS=1` are present;
  - explicit candidate pair allow-list: `fiat:NGN ↔ stablecoin:USDC:solana` (exact asset ids);
  - fail-closed status mapping: only explicit `SETTLED`/`COMPLETED` can credit; unknown statuses become
    incomplete or IN_DOUBT, never settled;
  - wire transport is injected (`FlutterwaveTransport`); no unverified endpoint or auth flow is guessed.
- `tests/flutterwave-provider.test.ts`: config gates and response mapping against a fake transport.
- `tests/flutterwave-conversion.test.ts`: offline end-to-end quote → authorize → reserve → settle through the
  conversion service and asset journal with fixture payloads; receipt and provider metadata say `sandbox` and
  `live: false`, label says "adapter boundary only".
- Registered as `flutterwave` in the conversion provider registry; without an approved wire transport it
  refuses with `PROVIDER_NOT_CONFIGURED` and never falls back to the mock provider.

## What is blocked and not claimed

- **No live Flutterwave sandbox test was run.** There are no credentials, no approved account, no written
  onboarding approval and no verified endpoint/auth details in this repository. The Phase 3 requirement of a
  "complete sandbox-tested vertical slice" is therefore **not met**; what is delivered is the adapter
  boundary, safety gates, contract fixtures and service integration.
- No live conversion, custody, deposit or withdrawal is added.
- Before any sandbox or live use: obtain Flutterwave account/API credentials, confirm exact conversion
  endpoints, request/response schemas, idempotency contract, webhook signature verification and
  settlement/reversal guarantees, implement the wire transport, run sandbox acceptance tests, and complete
  Nigerian legal/compliance review (CBN circular).
- RLUSD is not registered in the asset registry; Flutterwave's listing does not verify its identity for us.
