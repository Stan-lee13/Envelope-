# Asset model

**What this document is:** the canonical asset identity and metadata model implemented in Phase 1 of the
Multi-Asset Financial Foundation. Code is the source of truth: `lib/assets/registry.ts` (pure) and the
`assets` table seeded by migration `0019_multi_asset_foundation.sql`. A test (`tests/asset-registry.test.ts`
and the first case of `tests/asset-accounting.test.ts`) asserts that the code registry is valid and that the
seeded rows match it field for field.

## 1. Why a ticker is not an identity

`USDC` is three different assets here: on Solana, on Base and on Ethereum. They have different chains,
different contracts and different risk. Native `SOL` is not an SPL token that happens to share a symbol.
`500,000` is ₦500,000 in NGN and 500,000 USDC on Solana — different values, different decimals, different
issuers. The registry therefore keys every asset by a full identity:

```
fiat:USD                       canonical iso4217:USD
fiat:NGN                       canonical iso4217:NGN
stablecoin:USDC:solana         canonical solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
stablecoin:USDC:base           canonical eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
stablecoin:USDC:ethereum       canonical eip155:1/erc20:0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
native:SOL:solana              canonical solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
```

Conventions adopted:

- **Fiat:** `iso4217:XXX` (ISO-4217 alpha-3 code). The internal id is `fiat:<CODE>`.
- **Native digital assets:** CAIP-2 chain id as the canonical identifier
  (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`). Internal id `native:<SYMBOL>:<network>`.
- **Tokens / stablecoins:** CAIP-19 asset id: CAIP-2 chain id, asset type (`token` for SPL, `erc20` for
  EVM contracts) and the mint/contract address. Internal id `stablecoin:<SYMBOL>:<network>`.

`getAsset()` accepts a full internal id or a full canonical identifier. It returns `null` for a bare ticker:
`getAsset("USDC")`, `getAsset("USD")` and `getAsset("SOL")` are all `null`. `requireAsset()` throws
`AssetError` and names the value it refused. `sameAsset(a, b)` is true only when both resolve to the same
registered asset.

## 2. Registered assets (seeded in migration 0019)

| Internal id | Category | Canonical | Decimals | Provider support today |
|---|---|---|---|---|
| `fiat:USD` | fiat | `iso4217:USD` | 2 | `paypal` (existing rail; deposits/withdrawals true) |
| `fiat:EUR` | fiat | `iso4217:EUR` | 2 | none |
| `fiat:GBP` | fiat | `iso4217:GBP` | 2 | none |
| `fiat:CAD` | fiat | `iso4217:CAD` | 2 | none |
| `fiat:AUD` | fiat | `iso4217:AUD` | 2 | none |
| `fiat:NGN` | fiat | `iso4217:NGN` | 2 | none |
| `fiat:JPY` | fiat | `iso4217:JPY` | 0 | none |
| `stablecoin:USDC:solana` | stablecoin | `solana:5eykt…/token:EPjFWdd5…Tt1v` | 6 | none |
| `stablecoin:USDC:base` | stablecoin | `eip155:8453/erc20:0x833589…2913` | 6 | none |
| `stablecoin:USDC:ethereum` | stablecoin | `eip155:1/erc20:0xA0b869…eB48` | 6 | none |
| `stablecoin:USDT:solana` | stablecoin | `solana:5eykt…/token:Es9vMFrz…wNYB` | 6 | none |
| `native:SOL:solana` | native | `solana:5eykt…` | 9 | none |

**Honesty about capability.** `status: "supported"` means the asset is modelled in the accounting system, not
that a financial provider can move it. `providers`, `deposits`, `withdrawals` and `convertible` say what a
provider integration actually supports today. Only `fiat:USD` lists `paypal`, and only USD has
deposits/withdrawals set, because the PayPal adapter is the only shipped rail. No asset is marked
`convertible`: no conversion provider is integrated in Phase 1.

`RLUSD` is deliberately **not** registered yet. Its chain/contract details were not verified against primary
documentation in this session, and guessing a contract address would violate the identity rule above. Adding
it later is a registry row plus a migration seed, after verifying chain id, contract and decimals.

`restrictedJurisdictions` is `null` for every asset: not yet assessed by counsel. That is not a statement
that any asset is unrestricted.

## 3. Fields

| Field | Meaning |
|---|---|
| `id` | Immutable internal id. Format validated at import. Never derived from a ticker alone when a network is involved. |
| `category` | `fiat`, `stablecoin` or `native`. |
| `canonical` | Unique canonical identifier (ISO-4217, CAIP-2 or CAIP-19). |
| `symbol`, `name` | Display only. Never used for identity or lookup. |
| `chainId` | CAIP-2 chain id for on-chain assets; `null` for fiat. |
| `mint` | Token mint or contract address; `null` for fiat and native coins. |
| `tokenStandard` | `SPL` or `ERC-20` for tokens; `null` otherwise. |
| `decimals` | Fixed atomic-unit precision, integer 0–36, discovered/recorded per asset, never guessed from the symbol. |
| `issuer` | Issuer information where known (Circle, Tether); `null` when not applicable. |
| `status` | `supported`, `restricted` or `unsupported`. Only `unsupported` is refused by accounting. |
| `deposits`, `withdrawals`, `convertible` | Whether an implemented provider integration supports the operation today. |
| `providers` | Provider ids that actually support the asset today (empty when none). |
| `riskClass` | `sovereign-fiat`, `stablecoin-credit` or `native-volatile`. A coarse label, not a risk score. |
| `restrictedJurisdictions` | ISO-3166 alpha-2 list, or `null` = not assessed. |

## 4. Validation

`validateAssetRegistry()` runs at module import and throws on:

- duplicate ids or duplicate canonical identifiers;
- malformed id or canonical identifier;
- decimals that are not an integer from 0 to 36;
- a fiat asset carrying a chain, mint or token standard;
- an on-chain asset without a CAIP-2 chain id, or a stablecoin without a mint and token standard;
- a native asset whose canonical id is not its chain id, or that carries a mint;
- an asset claiming a provider capability while its `providers` list is empty.

The database adds the same shape: `assets.decimals` check (0–36), category/status checks, a unique index on
`canonical`, and foreign keys from balances, accounts and postings to `assets.id`.

## 5. Adding an asset

1. Add the entry in `lib/assets/registry.ts` with verified chain id, mint/contract, token standard and
   decimals.
2. Add the matching seed row in a new additive migration (never edit an old migration).
3. Run `npm run db:upgrade-check` against a real Postgres and the asset tests. The DB-vs-code test will fail
   if the seed and the registry differ.
4. Do not flip `providers`, `deposits`, `withdrawals` or `convertible` to true until an adapter and its
   tests exist.

## 6. Limits of this phase

- Registry rows are validated by schema and cross-checked against the code table; on-chain contract metadata
  (symbol/decimals read from the chain) is **not** fetched or verified at runtime yet.
- No jurisdiction rules are applied; `restrictedJurisdictions` is `null`.
- Amounts and exact arithmetic are in `lib/assets/amount.ts` and documented in `docs/ACCOUNTING_INVARIANTS.md`.
- Phase 2 adds a provider-neutral conversion domain and a deterministic mock provider (`lib/conversion/`); Phase 3 adds a Flutterwave adapter boundary with strict configuration and live-mode gates. No live provider conversion exists, and no live or sandbox provider test was run. See `docs/CONVERSION_ARCHITECTURE.md` and `docs/PROVIDER_EVALUATION.md`.
