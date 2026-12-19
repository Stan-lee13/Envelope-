/** Provider-neutral conversion domain (Phase 2). See docs/CONVERSION_ARCHITECTURE.md. */
export {
  CONVERSION_RECEIPT_VERSION, CONVERSION_STATES, LOCKED_CONVERSION_STATES, PROVIDER_MODES,
  ConversionError, type ConversionAssetPair, type ConversionProvider, type ConversionProviderCapabilities,
  type ConversionReceipt, type ConversionReceiptBody, type ConversionState, type ProviderExecuteRequest,
  type ProviderExecutionResult, type ProviderMode, type ProviderQuote, type ProviderQuoteRequest, type ProviderReadRequest,
  type ProviderReadResult,
} from "./types";
export { expectedToAtomic, quoteFingerprint, validateProviderQuote, type ValidatedQuote } from "./validation";
export {
  CONVERSION_AUTHORITY_VERSION, CONVERSION_INTENT_VERSION, conversionAttenuationViolations, conversionCapsViolations,
  signConversionAuthorityBlock, signConversionIntent, verifyConversionAuthorityChain, verifyConversionIntent,
  type AuthorityViolation, type ConversionAuthorityBlock, type ConversionAuthorityBlockBody, type ConversionAuthorityCaps,
  type ConversionAuthorityCheck, type ConversionIntentBody, type ConversionIntentCheck, type SignedConversionAuthority, type SignedConversionIntent,
} from "./authority";
export { MOCK_PROVIDER_ID, MockConversionProvider, type MockConversionProviderOptions, type MockConversionScenario } from "./mock-provider";
export { describeConversionProviders, forgetConversionProviders, getConversionProvider, listConversionProviders, registerConversionProvider } from "./registry";
export {
  FLUTTERWAVE_CANDIDATE_PAIRS, FlutterwaveConversionProvider, FlutterwaveTransportError, flutterwaveConfigFromEnv,
  flutterwaveConfigured, flutterwavePairAmountOk,
  type FlutterwaveConfig, type FlutterwaveEnv, type FlutterwaveExecutionStatus, type FlutterwaveRawExecution,
  type FlutterwaveRawQuote, type FlutterwaveRawRead, type FlutterwaveTransport, type FlutterwaveTransportErrorCode,
} from "./flutterwave-provider";
export {
  authorizeConversion, conversionById, conversionByIdPublic, conversionByRef, conversionEventsFor, conversionReviewById, conversionReviewsFor, conversionsFor,
  decideConversionReview, executeAgentConversion, executeConversion, proposeConversionReview, quoteById, readConversion, requestQuote, reserveConversion, verifyConversionReceipt,
  type AgentConversionInput, type AuthorizeConversionInput, type ConversionQuoteResult, type DecideReviewInput, type ProposeReviewInput, type RequestQuoteInput, type ReserveConversionResult, type ReviewDecision,
} from "./service";
