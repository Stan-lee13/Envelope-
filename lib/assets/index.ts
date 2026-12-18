/** Canonical asset identity and exact amount arithmetic. See docs/ASSET_MODEL.md. */
export {
  ASSETS, ASSET_CATEGORIES, ASSET_STATUSES, AssetError, assetByCanonical, assetsOfCategory, assertProviderSupports,
  getAsset, legacyCurrencyAsset, listAssets, requireAsset, requireAssetById, sameAsset, validateAssetRegistry,
} from "./registry";
export type { Asset, AssetCategory, AssetStatus } from "./registry";
export {
  AmountError, assertAsset, atomicString, atomicToDecimal, atomicToMinor, decimalToAtomic, formatAmount,
  minorToAtomic, parseAmount, parseAtomic, parseSignedAtomic, sumAtomic,
} from "./amount";
