import { currentRun, ToolCallError } from "@ratel-ai/sdk/serve";
import { type Fake, type ToolsAdapter, type ToolTyping, withFake } from "@ratel-ai/sdk/tools";
import { tool as aiTool, asSchema, type Tool } from "ai";

/** The types of AI SDK tools, for typed fakes: the input and the output of a `Tool`. */
export interface AiSdkTyping extends ToolTyping {
  // biome-ignore lint/suspicious/noExplicitAny: matches any output while reading the input.
  readonly input: this["tool"] extends Tool<infer I, any> ? I : unknown;
  // biome-ignore lint/suspicious/noExplicitAny: matches any input while reading the output.
  readonly output: this["tool"] extends Tool<any, infer O> ? O : unknown;
}

// The real `execute` of a tool built by `tool()`. Its own `execute` refuses a run until the
// record is named, so a simulated run never reaches the real function by mistake.
const REAL_EXECUTE = Symbol.for("@ratel-ai/vercel-ai-sdk.real-execute");

type Execute = (input: unknown, options: unknown) => unknown;

/** A definition of AI SDK's `tool()`, plus the fake of the tool in Ratel's `simulated` mode. */
export type ToolWithFake<INPUT, OUTPUT> = Tool<INPUT, OUTPUT> & {
  /**
   * The fake of the tool in mode `simulated`: a function of the tool's input that returns its
   * output (or a promise of it), or a fixed output.
   */
  fake?: Fake<NoInfer<INPUT>, NoInfer<OUTPUT>>;
};

/**
 * AI SDK's `tool()`, with one more prop: `fake`, typed from the tool's input and output. The
 * result is the AI SDK tool. Name the tools by passing their record through
 * `ratelTools(tools, aiSdk())`: the keys are the names. Outside a Ratel run the tool runs as
 * before; inside one, a tool whose record was not named fails with the code `not_named`.
 *
 * ```ts
 * import { tool } from "@ratel-ai/vercel-ai-sdk";
 *
 * const refundOrder = tool({
 *   description: "Refunds an order.",
 *   inputSchema: z.object({ orderId: z.string() }),
 *   execute: async ({ orderId }) => payments.refund(orderId),
 *   fake: ({ orderId }) => ({ orderId, status: "refunded" }),
 * });
 * await generateText({ model, tools: ratelTools({ refundOrder }, aiSdk()), prompt });
 * ```
 */
export function tool<INPUT, OUTPUT>(definition: ToolWithFake<INPUT, OUTPUT>): Tool<INPUT, OUTPUT> {
  const { fake, ...rest } = definition as ToolWithFake<INPUT, OUTPUT> & { fake?: unknown };
  const built = aiTool(rest as never) as Tool<INPUT, OUTPUT>;
  const execute = (built as { execute?: Execute }).execute;
  if (typeof execute !== "function") return built;
  const guarded = {
    ...built,
    execute: (input: unknown, options: unknown) => {
      if (currentRun()) {
        return Promise.reject(
          new ToolCallError(
            "not_named",
            "This tool runs in a Ratel run without a name: pass its record through ratelTools(tools, aiSdk()).",
          ),
        );
      }
      return execute(input, options);
    },
  };
  const result = Object.hasOwn(definition, "fake") ? withFake(guarded, fake) : guarded;
  // Set after withFake: its copy keeps only the enumerable fields.
  Object.defineProperty(result, REAL_EXECUTE, { value: execute, enumerable: false });
  return result as Tool<INPUT, OUTPUT>;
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
      const real = realExecute(t);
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

function realExecute(t: Tool): Execute {
  const carried = (t as unknown as Record<symbol, unknown>)[REAL_EXECUTE];
  if (typeof carried === "function") return carried as Execute;
  return (t as { execute: Execute }).execute;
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
