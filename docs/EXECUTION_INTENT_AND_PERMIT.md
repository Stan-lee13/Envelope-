# Execution intent and permit contract

Phase 3 deliverable: the design for a provider-neutral execution intent and a single-use execution permit. This is a design document only. No code was written.

## 1. Purpose

Today, Envelope checks authority and reserves budget, then calls the payment rail directly. There is no intermediate object between "authorized" and "executed." That means:

- The executor (the rail) is trusted to do exactly what was authorized.
- A timeout or partial failure leaves the system guessing whether the action happened.
- There is no single-use, time-limited proof that a specific action was approved.

This document defines two new concepts:

- **Execution intent:** a signed request from an agent describing the action it wants to perform.
- **Execution permit:** a short-lived, single-use, signed authorization that an execution adapter may act on.

Together they create a boundary between "deciding what may happen" and "making it happen." The boundary is what makes the system provider-independent: the authority engine decides, the adapter executes, and the evidence proves what actually happened.

## 2. Core principles

1. **Authority decides; the adapter executes.** The authority engine never calls a provider directly. It issues a permit. The adapter presents the permit to do the work.
2. **A permit is not a credential.** It authorizes one specific action with one specific maximum. It cannot be reused, widened, or redirected.
3. **The wire cannot change the terms.** The signed intent binds the recipient, amount, resource, network, and execution terms. If any of these change after authorization, the permit is invalid.
4. **Timeout is not failure.** A reservation is never released because a network call timed out. The system marks the attempt as in doubt and reconciles later.
5. **Evidence, not assertion.** The system records what the provider said happened. It does not claim an action succeeded because the adapter reported success.
6. **Single-use.** A permit can be consumed exactly once. A second use is refused.

## 3. Execution intent

### 3.1 What it is

An execution intent is a signed message from an agent. It says: "I want to perform this action, under this authority, with this maximum cost, to this counterparty, for this purpose."

The intent is the input to the authority engine. The engine verifies it, checks policy, reserves budget, and either issues a permit or refuses.

### 3.2 Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `version` | string | yes | Protocol version, e.g. `envelope-intent/1`. |
| `intentId` | string | yes | Unique id for this intent. Derived from the signed content. |
| `principal` | string | yes | The human or organization that owns the authority. Public key fingerprint. |
| `agent` | string | yes | The agent submitting the intent. Public key fingerprint. |
| `authorityRef` | string | yes | Reference to the authority chain (root envelope id + block hashes). |
| `delegationRef` | string | no | Reference to the specific delegation block, if the agent is a sub-agent. |
| `organization` | string | yes | Organization id. |
| `client` | string | no | Client or project id, for agency use cases. |
| `project` | string | no | Project id within the client. |
| `resource` | object | yes | What is being spent. See 3.3. |
| `action` | string | yes | The action type. See 3.4. |
| `counterparty` | object | yes | Who receives the action. See 3.5. |
| `maxCost` | object | yes | Maximum authorized cost or exposure. See 3.6. |
| `purpose` | string | yes | Human-readable purpose. Stored, never interpreted by the engine. |
| `scope` | string | no | Scope tag (e.g. "translation", "design"). Must be in the authority's allowed purposes. |
| `policyVersion` | string | yes | The policy version the agent expects to be evaluated against. |
| `idempotencyKey` | string | yes | Client-provided idempotency reference. |
| `expiry` | timestamp | yes | When this intent expires. |
| `nonce` | string | yes | Single-use nonce. |
| `requiredCapability` | string | yes | The execution capability the adapter must have. See 3.7. |
| `signature` | string | yes | Ed25519 signature over the canonical JSON of all fields above. |

### 3.3 Resource

The resource describes what is being spent. It must be type-safe and distinguish monetary assets from non-monetary resources.

