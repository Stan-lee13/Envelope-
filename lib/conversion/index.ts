/** Provider-neutral conversion domain (Phase 2). See docs/CONVERSION_ARCHITECTURE.md. */
export {
  CONVERSION_RECEIPT_VERSION, CONVERSION_STATES, LOCKED_CONVERSION_STATES, PROVIDER_MODES,
  ConversionError, type ConversionAssetPair, type ConversionProvider, type ConversionProviderCapabilities,
  type ConversionReceipt, type ConversionReceiptBody, type ConversionState, type ProviderExecuteRequest,
  type ProviderExecutionResult, type ProviderMode, type ProviderQuote, type ProviderQuoteRequest, type ProviderReadRequest,
  type ProviderReadResult,
} from "./types";
export { expectedToAtomic, quoteFingerprint, validateProviderQuote, type ValidatedQuote } from "./validation";
export { MOCK_PROVIDER_ID, MockConversionProvider, type MockConversionProviderOptions, type MockConversionScenario } from "./mock-provider";
export { forgetConversionProviders, getConversionProvider, listConversionProviders, registerConversionProvider } from "./registry";
export {
  FLUTTERWAVE_CANDIDATE_PAIRS, FlutterwaveConversionProvider, FlutterwaveTransportError, flutterwaveConfigFromEnv,
  flutterwaveConfigured, flutterwavePairAmountOk,
  type FlutterwaveConfig, type FlutterwaveEnv, type FlutterwaveExecutionStatus, type FlutterwaveRawExecution,
  type FlutterwaveRawQuote, type FlutterwaveRawRead, type FlutterwaveTransport, type FlutterwaveTransportErrorCode,
} from "./flutterwave-provider";
export {
  authorizeConversion, conversionById, conversionByRef, conversionEventsFor, conversionsFor, executeConversion, readConversion,
  requestQuote, reserveConversion, verifyConversionReceipt,
  type AuthorizeConversionInput, type ConversionQuoteResult, type RequestQuoteInput, type ReserveConversionResult,
} from "./service";
