/**
 * Canonical asset registry (Multi-Asset Financial Foundation, Phase 1).
 *
 * An asset is identified by its full identity, never by its ticker:
 *   • fiat      `fiat:USD`                      canonical `iso4217:USD`
 *   • stablecoin `stablecoin:USDC:solana`       canonical CAIP-19 `solana:<genesis>/token:<mint>`
 *   • native    `native:SOL:solana`             canonical CAIP-2  `solana:<genesis>`
 *
 * `USDC` on Solana, Base and Ethereum are three different assets. A native coin is not an SPL/ERC-20
 * token that happens to share a symbol. The code-level table below is the source of truth; the `assets`
 * table is seeded from it and a test asserts the two agree.
 *
 * This module is pure (no database, no Node APIs) so the browser bundle and tests can import it.
 */

export const ASSET_CATEGORIES = ["fiat", "stablecoin", "native"] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export const ASSET_STATUSES = ["supported", "restricted", "unsupported"] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

export type Asset = {
  /** Internal immutable id. Never derived from a ticker alone when a network or issuer is involved. */
  id: string;
  category: AssetCategory;
  /** CAIP-19 for tokens, CAIP-2 for native coins, `iso4217:XXX` for fiat. Unique across the registry. */
  canonical: string;
  symbol: string;
  name: string;
  /** CAIP-2 chain id for on-chain assets, null for fiat. */
  chainId: string | null;
  /** Token mint / contract address, null for fiat and native coins. */
  mint: string | null;
  /** Token standard (`SPL`, `ERC-20`), null when not a token. */
  tokenStandard: string | null;
  /** Atomic-unit decimals. Fixed and validated, never guessed from a symbol. */
  decimals: number;
  /** Issuer or token contract owner information, when known. */
  issuer: string | null;
  /** Registry status. `supported` means the asset is modelled here, not that a provider can move it. */
  status: AssetStatus;
  /** Whether an approved provider integration currently supports deposits / withdrawals of this asset. */
  deposits: boolean;
  withdrawals: boolean;
  /** Whether a provider conversion into or out of this asset is implemented. None are, in Phase 1. */
  convertible: boolean;
  /** Provider ids that actually support this asset today. Empty means no integration yet. */
  providers: string[];
  riskClass: string;
  /** ISO-3166 alpha-2 country codes where use is restricted. Null means not yet assessed by counsel. */
  restrictedJurisdictions: string[] | null;
};

export class AssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssetError";
  }
}

const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE_MAINNET = "eip155:8453";
const ETHEREUM_MAINNET = "eip155:1";
const CONCORDIUM_TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const CONCORDIUM_MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";

const USDC_SOLANA_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_SOLANA_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const USDC_BASE_CONTRACT = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_ETHEREUM_CONTRACT = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const FIAT = (symbol: string, name: string, decimals: number): Asset => ({
  id: `fiat:${symbol}`,
  category: "fiat",
  canonical: `iso4217:${symbol}`,
  symbol,
  name,
  chainId: null,
  mint: null,
  tokenStandard: null,
  decimals,
  issuer: null,
  status: "supported",
  // Only USD is movable through a shipped rail today (the PayPal adapter). The others are registered
  // for accounting so a balance can be represented without pretending a provider moves it.
  deposits: symbol === "USD",
  withdrawals: symbol === "USD",
  convertible: false,
  providers: symbol === "USD" ? ["paypal"] : [],
  riskClass: "sovereign-fiat",
  restrictedJurisdictions: null,
});

const STABLECOIN = (a: { symbol: string; name: string; network: string; chainId: string; mint: string; tokenStandard: string; decimals: number; issuer: string }): Asset => ({
  id: `stablecoin:${a.symbol}:${a.network}`,
  category: "stablecoin",
  canonical: `${a.chainId}/${a.tokenStandard === "SPL" ? "token" : "erc20"}:${a.mint}`,
  symbol: a.symbol,
  name: a.name,
  chainId: a.chainId,
  mint: a.mint,
  tokenStandard: a.tokenStandard,
  decimals: a.decimals,
  issuer: a.issuer,
  status: "supported",
  deposits: false,
  withdrawals: false,
  convertible: false,
  providers: [],
  riskClass: "stablecoin-credit",
  restrictedJurisdictions: null,
});