| Field | Type | Description |
|---|---|---|
| `kind` | `monetary` or `resource` | Whether this is money or a non-monetary unit. |
| `assetId` | string | Canonical asset id (e.g. `fiat:USD`, `stablecoin:USDC:solana`). Required if `kind` is `monetary`. |
| `unit` | string | Unit name for non-monetary resources (e.g. `tokens`, `api_calls`, `compute_seconds`). Required if `kind` is `resource`. |
| `amount` | string | Exact amount in atomic units (bigint as string) for monetary, or integer count for resources. |

Rules:
- Monetary amounts are never floating point. They are exact integer atomic units.
- A ticker alone does not identify an asset. `USDC` on Solana and `USDC` on Base are different assets.
- No price conversion is performed. The intent states the amount in its native unit.

### 3.4 Action types

| Action | Description |
|---|---|
| `pay` | Send money to a counterparty. |
| `transfer` | Move value between two accounts within the system. |
| `charge` | Charge a card. |
| `reserve` | Set money aside for a future action. |
| `refund` | Return money that was paid. |
| `execute` | Perform a non-monetary action (API call, compute job, etc.). |

New action types may be added. The authority engine must reject unknown action types.

### 3.5 Counterparty

| Field | Type | Description |
|---|---|---|
| `type` | `account`, `address`, `agent`, `merchant`, `external` | What kind of counterparty. |
| `id` | string | The counterparty's identifier (account number, wallet address, agent fingerprint, merchant id, or external reference). |
| `rail` | string | Optional. The rail the counterparty expects payment through. If omitted, the authority engine chooses based on the authority's allowed rails. |

### 3.6 Max cost

| Field | Type | Description |
|---|---|---|
| `amount` | string | Maximum authorized amount in atomic units. |
| `currency` | string | Currency or unit. Must match the resource. |
| `estimate` | boolean | Whether this is an estimate or a firm maximum. If true, the actual cost may be lower but never higher. |

### 3.7 Required capability

The execution capability the adapter must have. This is one of the capabilities defined in `lib/rails/types.ts`, or a new capability for non-payment execution.

Examples: `payout.send`, `hold.capture`, `execute.api_call`, `execute.compute`.

The authority engine checks that the configured adapter declares this capability. If it does not, the intent is refused with `UNSUPPORTED_CAPABILITY`.

### 3.8 Signing

The intent is signed with the agent's Ed25519 private key over the canonical JSON of all fields except `signature`. The signature uses the same canonicalization as `lib/envelope/core.ts` (sorted keys, no whitespace).

The authority engine verifies the signature against the agent's public key, which must be present in the authority chain.

### 3.9 Validation rules

The engine refuses the intent if any of the following is true:

1. The signature is invalid or missing.
2. The agent's public key is not in the authority chain.
3. The action is not in the authority's allowed actions.
4. The counterparty is not in the authority's allowed payees.
5. The purpose is not in the authority's allowed purposes.
6. The resource asset is not in the authority's allowed assets.
7. The max cost exceeds the authority's per-payment limit.
8. The max cost exceeds the remaining budget at any level of the chain.
9. The policy version does not match the current policy.
10. The intent has expired.
11. The nonce has been used before.
12. The required capability is not declared by the configured adapter.
13. The intent widens any limit, permission, or scope compared to the authority.

## 4. Two-phase execution flow

### Phase 1: Authorize and reserve

1. The agent submits the signed intent to the authority engine.
2. The engine verifies the signature and the authority chain.
3. The engine checks policy (action, counterparty, purpose, asset, limits, budget at every level).
4. If policy fails, the engine refuses with a reason code. No reservation is made. No permit is issued.
5. If policy passes, the engine reserves the maximum cost at every level of the authority chain under an advisory lock.
6. The engine issues an execution permit (see section 5).
7. The engine returns the permit to the agent.

At this point, money or resources are reserved. Nothing has been executed.

### Phase 2: Execute and reconcile

1. The agent (or its controlled executor) presents the permit to an execution adapter.
2. The adapter verifies the permit signature, checks the expiry, and checks that the permit has not been used.
3. The adapter executes the action (calls the provider, runs the compute job, etc.).
4. The adapter returns execution evidence (provider response, transaction id, status).
5. The engine records the evidence and reconciles:
   - If the actual cost is less than the reserved maximum, the difference is released.
   - If the actual cost equals the reserved maximum, nothing is released.
   - If the action failed, the reservation is released (unless the failure is ambiguous).
