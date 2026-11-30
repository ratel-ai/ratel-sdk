/**
 * `@ratel-ai/sdk/otel` — the Ratel Platform telemetry destination.
 *
 * Imported from a subpath on purpose: `@ratel-ai/sdk/platform` stays free of the exporters for
 * consumers who only manage a catalog, and the OpenTelemetry packages are optional
 * peers that only telemetry users install. A missing peer fails at module resolution
 * — explicitly, at import time — rather than somewhere deep in a runtime code path.
 *
 * ```ts
 * import { NodeSDK } from "@opentelemetry/sdk-node";
 * import { RatelLogRecordProcessor, RatelSpanProcessor } from "@ratel-ai/sdk/otel";
 *
 * const sdk = new NodeSDK({
 *   spanProcessors: [new RatelSpanProcessor()],
 *   logRecordProcessors: [new RatelLogRecordProcessor()],
 * });
 * sdk.start();
 * ```
 *
 * You own the provider; Ratel ships no bootstrap and registers nothing globally.
 * Flush and shutdown belong to the host.
 */

export { commitFromEnv } from "./commit.js";
export {
  API_KEY_ENV,
  OTLP_ENDPOINT_ENV,
  OTLP_LOGS_ENDPOINT_ENV,
  type RatelOtlpLogsOptions,
  type RatelOtlpOptions,
  type ResolvedOtlpConfig,
  resolveOtlpConfig,
  resolveOtlpLogsConfig,
} from "./config.js";
export {
  aiSdkSignalFilter,
  type LogFilter,
  ratelEventFilter,
  ratelSignalFilter,
  type SpanFilter,
} from "./filters.js";
export {
  RatelLogRecordProcessor,
  type RatelLogRecordProcessorOptions,
  ratelLogExporter,
} from "./log-processor.js";
export {
  EXPERIMENT_BAGGAGE_PREFIX,
  RatelSpanProcessor,
  type RatelSpanProcessorOptions,
  ratelTraceExporter,
} from "./processor.js";
