export {
	computeBackoffDelay,
	DEFAULT_BACKOFF_POLICY,
	type BackoffDecision,
	type BackoffInput,
	type BackoffPolicy,
} from './backoff.js';
export {
	CIRCUIT_STATE_VALUE,
	CircuitBreaker,
	type CircuitBreakerOptions,
	type CircuitState,
} from './circuit-breaker.js';
export { systemClock, systemSleep, type Clock, type RandomFn, type SleepFn } from './clock.js';
export {
	formatSafeConfigSummary,
	loadConfig,
	parseHostRates,
	parseRateSpec,
	type RateLimitMode,
	type RotatorConfig,
} from './config.js';
export {
	checkDestinationPolicy,
	checkResolvedAddresses,
	formatAuthority,
	normalizeHost,
	type DestinationPolicyResult,
} from './destination-policy.js';
export { noWhitespaceOrControl } from './validation.js';
export { createStderrLogger, formatSafeError, redactCredentialsInText, type RotatorLogger } from './logger.js';
export {
	createRotatorMetrics,
	ROTATOR_METER_NAME,
	type CreateRotatorMetricsOptions,
	type RecordRequestMetricInput,
	type RecordThrottledMetricInput,
	type RequestOutcome,
	type RotatorMetrics,
	type ThrottleReason,
} from './metrics.js';
export {
	createRotatorProxyServer,
	type HostResolver,
	type RotatorProxyServer,
	type RotatorProxyServerOptions,
} from './proxy-server.js';
export {
	computeGcraParameters,
	evaluateGcra,
	GCRA_FLOAT_EPSILON,
	type GcraEvaluation,
	type GcraParameters,
	type GcraState,
} from './rate-limit/gcra.js';
export { InMemoryRateLimitStore, type InMemoryRateLimitStoreOptions } from './rate-limit/memory-store.js';
export {
	validateRateLimitPolicy,
	type RateLimitDecision,
	type RateLimitPolicy,
	type RateLimitReason,
	type RateLimitStore,
} from './rate-limit/store.js';
export {
	GCRA_CONSUME_LUA,
	HOST_PAUSE_LUA,
	normalizeValkeyUrl,
	ValkeyRateLimitStore,
	type ValkeyRateLimitStoreOptions,
} from './rate-limit/valkey-store.js';
export { parseRetryAfter } from './retry-after.js';
export {
	sanitizeUpstreamUrl,
	UpstreamPool,
	type UpstreamAcquisition,
	type UpstreamHandle,
	type UpstreamPoolOptions,
	type UpstreamSnapshot,
} from './upstream-pool.js';
