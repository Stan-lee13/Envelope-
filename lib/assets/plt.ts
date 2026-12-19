import { AssetError, registerRuntimeAsset, type Asset } from "./registry";

export type PltMetadata = {
  /** Concordium network identifier, e.g. "concordium-testnet" or "concordium-mainnet". */
  network: string;
  /** On-chain contract address / token id. */
  contract: string;
  symbol: string;
  name: string;
  decimals: number;
  issuer?: string | null;
};

export type PltVerifier = (m: PltMetadata) => Promise<PltMetadata>;

/** Structural checks that do not require chain access. */
export function validatePltMetadata(m: PltMetadata): void {
  if (!m.network || !m.network.startsWith("concordium-")) throw new AssetError("PLT network must be a Concordium network.");
  if (!m.contract || !m.contract.trim()) throw new AssetError("PLT contract address is required.");
  if (!m.symbol || !m.symbol.trim()) throw new AssetError("PLT symbol is required.");
  if (!m.name || !m.name.trim()) throw new AssetError("PLT name is required.");
  if (!Number.isInteger(m.decimals) || m.decimals < 0 || m.decimals > 36) throw new AssetError(`PLT decimals out of range: ${m.decimals}`);
}

/**
 * Register a Concordium PLT as an asset. When a `verify` callback is supplied it is called with the
 * proposed metadata and must return the metadata actually observed on chain; registration is refused on
 * any mismatch. Without a verifier the asset is registered as "restricted" (unverified).
 */
export async function registerPltAsset(
  proposed: PltMetadata,
  opts: { verify?: PltVerifier; orgId?: string } = {},
): Promise<Asset> {
  validatePltMetadata(proposed);
  let verified = proposed;
  let status: Asset["status"] = "restricted";
  if (opts.verify) {
    const onChain = await opts.verify(proposed);
    validatePltMetadata(onChain);
    if (onChain.symbol !== proposed.symbol || onChain.name !== proposed.name ||
        onChain.decimals !== proposed.decimals || onChain.contract !== proposed.contract ||
        onChain.network !== proposed.network) {
      throw new AssetError("PLT on-chain metadata does not match the proposed metadata.");
    }
    verified = onChain;
    status = "supported";
  }
  const asset: Asset = {
    id: `plt:${verified.symbol}:${verified.network}`,
    category: "native",
    canonical: `concordium:${verified.contract}`,
    symbol: verified.symbol,
    name: verified.name,
    chainId: verified.network,
    mint: verified.contract,
    tokenStandard: "PLT",
    decimals: verified.decimals,
    issuer: verified.issuer ?? null,
    status,
    deposits: false,
    withdrawals: false,
    convertible: false,
    providers: [],
    riskClass: "native-volatile",
    restrictedJurisdictions: null,
  };
  return registerRuntimeAsset(asset);
}