# Provider independence audit

Phase 2 deliverable: audit the existing domain model and map what is already provider-neutral, what is PayPal-shaped, and what must be migrated before Envelope can be sold as a provider-independent control plane.

No code was changed in this phase. This document is the map the implementation work will follow.

## 1. Executive summary

- The authority engine (signed envelopes, narrowing, aggregate budget enforcement, revocation) is already provider-neutral. It does not import any provider.
- The financial execution boundary (`lib/rails/`) is provider-neutral in contract. Only `lib/rails/paypal-rail.ts` imports `lib/paypal/*`. The engine imports `rail()` only.
- The accounting layers (`lib/accounting/`, `lib/assets/`) are provider-neutral in structure but default to `paypal`/`USD` and have no second rail proven in production.
- The Concordium subsystem (`lib/concordium/`) is a separate payment path with its own identity, settlement, and x402 logic. It is not wired into the authority engine or the asset journal.
- The conversion domain (`lib/conversion/`) is provider-neutral in contract but the only adapter (Flutterwave) uses an injected transport and has no live sandbox test.
- The SDK (`sdk/`) and MCP server (`scripts/mcp.ts`) still use PayPal-shaped concepts in types and methods.
- Auth, organizations, and RLS exist (Milestone 4) but are not yet wired into every treasury and account surface.

**Conclusion:** The core authority and budget logic is already provider-neutral. The work ahead is not a rewrite of the engine. It is (a) making the SDK and receipts provider-neutral, (b) wiring the Concordium and conversion subsystems into the common authority domain or clearly separating them, and (c) finishing auth and tenant isolation so a real customer can use it.

## 2. What is already provider-neutral

| Area | Location | Evidence |
|---|---|---|
| Signed authority and narrowing | `lib/envelope/core.ts` | Ed25519 signatures, `Caps`, `narrowingViolations`, `verifyChain`. No provider imports. |
| Aggregate budget enforcement | `lib/gateway/service.ts` (`admit`) | Advisory lock per root, reservation at every ancestor before any provider call. |
| Rail contract | `lib/rails/types.ts` | Capabilities, guarantees, `RailRef`, `Amount`, `RailError`. |
| Rail registry | `lib/rails/registry.ts` | `ENVELOPE_RAIL_PROVIDER`, `registerRail()`, unknown id is a hard error. |
| Engine imports | `lib/gateway/service.ts`, `bank.ts`, `books.ts`, `settlement.ts`, `proof.ts`, `auditor.ts` | All import `rail()` only. |
| Multi-rail accounting | `lib/accounting/` | Positions, liquidity, inter-rail refusal, treasury policy. Per rail and currency. |
| Multi-asset journal | `lib/accounting/journal.ts`, `lib/assets/` | Canonical asset registry, exact bigint arithmetic, immutable double-entry journal. |
| Conversion domain | `lib/conversion/` | Quote, authorization, reservation, settlement state machine. Provider-neutral contract. |
| Deployment modes | `lib/security/startup.ts`, `instrumentation.ts` | `browser-demo` and `server` modes, fail-closed startup. |
| Health reporting | `lib/api/handlers.ts` | Reports rail id, label, mode, capabilities, guarantees from the rail. |

## 3. What is PayPal-shaped

### 3.1 Database schema

| Column / table | Location | Status |
|---|---|---|
| `roots.authorization_id`, `roots.paypal_order_id` | `lib/db/schema.ts` | Holds `RailRef.id`. Column names are PayPal-shaped but values are neutral. |
| `roots.rail_provider` | `lib/db/schema.ts` | Neutral provenance column, default `paypal`. |
| `spends.capture_id`, `payout_batch_id`, `payout_item_id` | `lib/db/schema.ts` | Holds `RailRef.id`. Column names PayPal-shaped. |
| `spends.rail_provider` | `lib/db/schema.ts` | Neutral. |
| `transfers.payout_batch_id`, `rail_provider` | `lib/db/schema.ts` | Neutral provenance. |
| `paypal_calls`, `paypal_events` | `lib/db/schema.ts` | Provider-specific by design. Only the PayPal adapter writes them. |
| Receipt `paypal` field | `lib/db/schema.ts` | v1 signed field. Stays for compatibility. v2 adds a `rail` block alongside. |
| `ledger.rail`, `currency` | `lib/db/schema.ts` | Neutral dimensions, default `paypal`/`USD`. |

