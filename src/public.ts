/** Supported package entry point. Legacy utilities remain available through /compat. */
export type * from "./types.js";
export type { FanoutClientConfig, LocalDocumentIndexOptions, Account, UsageStore, ProviderOptions,
  NativeFetchTransportOptions, PinnedConnectAdapter, PinnedConnectionRawResponse, PinnedConnectionRequest,
  SsrfValidationOptions, ChromeStorageAreaLike, ChromeStorageCacheOptions, SavingsMetrics } from "./index.js";
export {
  FANOUT_VERSION, FanoutClient, EngineRegistry, NativeFetchTransport, IsomorphicDomParser,
  LocalDocumentIndex, MemoryCacheStore, ChromeStorageCacheStore, RobotsTxtPolicy,
  IndexCapacityError, FanoutError, HttpError, RedirectNotFollowedError, EngineBlockedError, UnsupportedMediaTypeError,
  SsrfBlockedError, RobotsBlockedError, FANOUT_LLM_TOOLS, dispatchFanoutToolCall,
  ENGINE_PRESETS, ALL_ENGINE_IDS, ALL_CATEGORIES, DEFAULT_SETTINGS, parseSettingsYaml,
  validateFanoutSettings, extractCharsetFromContentType, estimateTokens
} from "./index.js";
