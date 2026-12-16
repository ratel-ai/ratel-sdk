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
import * as vocabulary from "@ratel-ai/telemetry";

const TRACER_NAME = "@ratel-ai/sdk";

// A namespace import with fallbacks: the SDK still loads with a `@ratel-ai/telemetry` released
// before the prompt read vocabulary (the two ship on separate trains), where a named import of a
// missing export would fail when the module loads.
const RATEL_PROMPT_READ: string = vocabulary.RATEL_PROMPT_READ ?? "ratel.prompt.read";
const RATEL_PROMPT_NAME: string = vocabulary.RATEL_PROMPT_NAME ?? "ratel.prompt.name";
const RATEL_PROMPT_VERSION: string = vocabulary.RATEL_PROMPT_VERSION ?? "ratel.prompt.version";
const RATEL_PROMPT_SOURCE: string = vocabulary.RATEL_PROMPT_SOURCE ?? "ratel.prompt.source";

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