6. The engine marks the permit as consumed.
7. The engine issues a receipt binding the intent, the permit, and the evidence.

### Timeout handling

- If the adapter does not return within the timeout, the engine marks the attempt as `IN_DOUBT`.
- The reservation is NOT released.
- The engine does not retry automatically unless the adapter declares `retryWhileInFlight: true` and `sameReferenceIsSameOperation: true`.
- A reconciliation process (sweep or manual) later determines whether the action happened and reconciles accordingly.
- If the adapter later returns, the engine records the evidence and reconciles as in step 5.

### Refusal handling

- If the adapter refuses the action (e.g. provider declines), the engine releases the reservation and marks the attempt as `FAILED`.
- The reason for refusal is recorded.

## 5. Execution permit

### 5.1 What it is

An execution permit is a signed, short-lived, single-use authorization. It is issued by the authority engine after a successful authorization and reservation. It is presented to an execution adapter to perform the action.

### 5.2 Fields

| Field | Type | Required | Description |
|---|---|---|---|
| `version` | string | yes | Protocol version, e.g. `envelope-permit/1`. |
| `permitId` | string | yes | Unique id for this permit. |
| `intentId` | string | yes | The intent this permit was issued for. |
| `requestHash` | string | yes | SHA-256 hash of the canonical intent. Binds the permit to the exact request. |
| `action` | string | yes | The authorized action (from the intent). |
| `maxAmount` | string | yes | Maximum permitted amount in atomic units. |
| `resource` | object | yes | The resource (from the intent). |
| `counterparty` | object | yes | The counterparty (from the intent). |
| `adapter` | string | yes | The named execution adapter or audience. Only this adapter may consume the permit. |
| `capability` | string | yes | The required execution capability. |
| `authorityVersion` | string | yes | The authority and policy version at issuance. |
| `policyVersion` | string | yes | The policy version at issuance. |
| `nonce` | string | yes | Single-use nonce. |
| `issuedAt` | timestamp | yes | When the permit was issued. |
| `expiresAt` | timestamp | yes | When the permit expires. Default: 5 minutes. |
| `executionRef` | string | yes | Unique execution reference for idempotency. |
| `issuer` | string | yes | The authority engine's signing key fingerprint. |
| `signature` | string | yes | Ed25519 signature by the authority engine over all fields above. |

### 5.3 Validation rules (adapter side)

The adapter refuses the permit if any of the following is true:

1. The signature is invalid.
2. The permit has expired.
3. The permit has already been consumed.
4. The adapter name does not match the `adapter` field.
5. The `requestHash` does not match the intent the adapter was given.
6. The `capability` is not in the adapter's declared capabilities.

### 5.4 Single-use enforcement

- The engine records the permit as consumed when the adapter returns execution evidence.
- A second presentation of the same permit is refused with `PERMIT_ALREADY_CONSUMED`.
- If the adapter crashes after consuming the permit but before returning evidence, the permit stays consumed. The reconciliation process handles the outcome.

### 5.5 What a permit is not

- A permit is not an API key. It cannot be used for arbitrary actions.
- A permit is not a session token. It expires quickly and is single-use.
- A permit does not grant access to the authority engine. It grants permission to one execution adapter to perform one action.
- A permit cannot be transferred. The `adapter` field names the only entity that may consume it.

## 6. Execution adapter contract

An execution adapter is a component that performs an action given a permit. It is the bridge between the authority engine and the external world (a payment rail, a compute service, an API).

### 6.1 Capabilities

Each adapter declares the capabilities it supports. The authority engine checks `requiredCapability` against this list before issuing a permit.

Capabilities are strings. Examples:

- `payout.send` — send a payout.
- `hold.capture` — capture part of a hold.
- `execute.api_call` — call an external API.
- `execute.compute` — run a compute job.

