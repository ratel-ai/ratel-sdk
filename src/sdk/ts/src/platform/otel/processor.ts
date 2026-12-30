/**
 * The Ratel Platform destination: one processor you add to a provider you own.
 *
 * Ratel ships no provider bootstrap. The host always owns the `NodeSDK` and
 * therefore owns flush and shutdown; this processor is a composable tenant on it:
 *
 * ```ts
 * const sdk = new NodeSDK({
 *   spanProcessors: [
 *     new RatelSpanProcessor(),   // → Ratel Platform
 *     ...yourExistingProcessors,  // keep working untouched
 *   ],
 * });
 * sdk.start();
 * ```
 *
 * It is thin sugar over a standard `BatchSpanProcessor` + OTLP exporter: Platform
 * defaults for endpoint and auth, plus a signal filter so Ratel ingests only the
 * `gen_ai.*` / `ratel.*` stream rather than everything the host's provider sees.
 *
 * Content capture rides the trace signal — Platform reads the
 * `gen_ai.client.inference.operation.details` EventRecord as a span event on the
 * anchor span — so forwarding spans forwards captured content with them. Named
 * `ratel.*` log records use the separate `RatelLogRecordProcessor` export.
 */

import type { Context } from "@opentelemetry/api";
import { propagation } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type Span,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { VCS_REF_HEAD_REVISION } from "@ratel-ai/telemetry";
import { commitFromEnv } from "./commit.js";
import { type RatelOtlpOptions, resolveOtlpConfig } from "./config.js";
import {
  isAiSdkRunSpan,
  ratelSignalFilter,
  type SpanFilter,
  withoutRunContent,
} from "./filters.js";

/**
 * Baggage keys under this prefix are copied onto every span as attributes at
 * `onStart` — the framework-agnostic seam for experiment arm stamping (RS-33).
 */
export const EXPERIMENT_BAGGAGE_PREFIX = "ratel.experiment.";

/** Options for {@link RatelSpanProcessor}. */
export interface RatelSpanProcessorOptions extends RatelOtlpOptions {
  /**
   * Set `false` for a strict no-op: no endpoint/auth resolution, no environment
   * read, no exporter, no baggage copying. The safe way to keep the wiring in
   * place while telemetry is off.
   */
  enabled?: boolean;
  /**
   * Override {@link ratelSignalFilter}; `() => true` forwards every span. With any filter,
   * a run span of the Vercel AI SDK (`ai.streamText`, …) is sent without its content.
   */
  spanFilter?: SpanFilter;
  /**
   * Replace the default OTLP exporter — for tests, proxies, or a transport of your
   * own. Supplying one bypasses endpoint/auth resolution entirely.
   */
  exporter?: SpanExporter;
}

/**
 * A filtered `BatchSpanProcessor` over the Ratel Platform OTLP exporter.
 *
 * Carries no resource: the host's provider owns `service.name`. Registers nothing
 * globally — in particular it never installs or replaces the host's `ContextManager`,
 * though {@link EXPERIMENT_BAGGAGE_PREFIX} copying does require the host to have one
 * registered for baggage to propagate at all.
 *
 * One deliberate cross-tenant effect: the experiment attributes, and the running commit
 * (`vcs.ref.head.revision`, when `RATEL_COMMIT`, `GITHUB_SHA` or a host's commit variable
 * names one), are written onto the span itself at `onStart`, so every processor on the
 * shared provider sees them, not just this one. That is what makes arm stamping
 * framework-agnostic.
 */
export class RatelSpanProcessor implements SpanProcessor {
  private readonly inner: SpanProcessor | undefined;
  private readonly spanFilter: SpanFilter;
  private readonly commit: string | undefined;

  constructor(options: RatelSpanProcessorOptions = {}) {
    const { enabled = true, spanFilter = ratelSignalFilter, exporter, ...otlp } = options;
    this.spanFilter = spanFilter;
    // Short-circuit before touching config or the environment: `enabled: false`
    // must be observably free of side effects.
    this.inner = enabled ? new BatchSpanProcessor(exporter ?? traceExporter(otlp)) : undefined;
    this.commit = enabled ? commitFromEnv() : undefined;
  }

  onStart(span: Span, parentContext: Context): void {
    if (!this.inner) return;
    copyExperimentBaggage(span, parentContext);
    // Every span, not only the root: the signal filter drops a host's root span (an
    // HTTP request), and Ratel reads the commit from the spans it receives.
    // A commit the host set on the span wins.
    if (this.commit && span.attributes[VCS_REF_HEAD_REVISION] === undefined) {
      span.setAttribute(VCS_REF_HEAD_REVISION, this.commit);
    }
    this.inner.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (!this.inner) return;
    if (!this.spanFilter(span)) return;
    this.inner.onEnd(isAiSdkRunSpan(span) ? withoutRunContent(span) : span);
  }

  forceFlush(): Promise<void> {
    return this.inner?.forceFlush() ?? Promise.resolve();
  }

  shutdown(): Promise<void> {
    return this.inner?.shutdown() ?? Promise.resolve();
  }
}

/**
 * Build the OTLP `http/protobuf` trace exporter at the resolved Ratel Platform route.
 * Exposed for callers batching it themselves; {@link RatelSpanProcessor} wraps it.
 */
export function ratelTraceExporter(options: RatelOtlpOptions = {}): OTLPTraceExporter {
  return traceExporter(options);
}

function traceExporter(options: RatelOtlpOptions): OTLPTraceExporter {
  const { url, headers, userAgent } = resolveOtlpConfig(options);
  return new OTLPTraceExporter({ url, headers, userAgent });
}

/**
 * Copy `ratel.experiment.*` baggage entries onto the span as attributes. Reads the
 * host's context; never registers or replaces a `ContextManager` of its own.
 */
function copyExperimentBaggage(span: Span, parentContext: Context): void {
  const baggage = propagation.getBaggage(parentContext);
  if (!baggage) return;
  for (const [key, entry] of baggage.getAllEntries()) {
    if (key.startsWith(EXPERIMENT_BAGGAGE_PREFIX)) span.setAttribute(key, entry.value);
  }
}