const NATIVE = (a: { symbol: string; name: string; network: string; chainId: string; decimals: number }): Asset => ({
  id: `native:${a.symbol}:${a.network}`,
  category: "native",
  canonical: a.chainId,
  symbol: a.symbol,
  name: a.name,
  chainId: a.chainId,
  mint: null,
  tokenStandard: null,
  decimals: a.decimals,
  issuer: null,
  status: "supported",
  deposits: false,
  withdrawals: false,
  convertible: false,
  providers: [],
  riskClass: "native-volatile",
  restrictedJurisdictions: null,
});

export const ASSETS: readonly Asset[] = [
  FIAT("USD", "United States dollar", 2),
  FIAT("EUR", "Euro", 2),
  FIAT("GBP", "Pound sterling", 2),
  FIAT("CAD", "Canadian dollar", 2),
  FIAT("AUD", "Australian dollar", 2),
  FIAT("NGN", "Nigerian naira", 2),
  FIAT("JPY", "Japanese yen", 0),

  STABLECOIN({
    symbol: "USDC", name: "USD Coin on Solana", network: "solana",
    chainId: SOLANA_MAINNET, mint: USDC_SOLANA_MINT, tokenStandard: "SPL", decimals: 6, issuer: "Circle",
  }),
  STABLECOIN({
    symbol: "USDC", name: "USD Coin on Base", network: "base",
    chainId: BASE_MAINNET, mint: USDC_BASE_CONTRACT, tokenStandard: "ERC-20", decimals: 6, issuer: "Circle",
  }),
  STABLECOIN({
    symbol: "USDC", name: "USD Coin on Ethereum", network: "ethereum",
    chainId: ETHEREUM_MAINNET, mint: USDC_ETHEREUM_CONTRACT, tokenStandard: "ERC-20", decimals: 6, issuer: "Circle",
  }),
  STABLECOIN({
    symbol: "USDT", name: "Tether USD on Solana", network: "solana",
    chainId: SOLANA_MAINNET, mint: USDT_SOLANA_MINT, tokenStandard: "SPL", decimals: 6, issuer: "Tether",
  }),
  NATIVE({ symbol: "SOL", name: "Solana", network: "solana", chainId: SOLANA_MAINNET, decimals: 9 }),
  NATIVE({ symbol: "CCD", name: "Concordium CCD on testnet", network: "concordium-testnet", chainId: CONCORDIUM_TESTNET, decimals: 6 }),
  NATIVE({ symbol: "CCD", name: "Concordium CCD on mainnet", network: "concordium-mainnet", chainId: CONCORDIUM_MAINNET, decimals: 6 }),
];

const BY_ID = new Map(ASSETS.map((a) => [a.id, a]));
const BY_CANONICAL = new Map(ASSETS.map((a) => [a.canonical, a]));
const RUNTIME_ASSETS: Asset[] = [];

/** Register an asset at runtime (e.g. a Concordium PLT discovered on chain). Idempotent by id. */
export function registerRuntimeAsset(asset: Asset): Asset {
  if (BY_ID.has(asset.id)) return BY_ID.get(asset.id)!;
  if (BY_CANONICAL.has(asset.canonical)) throw new AssetError(`Canonical identifier already registered: ${asset.canonical}`);
  if (asset.status === "unsupported") throw new AssetError(`Cannot register an unsupported asset: ${asset.id}`);
  validateAssetShape(asset);
  BY_ID.set(asset.id, asset);
  BY_CANONICAL.set(asset.canonical, asset);
  RUNTIME_ASSETS.push(asset);
  return asset;
}