A new capability type requires a new adapter or an extension of an existing one.

### 6.2 Methods

| Method | Input | Output | Description |
|---|---|---|---|
| `execute(permit, context)` | permit, execution context | execution evidence or error | Perform the action. |
| `capabilities()` | none | list of capability strings | What this adapter can do. |
| `idempotency()` | none | idempotency contract | Whether retries are safe. |

### 6.3 Execution context

The context passed to `execute` contains:

| Field | Description |
|---|---|
| `intent` | The original intent. |
| `permit` | The permit. |
| `credentials` | Customer-controlled credentials or signer reference. Not stored by the engine. |
| `metadata` | Additional metadata (request id, trace id, etc.). |

### 6.4 Execution evidence

The adapter returns evidence describing what happened:

| Field | Type | Description |
|---|---|---|
| `status` | `executed`, `failed`, `in_doubt` | What the adapter observed. |
| `providerRef` | string | Provider's reference for the action (transaction id, batch id, etc.). |
| `actualCost` | object | The actual cost, if known. May be less than the reserved maximum. |
| `providerStatus` | string | The provider's own status (e.g. `SUCCESS`, `PENDING`, `FAILED`). |
| `rawResponse` | object | The provider's raw response, for audit. |
| `executedAt` | timestamp | When the adapter observed execution. |

The adapter must not claim success based on its own belief. It must report what the provider said.

### 6.5 Idempotency contract

Each adapter states its idempotency contract (as in `lib/rails/types.ts`):

| Field | Description |
|---|---|
| `sameReferenceIsSameOperation` | A repeat with the same reference returns the original operation. |
| `retryWhileInFlight` | A repeat while the first call is still processing is safe. |
| `memoryMs` | How long the provider remembers the reference (null if not published). |
| `lookupByReference` | The operation can be found again from the reference alone. |

The engine uses this contract to decide whether to retry automatically or mark as in doubt.

## 7. Execution attempt state machine

Each execution attempt goes through the following states:

```
INTENT_RECEIVED
  │
  ├── verify signature ──fail──▶ REFUSED (INVALID_SIGNATURE)
  ├── verify authority ──fail──▶ REFUSED (AUTHORITY_INVALID)
  ├── check policy ──fail──▶ REFUSED (POLICY_VIOLATION: reason)
  ├── reserve budget ──fail──▶ REFUSED (INSUFFICIENT_BUDGET)
  │
  ▼
RESERVED
  │
  ├── issue permit
  │
  ▼
PERMIT_ISSUED
  │
  ├── adapter executes
  │     ├── success ──▶ EXECUTED (actual cost recorded, excess released)
  │     ├── refused ──▶ FAILED (reservation released)
  │     ├── timeout ──▶ IN_DOUBT (reservation held, reconcile later)
  │     └── ambiguous ──▶ IN_DOUBT (reservation held, reconcile later)
  │
  ▼
RECONCILED (terminal, after reconciliation)
```

Rules:

- `RESERVED` means budget is held at every level of the chain.
- `PERMIT_ISSUED` means the permit has been given to the agent. The permit may or may not have been consumed.
- `EXECUTED` means the adapter returned evidence and the engine reconciled cost.
- `FAILED` means the adapter refused or the provider declined. The reservation is released.
- `IN_DOUBT` means the outcome is unknown. The reservation is held. Reconciliation happens later.
- `RECONCILED` is the terminal state after a reconciliation process resolves an `IN_DOUBT` attempt.

## 8. Evidence and reconciliation

### 8.1 Evidence storage

Every execution attempt produces evidence:

- The signed intent.
- The permit (if issued).
- The execution evidence (if returned).
- The reconciliation record (if reconciled).

Evidence is stored immutably. Corrections are new records, not updates.

### 8.2 Reconciliation

A reconciliation process (sweep, manual, or triggered by a later request) handles `IN_DOUBT` attempts:

