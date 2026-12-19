/**
 * Multi-rail accounting: provider-scoped positions, and the rules for moving value between providers.
 * See docs/MULTI_RAIL_ACCOUNTING.md. Nothing here moves money; it records and checks where money is.
 */
export {
  ensureRailAccount, fundedByFor, internalLiabilities, lastReconciliations, liquidityAt, movementsFor,
  positionOf, positionsFor, postCapture, postCaptureSettled, postFee, postPayout, postPayoutReturn, postRefund, railAccountIdentity,
  assertProviderAccountAttribution, recordExternalMovement, recordReconciliation, requireProviderLiquidity,
  attributePositionMovement, unverifiedMovements,
} from "./positions";
export type { Custody, Movement, Position } from "./positions";
export { treasuryMeaning, treasuryMode } from "./policy";
export type { TreasuryMode } from "./policy";
export { assertInterRailTransfer, interRailRefusal, planInterRailTransfer, refuseInterRailTransfer } from "./inter-rail";
export type { InterRailDecision, InterRailRequest, RailSide } from "./inter-rail";
export {
  assetBalanceOf, assetBalancesFor, assetRows, describeAtomic, ensureLedgerAccount, fundAssetAccount, journalEntriesFor, journalPostingsFor,
  postJournalEntry, provisionAssetAccount, reconcileAssetJournal, releaseAssetReserve, reserveAsset, reverseJournalEntry, transferAsset, unbalancedAssets,
} from "./journal";
export type { AssetBalanceView, JournalFinding, JournalInput, JournalReconciliation, LedgerAccountSpec, PostedEntry, PostingRequest, ProvisionedAccount } from "./journal";
export {
  LEGACY_MIRROR_ASSET_ID, LEGACY_MIRROR_METADATA, legacyMirrorRef, mirrorLegacyUsdLedgerEntry,
  type LegacyLedgerMovement, type LegacyMirrorResult,
} from "./legacy-mirror";
export { conversionTransactionIdentity, paymentTransactionIdentity, publicTransactionIdentity, TRANSACTION_ID_VERSION } from "./transaction";
export type { TransactionIdentity, TransactionProviderRef } from "./transaction";
export { assessLiquidity, liquidityBufferMinor, parseLiquidityBuffer, spendableAtProvider } from "./liquidity";
export type { LiquidityAssessment } from "./liquidity";
export {
  LEGACY_USD_ASSET_ID, deploymentReconciliation, planLegacyUsdBridge, postLegacyUsdBridge, previewLegacyUsdBridge, unifiedReconciliation,
} from "./bridge";
export type { AssetJournalView, BridgeAssetBalance, DoubleCountProof, LegacyBridgeAccount, LegacyBridgePlan, LegacyBridgeRecord, LegacyBridgeResult, LegacyBridgeRow, LegacyInternalView, PostLegacyBridgeInput, UnifiedFinding, UnifiedReconciliation } from "./bridge";
