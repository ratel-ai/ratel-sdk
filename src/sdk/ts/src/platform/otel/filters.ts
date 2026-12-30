/**
 * The signal filter that makes Ratel a well-behaved co-tenant on a provider it
 * does not own.
 *
 * OpenTelemetry's coexistence model is one provider with many processors, every
 * span fanning out to all of them. A host already running Langfuse or the Vercel
 * AI SDK adds a Ratel processor to their provider's `spanProcessors` to dual-export,
 * and this predicate keeps the host's framework noise (HTTP auto-instrumentation,
 * everything else) out of Ratel Platform — while still admitting the AI SDK's own run,
 * model and tool spans.
 *
 * Emission and delivery are separate: a span reaches every processor intact, and
 * only then does each destination's filter decide. Nothing is dropped at the source.
 */

import type { SdkLogRecord } from "@opentelemetry/sdk-logs";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";

/** Predicate deciding whether a finished span is forwarded to Ratel Platform. */
export type SpanFilter = (span: ReadableSpan) => boolean;

/** Predicate deciding whether an emitted log record is forwarded to Ratel Platform. */
export type LogFilter = (record: SdkLogRecord) => boolean;

/** Every Vercel AI SDK span name starts here; the prefix anchors the match below. */
const AI_SDK_SPAN_PREFIX = "ai.";

/**
 * Span-name markers for the AI SDK's **chat** model spans. The SDK names them
 * `<wrapper>.<operation>` — `ai.streamText.doStream`, `ai.generateObject.doGenerate`
 * — so the operation is a name fragment, not a prefix.
 *
 * `doEmbed` (`ai.embed` / `ai.embedMany`) and `doRerank` (`ai.rerank`) are absent on
 * purpose: see {@link aiSdkSignalFilter}.
 */
const AI_SDK_CHAT_OPERATIONS = ["doGenerate", "doStream"] as const;

/** The AI SDK's tool-execution span; its attributes all sit under `ai.toolCall.*`. */
const AI_SDK_TOOL_CALL_SPAN = "ai.toolCall";

/**
 * The AI SDK's run spans: one per `streamText` / `generateText` / … call, the parent of
 * its model and tool spans.
 */
const AI_SDK_RUN_SPANS: ReadonlySet<string> = new Set([
  "ai.generateText",
  "ai.streamText",
  "ai.generateObject",
  "ai.streamObject",
]);

/**
 * The `ai.*` attributes a run span keeps: what ran, with which settings, and the host's
 * own ids (`ai.telemetry.metadata.*`, `ai.settings.context.*`). A list of what stays, so
 * a content attribute that a later AI SDK adds does not leave the process.
 */
const AI_SDK_RUN_ATTRIBUTES = ["ai.operationId", "ai.model.", "ai.settings.", "ai.telemetry."];

/** Whether the span is a run of the Vercel AI SDK, above its model and tool spans. */
export function isAiSdkRunSpan(span: ReadableSpan): boolean {
  return AI_SDK_RUN_SPANS.has(span.name);
}

/**
 * A run span as Ratel Platform receives it: a copy without the prompt, the response and
 * the usage, which the model spans beneath it carry already (~100 KB per call). The ids,
 * times, status and events stay. The span itself is not changed: the host's other
 * processors share it.
 */
export function withoutRunContent(span: ReadableSpan): ReadableSpan {
  const attributes = Object.fromEntries(
    Object.entries(span.attributes).filter(
      ([key]) =>
        !key.startsWith(AI_SDK_SPAN_PREFIX) ||
        AI_SDK_RUN_ATTRIBUTES.some((kept) => key.startsWith(kept)),
    ),
  );
  return Object.create(span, { attributes: { value: attributes, enumerable: true } });
}

/**
 * Opt-in for the Vercel AI SDK's legacy `ai.*` telemetry — the run spans
 * (`ai.streamText`, `ai.generateText`, `ai.streamObject`, `ai.generateObject`), the chat
 * model spans (`ai.*.doGenerate` / `ai.*.doStream`) and the `ai.toolCall` span.
 *
 * The AI SDK still emits the pre-semconv `ai.*` namespace, so {@link ratelSignalFilter}'s
 * signal test alone would miss the run and tool spans. Ratel Platform normalizes the
 * model and tool spans into GenAI semconv on ingest.
 *
 * The run span is the parent of the others. Without it, Platform receives a run with no
 * root: no end, and no duration of its own. {@link RatelSpanProcessor} sends it without
 * its content. It has no `gen_ai.*` attribute, so Platform does not count it as a model
 * call.
 *
 * **Embedding and rerank spans** (`ai.embed.doEmbed`, `ai.embedMany.doEmbed`,
 * `ai.rerank.doRerank`, and the spans above them) stay out: they are the wrong operation.
 * Platform's normalizer stamps `gen_ai.operation.name = "chat"` on every model span it
 * accepts, so forwarding these would ingest embeddings as phantom chat completions — rows
 * with no messages and no tools. Platform has a distinct `"embeddings"` operation; turning
 * it on is a feature decision, not a side effect of this filter.
 *
 * The `ai.` prefix is required, not decorative: an unanchored substring match would
 * admit any host span whose name happens to contain `doStream`, which is exactly the
 * co-tenancy violation this module exists to prevent.
 */
export function aiSdkSignalFilter(span: ReadableSpan): boolean {
  if (span.name === AI_SDK_TOOL_CALL_SPAN || isAiSdkRunSpan(span)) return true;
  if (!span.name.startsWith(AI_SDK_SPAN_PREFIX)) return false;
  return AI_SDK_CHAT_OPERATIONS.some((operation) => span.name.includes(operation));
}

/**
 * Default span filter: forward only signal-bearing spans — a `ratel.*` span name,
 * any attribute key under `gen_ai.*` / `ratel.*`, or an AI SDK run/chat/tool span
 * ({@link aiSdkSignalFilter}).
 *
 * This is what lets Ratel share a provider with e.g. Langfuse + the Vercel AI SDK
 * and ingest only the gen_ai/ratel signal: the AI SDK's `gen_ai.*` spans plus
 * Ratel's own `ratel.search` / `execute_tool`.
 *
 * The AI SDK clause is a narrow, deliberate exception to "signal-bearing means
 * `gen_ai.*`". That SDK's telemetry predates the semconv and lives under `ai.*`, so the
 * spans are signal that doesn't say so in a key. It admits the run, chat model and
 * `ai.toolCall` spans, and nothing else — see {@link aiSdkSignalFilter}.
 *
 * Note it matches on span *name* and *attribute keys*, never on the emitting scope —
 * both Ratel and `@ai-sdk/otel` emit an `execute_tool <id>` span, and `gen_ai.*`
 * attributes appear on both. Selecting by signal rather than by emitter is deliberate:
 * Ratel Platform wants the GenAI signal whoever produced it.
 *
 * The corollary is worth knowing: **any** `ratel.*` attribute key opts a span in,
 * including one you added for your own bookkeeping. Namespace incidental attributes
 * outside `ratel.*` unless you mean to send the span.
 */
export function ratelSignalFilter(span: ReadableSpan): boolean {
  if (span.name.startsWith("ratel.")) return true;
  for (const key of Object.keys(span.attributes)) {
    if (key.startsWith("gen_ai.") || key.startsWith("ratel.")) return true;
  }
  return aiSdkSignalFilter(span);
}

/** Default Logs filter: Platform ingests only named events in the `ratel.*` namespace. */
export function ratelEventFilter(record: SdkLogRecord): boolean {
  return record.eventName?.startsWith("ratel.") ?? false;
}