1. Look up the provider using the `executionRef` or `providerRef`.
2. If the provider confirms the action happened, record the evidence and reconcile cost.
3. If the provider confirms the action did not happen, release the reservation and mark as `FAILED`.
4. If the provider cannot be reached, leave as `IN_DOUBT` and retry later.

The reconciliation process must never invent provider evidence. If the provider cannot be reached, the attempt stays in doubt.

### 8.3 Receipt

After reconciliation, the engine issues a receipt binding:

- The intent (signed by the agent).
- The permit (signed by the engine).
- The execution evidence (from the adapter).
- The reconciliation record (if applicable).

The receipt is signed by the engine. It can be verified offline by anyone with the engine's public key.

## 9. Security considerations

1. **No bypass.** The enforcement boundary must prevent an agent from skipping the intent/permit flow and using unrestricted credentials. This is an architectural requirement, not just a policy. If the agent holds a provider credential, it can bypass Envelope. Therefore, the default product must not give agents provider credentials. Execution adapters must hold credentials, not agents.
2. **Permit theft.** A stolen permit can only be used by the named adapter before it expires. The adapter must verify the permit signature and check consumption.
3. **Replay.** The nonce and idempotency key prevent replay. A replayed intent is refused with `DUPLICATE_INTENT`.
4. **Widening.** The intent cannot widen any limit, permission, or scope compared to the authority. The engine checks this.
5. **Provider cannot change terms.** The `requestHash` binds the permit to the exact intent. If the provider changes the recipient, amount, or any other term, the evidence will not match and reconciliation will fail.
6. **Prompt injection.** The `purpose` and `metadata` fields are stored and quoted, never interpreted. See `lib/gateway/auditor.ts` `quoted()`.
7. **Tenant isolation.** The intent includes `organization`. The engine checks that the agent belongs to the organization and that the authority belongs to the organization.

## 10. Relationship to existing code

| Existing concept | How it maps |
|---|---|
| Root envelope (`lib/envelope/core.ts`) | Becomes the authority root. The intent references it. |
| `Caps` (limit, perPayment, payees, purposes, etc.) | Becomes the policy document. The intent is checked against it. |
| `admit()` in `lib/gateway/service.ts` | Becomes Phase 1 of the execution flow. It already reserves budget under a lock. |
| `spends` table and status machine | Becomes the execution attempt record. New states (`PERMIT_ISSUED`, `IN_DOUBT`) may be added. |
| `rail()` in `lib/rails/` | Becomes the execution adapter interface. The rail contract already defines capabilities and idempotency. |
| `RailError` | Becomes the adapter error vocabulary. Already defined. |
| Settlement lease (`spends.settling_at`, `settle_generation`) | Becomes the permit consumption lock. Already implemented. |
| Receipt | Becomes the evidence record. Needs a v2 format with neutral fields. |

## 11. What this design does not solve yet

1. **Non-monetary execution.** The design supports `execute.api_call` and `execute.compute` as capabilities, but no adapter exists for them yet. The first adapter will be a payment rail.
2. **Multi-party approval.** Only one owner can approve today. Multi-party approval is deferred.
3. **Policy inheritance across organizations.** Not yet designed.
4. **Key management.** The design assumes the agent and principal keys exist. How they are stored and rotated is a separate concern (production blocker).
5. **Customer-controlled credential storage.** The design assumes the adapter holds credentials, not the agent. How the customer provides credentials to the adapter is not yet specified.
6. **Permit delivery.** The design does not specify how the permit is transmitted from the engine to the adapter. It could be an HTTP call, a message queue, or an in-process call.

## 12. Next step

Phase 4 (not started): build the smallest customer-controlled execution boundary that demonstrates the product wedge. This means:

- One organization, one project, one agent.
- A signed root budget.
- A narrowed agent delegation.
- One execution intent and permit.
- One execution adapter (the mock rail, labeled as simulation).
- Actual cost reconciliation.
- A verifiable audit record and receipt.
- A usable setup and policy-management workflow.

No new payment provider. No custody. No card issuing. The user must be able to test this without depositing funds or configuring a PayPal account.