/** Fail at import time if the table itself is malformed. The registry is easier to trust when it checks itself. */
export function validateAssetRegistry(list: readonly Asset[] = ASSETS): void {
  if (new Set(list.map((a) => a.id)).size !== list.length) throw new AssetError("Asset ids must be unique.");
  if (new Set(list.map((a) => a.canonical)).size !== list.length) throw new AssetError("Asset canonical identifiers must be unique.");
  for (const a of list) {
    if (!/^(fiat|stablecoin|native):[A-Z0-9]+(?::[a-z0-9-]+)?$/.test(a.id)) throw new AssetError(`Malformed asset id: ${a.id}`);
    if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 36) throw new AssetError(`Asset ${a.id} has invalid decimals: ${a.decimals}`);
    if (!a.symbol || !a.name || !a.riskClass) throw new AssetError(`Asset ${a.id} is missing a name, symbol or risk class.`);
    if (a.category === "fiat") {
      if (!/^iso4217:[A-Z]{3}$/.test(a.canonical) || a.id !== `fiat:${a.symbol}`) throw new AssetError(`Fiat asset ${a.id} has a malformed canonical id.`);
      if (a.chainId || a.mint || a.tokenStandard) throw new AssetError(`Fiat asset ${a.id} must not carry a chain, mint or token standard.`);
    } else {
      if (!a.chainId || !/^[a-z0-9-]+:[A-Za-z0-9]{1,64}$/.test(a.chainId)) throw new AssetError(`Asset ${a.id} needs a CAIP-2 chain id.`);
      if (a.category === "native") {
        if (a.canonical !== a.chainId || a.mint || a.tokenStandard) throw new AssetError(`Native asset ${a.id} must use the CAIP-2 chain id and carry no mint.`);
      } else {
        if (!a.mint || !a.tokenStandard) throw new AssetError(`Stablecoin ${a.id} needs a mint/contract and a token standard.`);
        if (a.canonical !== `${a.chainId}/${a.tokenStandard === "SPL" ? "token" : "erc20"}:${a.mint}`) throw new AssetError(`Stablecoin ${a.id} canonical id does not match its chain, standard and mint.`);
      }
    }
    if (a.providers.some((p) => !p.trim())) throw new AssetError(`Asset ${a.id} lists an empty provider.`);
    if ((a.convertible || a.deposits || a.withdrawals) && a.providers.length === 0) throw new AssetError(`Asset ${a.id} claims a provider capability with no supporting provider.`);
  }
}
validateAssetRegistry();

/** Look up an asset by its internal id (or full canonical identifier). Ticker alone is never enough. */
export function getAsset(assetIdOrCanonical: string): Asset | null {
  return BY_ID.get(assetIdOrCanonical) ?? BY_CANONICAL.get(assetIdOrCanonical) ?? null;
}

/** Resolve an asset or refuse, naming the value rather than guessing. */
export function requireAsset(assetIdOrCanonical: string): Asset {
  const a = getAsset(assetIdOrCanonical);
  if (!a) throw new AssetError(`Unknown asset: ${JSON.stringify(assetIdOrCanonical)}. Use a full asset id such as "fiat:NGN" or "stablecoin:USDC:solana".`);
  return a;
}

/** Look up strictly by internal id: canonical identifiers are accepted only where explicitly documented. */
export function requireAssetById(assetId: string): Asset {
  const a = BY_ID.get(assetId);
  if (!a) throw new AssetError(`Unknown asset id: ${JSON.stringify(assetId)}.`);
  return a;
}

export function assetByCanonical(canonical: string): Asset | null {
  return BY_CANONICAL.get(canonical) ?? null;
}

export function listAssets(): Asset[] {
  return [...ASSETS, ...RUNTIME_ASSETS];
}

export function assetsOfCategory(category: AssetCategory): Asset[] {
  return [...ASSETS, ...RUNTIME_ASSETS].filter((a) => a.category === category);
}

/** Structural check for a runtime-registered asset. */
function validateAssetShape(a: Asset): void {
  if (!a.id || !a.canonical || !a.symbol || !a.name) throw new AssetError("Asset is missing required fields.");
  if (a.decimals < 0 || a.decimals > 36) throw new AssetError(`Asset decimals out of range: ${a.decimals}`);
  if (!ASSET_CATEGORIES.includes(a.category)) throw new AssetError(`Unknown asset category: ${a.category}`);
  if (!ASSET_STATUSES.includes(a.status)) throw new AssetError(`Unknown asset status: ${a.status}`);
}

/** True only when both values name the same registered asset. */
export function sameAsset(a: string, b: string): boolean {
  const x = getAsset(a), y = getAsset(b);
  return Boolean(x && y && x.id === y.id);
}

/**
 * Map a legacy ISO currency code (existing gateway rows are USD only) to its fiat asset id.
 * Refuses a code that is not in the registry; does not invent a currency.
 */
export function legacyCurrencyAsset(currency: string): string {
  const c = currency.toUpperCase();
  const a = getAsset(`fiat:${c}`);
  if (!a) throw new AssetError(`No fiat asset is registered for currency ${JSON.stringify(currency)}.`);
  return a.id;
}

/** A provider may only be recorded as supporting an asset the registry says it supports. */
export function assertProviderSupports(assetId: string, provider: string): void {
  const a = requireAssetById(assetId);
  if (!a.providers.includes(provider)) {
    throw new AssetError(`${provider} is not registered as supporting ${a.id} (${a.name}). Refusing to pretend it does.`);
  }
}