### 3.2 SDK

| File | PayPal-shaped concept | Notes |
|---|---|---|
| `sdk/src/types.ts` | `paypal` receipt block, `authorizationId`, `captureId`, `payoutBatchId` | v1 field names. Verifiers must accept both v1 and v2. |
| `sdk/src/gateway.ts` | Methods named around PayPal concepts (seal, spend, payout) | Method names are mostly neutral, but payloads carry PayPal-shaped ids. |
| `sdk/src/verify.ts` | Verifies v1 receipt shape | Must be extended for v2 `rail` block. |

### 3.3 Receipts and proof

| Area | Location | Status |
|---|---|---|
| Receipt `paypal` block | `lib/gateway/service.ts`, `lib/gateway/proof.ts` | v1 shape. `mode` now names the rail. |
| Proof graph | `lib/gateway/proof.ts` | Reads neutral `RailCall[]` from `rail().trail.calls()`. |
| Statement match | `lib/gateway/books.ts` | Provider-specific read, behind `reporting.statement`. |

### 3.4 API routes

| Route | Status |
|---|---|
| `POST /api/rails/webhook` | Neutral ingress. |
| `POST /api/paypal/webhook` | Alias for the PayPal path, kept for registered webhooks. |
| `POST /api/sweep` | Neutral sweep; uses rail capabilities. |
| `GET /api/health` | Reports rail id, label, mode, capabilities, guarantees. |
| `POST /api/envelopes/:id/paypal` | PayPal-shaped route name. Should be renamed to a neutral name in v2. |

### 3.5 Scripts and tests

| Area | Status |
|---|---|
| `scripts/sandbox-run.ts`, `approval-check.ts`, `statement-check.ts`, `events-check.ts`, `replay-delivery.ts`, `paypal-refund-capacity.ts` | PayPal-specific by design. New rails get their own scripts. |
| `scripts/mcp.ts` | Tool names are mostly neutral; some carry PayPal-shaped fields. |
| Test files referencing `lib/paypal/*` | Only `tests/trail-privacy.test.ts` imports from `lib/paypal/journal` directly. All other tests use `rail()` or the mock rail. |

## 4. Concordium subsystem

Location: `lib/concordium/` (14 files).

| File | Role |
|---|---|
| `config.ts` | Network and asset configuration. |
| `store.ts` | Settlement attempt persistence (migration `0029`). |
| `api.ts` | Concordium node API calls. |
| `facilitator.ts` | x402 facilitator integration. |
| `intent.ts` | Payment intent creation. |
| `seller.ts` | Merchant/seller logic. |
| `signer.ts`, `remote-signer.ts` | Transaction signing. |
| `authorization.ts` | Authorization checks. |
| `x402.ts` | x402 protocol handling. |
| `agent-card.ts`, `badge.ts`, `challenge.ts` | Agent identity and verification. |
| `safe-fetch.ts` | SSRF-hardened fetcher. |

**Status:** Implemented and tested (unit, PostgreSQL, concurrency, simulator). No live Concordium transaction has been verified. PLTs are refused before reservation (`ASSET_NOT_SETTLEABLE`). Direct-wallet roots require an explicit flag.

**Relationship to the authority engine:** The Concordium subsystem is separate. It has its own identity model, settlement flow, and x402 protocol. It is not wired into the signed envelope authority chain or the aggregate budget enforcement. It posts to the asset journal only for native CCD (`concordiumRegistryAssetId`).

