/**
 * The record of each managed prompt read: a `ratel.prompt.read` span with the prompt's name, the
 * version served and its source, so Ratel Platform knows which prompt version each run used.
 *
 * The span is a child of the active context, so it lands in the trace of the run that read the
 * prompt (a root span when no span is active). The SDK never writes these attributes on the
 * active span: that span may be the host's, and a `ratel.*` attribute opts a span into the
 * export to Ratel; a run that reads several prompts would also make them collide there.
 * The prompt text and the variables are never recorded.
 */

import { SpanKind, trace } from "@opentelemetry/api";
import {
  RATEL_PROMPT_NAME,
  RATEL_PROMPT_READ,
  RATEL_PROMPT_SOURCE,
  RATEL_PROMPT_VERSION,
} from "@ratel-ai/telemetry";

const TRACER_NAME = "@ratel-ai/sdk";

/** What a prompt read served. */
export interface PromptRead {
  readonly name: string;
  readonly version: number | null;
  readonly source: "platform" | "fallback";
}

/** Record one prompt read. Never throws: telemetry stays fail-open. */
export function recordPromptRead(read: PromptRead): void {
  try {
    const span = trace.getTracer(TRACER_NAME).startSpan(RATEL_PROMPT_READ, {
      kind: SpanKind.INTERNAL,
      attributes: {
        [RATEL_PROMPT_NAME]: read.name,
        ...(read.version === null ? {} : { [RATEL_PROMPT_VERSION]: String(read.version) }),
        [RATEL_PROMPT_SOURCE]: read.source,
      },
    });
    span.end();
  } catch {
    // Telemetry never breaks a prompt read.
  }
}
