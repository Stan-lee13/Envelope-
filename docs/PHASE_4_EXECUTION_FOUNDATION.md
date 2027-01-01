# Phase 4 — Provider-independent execution foundation

Phase 4 of the product foundation directive. It implements the smallest customer-controlled execution
boundary designed in `docs/EXECUTION_INTENT_AND_PERMIT.md`. It requires no payment provider, no PayPal
account, no credentials and no funds. The only execution adapter that ships is a deterministic local
simulator, clearly labelled as a simulation.

## What was built

### Domain modules (`lib/execution/`)

| File | Purpose |
|---|---|
| `types.ts` | Provider-neutral types and pure helpers: `ExecutionResource` (monetary asset with canonical id, or resource unit), `ExecutionCaps`, signed authority blocks, execution intent, execution permit, execution evidence, execution receipt. Amounts are decimal integer strings, never floats. Signing uses the same canonical JSON and Ed25519 as `lib/envelope/core.ts`. |
| `authority.ts` | `sealAuthority`, `splitAuthority`, `verifyAuthorityChain`, `narrowingViolations`. A child can only narrow its parent: limit, per-action cap, actions, counterparties, purposes, expiry, splits, approval threshold. A widened child is refused locally and by verification. |
| `intent.ts` | `createSignedIntent` and stateless `verifyIntent`: signature by the leaf holder, bindings to the root/leaf/policy version, resource identity, caps, counterparty, purpose, expiry and approval threshold. |
| `adapter.ts` | `ExecutionAdapter` contract: declared capabilities, `execute(permit, context)`, `lookup(executionRef)`, idempotency declaration. |
| `local-adapter.ts` | `LocalExecutor`: deterministic in-process simulation with injectable failure, timeout (in doubt) and partial-cost outcomes. Never leaves the process. |
| `adapters.ts` | Adapter registry. Default `local`; `ENVELOPE_EXECUTION_ADAPTER` selects another; unknown ids fail closed. |
| `engine.ts` | `registerAuthority`, `announceAuthority`, `revokeAuthority`, `submitIntent`, `executePermit`, `reconcileAttempt`, `authorityStatus`, `getAttempt`, receipt verification. |

### Database (additive migration `0030_execution_foundation.sql`)

Three new tables, with RLS enabled for request-scoped reads:

- `execution_authorities`: every seen block of a signed authority chain, with `reserved_units` and
  `spent_units` as `numeric(38,0)`, and revocation columns.
- `execution_intents`: signed intent, request hash (unique), decision, reasons, permit hash, status.
- `execution_attempts`: single-use permit, execution reference (unique), adapter, status, reserved and
  actual units, evidence, reconciliation record, signed receipt.

No existing table, column or row is changed. `execution_authorities.reserved_units + spent_units` is the
only budget state; no provider table is read or written by this domain.

### Engine behavior (the protocol)

1. `submitIntent` verifies the intent statelessly, then under a per-root advisory lock: returns a
   duplicate's first result without reserving twice, records unseen delegation blocks, refuses revoked
   ancestors, refuses over-limit requests at any ancestor, pauses with `AWAITING_APPROVAL` above any
   ancestor's approval threshold, refuses when no adapter declares the required capability, otherwise
   reserves the maximum at every ancestor and issues a signed single-use permit bound to the request hash.
2. `executePermit` verifies the permit signature, expiry, audience and stored hash; claims it with one
   conditional `UPDATE` (so two callers can never both execute it); calls the named adapter; validates
   the evidence; then settles the actual cost (releasing the difference), releases the reservation on a
   definite failure, or marks `IN_DOUBT` and keeps the reservation. An `executed` claim without a valid
   cost at or below the maximum is treated as `IN_DOUBT`, never as success.
3. `reconcileAttempt` asks the adapter again. Confirmed execution settles the actual cost; confirmed
   non-execution releases the reservation; no answer leaves it held as `IN_DOUBT` and invents nothing.
4. Every outcome issues a signed `envelope-execution-receipt/1` that separates authority, permit,
   adapter evidence and reconciliation, and states that a signature proves authority and record-keeping,
   not an external effect.

### API and UI

Seven signed-handler routes (all classified in `lib/api/route-policy.ts`):

- `POST /api/execution/authorities`
- `POST /api/execution/authorities/announce`
- `POST /api/execution/authorities/revoke`
- `POST /api/execution/authorities/:root/status` (principal's signed read)
- `POST /api/execution/intents`
- `POST /api/execution/permits/execute`
- `POST /api/execution/attempts/:id/reconcile`

`/execution` is a setup and policy workflow in the browser: it creates keys in the tab, seals a
client-scoped root budget, narrows it to a research agent, announces it, submits one bounded intent,
executes it with the local simulator, and shows the decision, remaining budget at every ancestor, and
the signed receipt. No PayPal account or funds are required. The page states that it is a simulation.

## Tests

New test files:

- `tests/execution.test.ts` — 20 tests against real PostgreSQL: authority sealing/narrowing/forgery/
  expiry/revocation/impersonation/changed terms; shared parent budget; duplicate request idempotency;
  approval pause; unsupported capability; exact bigint units beyond `Number.MAX_SAFE_INTEGER`; actual
  cost settlement and excess release; permit replay, alteration, expiry and wrong-executor refusal;
  executor refusal releasing the reservation; timeout before and after possible execution; missing or
  unbounded evidence treated as in doubt; prompt-injection text not affecting decisions; receipt
  verification and tamper detection.
- `tests/execution-concurrency.postgres.test.ts` — 2 tests against real PostgreSQL with multiple
  connections: two agents racing for the last of a shared parent budget (exactly one is authorized);
  two callers racing to execute one permit (exactly one executes, budget debited once). Added to
  `npm run test:concurrency`.

## Verified results

- `tsc --noEmit` — exit 0.
- `npx vitest run tests/execution.test.ts` — 21 passed (including the HTTP handler flow).
- `REAL_DATABASE_URL` + `DB_POOL_MAX=8` concurrency run — 2 passed.
- `tests/route-authorization.test.ts` — passed (every new route classified).
- Full suite (`vitest run` with `TEST_DATABASE_URL`, PostgreSQL 16.16) — exit 0: 62 files passed, 12 skipped (real-server suites opt-in); 869 tests passed, 63 skipped. No failures.
- `npx next build` — exit 0.
- `node scripts/migration-upgrade-check.mjs` — passed: migrations are additive and historical records survive.
- The `/execution` page was compiled by the production build but was not opened in a browser during this run.

## What is not done (honest status)

- **No live execution adapter.** Only the local simulated executor ships. No payment rail or real
  external API is called by this domain.
- **Approval is a recorded pause.** An intent above an ancestor's approval threshold is stored as
  `AWAITING_APPROVAL` with no permit and no reservation. The owner approval endpoint that would continue
  such an intent is not built.
- **Customer credential storage / signer boundary** is not specified. The adapter contract accepts
  customer credentials, but no storage or key-management story exists.
- **No production organization/tenant UI** for this domain beyond the signed status read; tenant RLS
  policies exist on the new tables, but the setup UI is not session-gated.
- **No second authority system replacing the existing envelope protocol.** The existing PayPal path is
  untouched; this domain is additive.