**Required decision:** Either (a) wire Concordium payments into the common authority domain so that a Concordium payment is checked against the same envelope chain and budget, or (b) keep it as a separate execution adapter behind the rail contract. Option (b) is simpler and matches the directive. Option (a) is needed if customers want one authority layer across both PayPal and Concordium.

## 5. Conversion domain

Location: `lib/conversion/` (8 files).

| File | Role |
|---|---|
| `types.ts` | Conversion types and state machine. |
| `service.ts` | Conversion orchestration. |
| `authority.ts` | Conversion authority checks. |
| `registry.ts` | Provider registry. |
| `validation.ts` | Input validation. |
| `flutterwave-provider.ts` | Flutterwave adapter (injected transport). |
| `mock-provider.ts` | Mock conversion provider. |
| `index.ts` | Public exports. |

**Status:** Adapter boundary implemented. No live Flutterwave sandbox test. Candidate pair allow-list: `fiat:NGN ↔ stablecoin:USDC:solana`. Live mode refused unless legal/partner approval and an env flag are present.

**Relationship to authority:** The conversion domain has its own authority checks (`authority.ts`). It posts multi-asset journal entries through `postJournalEntry`. It does not yet share the envelope authority chain.

## 6. Multi-asset and accounting layers

| Layer | Location | Provider-neutral? |
|---|---|---|
| Asset registry | `lib/assets/registry.ts`, `assets` table | Yes. 12 seeded assets. |
| Amount arithmetic | `lib/assets/amount.ts` | Yes. BigInt only. |
| Accounting journal | `lib/accounting/journal.ts` | Yes. Per-org, per-asset, immutable. |
| Positions | `lib/accounting/positions.ts` | Yes. Per rail and currency. |
| Liquidity | `lib/accounting/liquidity.ts` | Yes. |
| Inter-rail | `lib/accounting/inter-rail.ts` | Yes. Refusal-first. |
| Treasury policy | `lib/accounting/policy.ts` | Yes. Pooled vs allocated. |
| Legacy bridge | `lib/accounting/legacy-mirror.ts` | Yes. Bridges old USD balances into the new journal. |
| Bridge/reconciliation | `lib/accounting/bridge.ts` | Yes. |

**Caveat:** The accounting layers are provider-neutral in structure but have only been exercised with `paypal` and `mock` rails. No second real rail has been connected. The `rail` dimension defaults to `paypal`. The `currency` dimension defaults to `USD`. The `custody` column reserves the name `safeguarded-partner` but no code writes it.

## 7. Authentication, organizations, and RLS

Location: `lib/auth/`, `lib/identity/`, `app/api/organizations/`, `app/api/invitations/`, `app/api/session/`.

| Area | Status |
|---|---|
| Organization membership | Implemented (Milestone 4). |
| Roles | Implemented. |
| RLS policies | Enabled on new tables (multi-asset). Operator grants are a manual step. |
| Per-object authorization | Implemented for some surfaces; not yet on every treasury and account page. |
| Principal keys | Still in browser local storage. Passkeys/KMS are a production blocker. |
| Gateway signing key | Sealed with an env secret. KMS is a production blocker. |
| Auditor token | Shared bearer token (`AUDITOR_SECRET`). Per-tenant tokens not yet. |

**Assessment:** Auth and RLS are the biggest gap between the codebase and a sellable product. The wedge buyer (agency owner) cannot put a public treasury URL in front of their finance team without this.

## 8. SDK

Location: `sdk/src/` (7 files).

| File | Role |
|---|---|
| `gateway.ts` | HTTP client over `lib/api/handlers.ts`. |
| `types.ts` | Request and response types, including PayPal-shaped receipt fields. |
| `verify.ts` | Offline verification of receipts, standings, promise notes. |
| `money.ts` | Integer-minor-unit rules. |
| `agent.ts` | Agent key management and request signing. |
| `errors.ts` | Error types. |
| `index.ts` | Public exports. |

**Status:** Not published on npm. 19 tests. Built and checked. v1 surface is PayPal-shaped in receipt fields.

