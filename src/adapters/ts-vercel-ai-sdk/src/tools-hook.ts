import type { ToolsAdapter, ToolTyping } from "@ratel-ai/sdk/tools";
import { asSchema, type Tool } from "ai";

type Execute = (input: unknown, options: unknown) => unknown;

/** The types of AI SDK tools, for typed fakes: the input and the output of a `Tool`. */
export interface AiSdkTyping extends ToolTyping {
  // biome-ignore lint/suspicious/noExplicitAny: matches any output while reading the input.
  readonly input: this["tool"] extends Tool<infer I, any> ? I : unknown;
  // biome-ignore lint/suspicious/noExplicitAny: matches any input while reading the output.
  readonly output: this["tool"] extends Tool<any, infer O> ? O : unknown;
}

/** The mapping of AI SDK tools onto the tools hook: `aiSdk()` carries these fields. */
export function aiSdkToolsMapping(): Required<
  Pick<ToolsAdapter<Tool, AiSdkTyping>, "read" | "wrap" | "describe">
> {
  return {
    read(t, key) {
      const type = (t as { type?: string }).type;
      const execute = (t as { execute?: unknown }).execute;
      if (key === undefined || typeof execute !== "function") return undefined;
      if (type === "provider" || type === "provider-defined") return undefined;
      const description = typeof t.description === "string" ? t.description : "";
      return { name: key, description, inputSchema: jsonSchemaOf(t.inputSchema) };
    },
    wrap(t, call) {
      const real = (t as { execute: Execute }).execute;
      return {
        ...t,
        execute: (input: unknown, options: unknown) => call(input, () => real(input, options)),
      } as Tool;
    },
    describe(t, description) {
      return { ...t, description } as Tool;
    },
  };
}

// The JSON schema of an AI SDK schema (zod, a JSON Schema wrapper, …). A schema that resolves
// only asynchronously is declared without one.
function jsonSchemaOf(schema: unknown): unknown {
  try {
    const converted = asSchema(schema as never).jsonSchema as unknown;
    if (converted && typeof (converted as { then?: unknown }).then === "function") return undefined;
    return converted;
  } catch {
    return undefined;
  }
}