**Required work for provider independence:** Define a v2 receipt with a `rail` block alongside the v1 `paypal` block. Keep v1 verifiers working. Publish on npm only after the v2 surface is defined.

## 9. MCP server

Location: `scripts/mcp.ts`.

| Aspect | Status |
|---|---|
| Tool count | 15 tools (6 read, 9 act). |
| Auditor role | 10 read-and-propose tools, no agent key. |
| Transport | Stdio only. No HTTP transport. |
| Tool names | Mostly neutral. Some carry PayPal-shaped fields. |
| Read/write separation | Reads are free, writes are signed, proposals are not payments. |

**Required work:** Add a v2 tool set that uses neutral receipt fields. Keep v1 tools working for compatibility.

## 10. API route policies

Location: `lib/api/route-policy.ts`, `lib/api/handlers.ts`, `lib/api/next.ts`.

| Aspect | Status |
|---|---|
| Route policy | Centralized in `route-policy.ts`. |
| Handler pattern | One plain function per endpoint, wrapped for server or called in browser. |
| Provider-specific ingress | `POST /api/paypal/webhook` (alias) and `POST /api/rails/webhook` (neutral). |
| Deployment mode gating | Server routes refuse real operations in browser-demo mode with 503. |

**Assessment:** The route layer is already well-structured for provider independence. The main work is renaming PayPal-shaped routes and adding the v2 receipt fields.

## 11. Local and browser-demo execution modes

| Mode | Trigger | Behavior |
|---|---|---|
| `browser-demo` | `ENVELOPE_DEPLOYMENT_MODE=browser-demo` | Whole gateway runs in the browser against PGlite and the PayPal simulator. Server API routes refuse real operations with 503. |
| `server` | `ENVELOPE_DEPLOYMENT_MODE=server` | Real server gateway against PostgreSQL. Fail-closed startup if required settings are missing. |

**Assessment:** The browser-demo mode is a strong sales and demo tool. It lets a prospect try Envelope without deploying anything. It must be clearly labeled as a simulation. The server mode requires PostgreSQL, auth, key protection, and PayPal credentials.

## 12. Proposed provider-independent domain model

The following concepts should be evaluated as first-class domain primitives. Names are conceptual; reuse existing concepts where appropriate.

| Concept | Existing equivalent | Provider-neutral? |
|---|---|---|
| Organization | `organizations` table (Milestone 4) | Yes. |
| Human Principal | Owner key in `lib/envelope/core.ts` | Yes, but key storage is a blocker. |
| Agent Identity | Agent public key fingerprint | Yes. |
| Agent Ownership | `accounts.owner`, `roots.principal` | Yes. |
| Authority Root | Root envelope (`lib/envelope/core.ts`) | Yes. |
| Delegation | `split()` in `lib/envelope/core.ts` | Yes. |
| Policy | `Caps` in `lib/envelope/core.ts` | Partially. Needs daily/weekly/monthly windows, velocity, category rules. |
| Budget | `blocks.caps.limit`, `reservedMinor`, `spentMinor` | Yes. |
| Resource or Asset | `lib/assets/registry.ts` | Yes. |
| Execution Intent | Not yet a first-class concept. | Needs design. |
| Commitment / Reservation | `PROMISED` spends, `blocks.reservedMinor` | Yes. |
| Approval | `approveOver` in `Caps`, `keep()`, `decidePromise()` | Yes. |
| Execution Permit | Not yet a first-class concept. | Needs design (single-use, signed, bound to request hash). |
| Execution Attempt | `spends` status machine | Partially. Needs explicit attempt tracking. |
| Execution Evidence | Receipt, `RailCall[]` | Partially. Needs provider-neutral receipt v2. |
| Settlement Evidence | `payoutStatus`, provider ids | Partially. Needs neutral field names. |
| Receipt | `lib/gateway/service.ts` receipt | v1 is PayPal-shaped. v2 needed. |
| Audit Event | `audit_log` table | Yes. |
| Revocation | `revoke()` in `lib/gateway/service.ts` | Yes. |

## 13. Execution intent and permit (design needed)

An agent should submit a provider-neutral intent describing the action it wants to perform. The intent must bind:

- Principal and agent identity.
- Authority and delegation references.
- Organization, client, and project.
- Resource or asset identity.
- Requested action.
- Counterparty or destination.
- Maximum authorized cost or exposure.
- Purpose and scope.
- Required policy version.
- Idempotency reference.
- Expiry and nonce.
- Required execution capability.

The enforcement boundary must produce a short-lived, single-use execution permit bound to:

- The exact request hash.
- The authorized action.
- The maximum permitted amount or resource.
- The named execution adapter or audience.
- The authority and policy version.
- A nonce and expiry.
- A unique execution reference.

A permit must not be a general credential. An agent must not be able to bypass Envelope and use unrestricted credentials or private keys.

**Status:** This is a design gap. The current system checks authority and reserves budget, then calls the rail directly. There is no intermediate permit object. Adding one is the core of the provider-independent execution layer.

## 14. Migration priorities (ordered)

1. **Auth and tenant isolation (Milestone 3).** Nothing else ships before this. The wedge buyer cannot put a public treasury URL in front of their finance team.
2. **Execution permit design.** Define the intent and permit contract. Do not code it until the contract is agreed.
3. **Provider-neutral receipt v2.** Add a `rail` block alongside the v1 `paypal` block. Keep v1 verifiers working.
4. **SDK v2.** Expose identity, authority, budget, request, verify-counterparty, commitment, status, and receipt. Keep v1 working.
5. **Concordium integration decision.** Wire into common authority or keep as separate adapter. Decide before building more.
6. **Conversion integration decision.** Same as above.
7. **Second real rail.** Only after the above. A payout-capable processor behind the same contracts.
8. **Key management.** Passkeys for principals, KMS for gateway key. Production blocker.

## 15. What should not be touched yet

- The signed authority core (`lib/envelope/core.ts`). It is already provider-neutral and correct.
- The aggregate budget enforcement (`admit` in `lib/gateway/service.ts`). It is correct and tested.
- The multi-asset journal and asset registry. They are additive and working.
- The rail contract (`lib/rails/types.ts`). It is the right abstraction.
- The deployment modes. They are correct and tested.
- Historical signed records and receipts. They must not be rewritten.

## 16. Contradictions found and resolved

| Document claim | Code evidence | Resolution |
|---|---|---|
| `AGENTIC_FINANCE_VISION.md` says "provider independence" is a core strength. | `lib/rails/` boundary exists and the engine imports `rail()` only. | Confirmed. The claim is accurate. |
| `AGENTIC_FINANCE_MIGRATION_PLAN.md` says "no module below the adapter imports `lib/paypal/**`." | `tests/trail-privacy.test.ts` imports from `lib/paypal/journal` directly. | The claim is slightly overstated. One test file imports from the PayPal journal. This is a test, not production code, but it should be noted. |
| `README.md` says "Live conversion, live custody, real multi-asset payments, complete x402 settlement against a live facilitator, organization signing keys, and a production-ready provider integration are not claimed." | Code confirms: no live Flutterwave test, no live Concordium transaction, no custody implementation. | Confirmed. The README is accurate. |
| `docs/MULTI_ASSET_ARCHITECTURE.md` says "The existing PayPal/USD path is unchanged." | Migrations are additive. `scripts/migration-upgrade-check.mjs` proves upgrade compatibility. | Confirmed. |
| `docs/CONCORDIUM_INTEGRATION_PLAN.md` says "No live Concordium transaction has been verified." | `lib/concordium/` has no live transaction test. | Confirmed. |

## 17. Next phase

Phase 3 (not started): define the execution intent and permit contract, then build the smallest customer-controlled execution boundary that demonstrates the product wedge (client-scoped agent execution budgets). No new payment provider. No custody. No card issuing. Use a deterministic local executor labeled as simulation.