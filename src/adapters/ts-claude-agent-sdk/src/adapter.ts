import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { ToolCallError } from "@ratel-ai/sdk/serve";
import type { ToolsAdapter } from "@ratel-ai/sdk/tools";
import { z } from "zod";

/** The answer of an MCP tool: `CallToolResult` of `@modelcontextprotocol/sdk`. */
type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

/** A tool of an in-process MCP server, whatever its input shape. */
export type AnySdkMcpTool = Omit<SdkMcpToolDefinition, "handler"> & {
  // biome-ignore lint/suspicious/noExplicitAny: the input of each tool is its own.
  handler: (args: any, extra: unknown) => Promise<CallToolResult>;
};
type AnyTool = AnySdkMcpTool;

/** The input of a tool made with `tool()`: what its handler takes. Typed fakes take the same. */
export type ToolInput<T> = T extends { handler: (args: infer A, extra: unknown) => unknown }
  ? A
  : never;

/** The answer of a tool made with `tool()`: a `CallToolResult`. */
export type ToolOutput<T> = T extends { handler: (...args: never[]) => Promise<infer R> }
  ? R
  : never;

// The names of the tools that the adapter read in this process. The PreToolUse hook of
// `ratelHooks()` leaves their calls to their own handlers.
const hookedNames = new Set<string>();

/** @internal Whether the adapter read a tool of this name. */
export function isHookedTool(name: string): boolean {
  return hookedNames.has(name);
}

/** @internal For tests: forget the hooked tool names. */
export function forgetHookedTools(): void {
  hookedNames.clear();
}

const adapter: ToolsAdapter<AnyTool> = {
  read: (tool) => {
    if (typeof tool?.handler !== "function" || typeof tool.name !== "string") return undefined;
    hookedNames.add(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: jsonSchemaOf(tool.inputSchema),
    };
  },
  wrap: (tool, call) => ({
    ...tool,
    handler: async (args: unknown, extra: unknown): Promise<CallToolResult> => {
      try {
        return toCallToolResult(await call(args, () => tool.handler(args, extra)));
      } catch (error) {
        // A call the run refuses (`no_fake`, `no_fixture`) answers the model with the error.
        if (error instanceof ToolCallError) {
          return {
            content: [{ type: "text", text: `${error.code}: ${error.message}` }],
            isError: true,
          };
        }
        throw error;
      }
    },
  }),
  describe: (tool, description) => ({ ...tool, description }),
  execute: (tool, input) => tool.handler(input ?? {}, {}),
};

/**
 * The Claude Agent SDK adapter of the tools hook: the second argument of `ratelTools()` of
 * `@ratel-ai/sdk/tools`. Give the hook the tools of an in-process MCP server as they are (each
 * made with `tool()` of `@anthropic-ai/claude-agent-sdk`) and pass what it returns to
 * `createSdkMcpServer()`:
 *
 * ```ts
 * const tools = ratelTools([lookupOrder, refundOrder], claudeAgentSdk(), { fakes });
 * const shop = createSdkMcpServer({ name: "shop", tools });
 * ```
 *
 * The hook declares each tool to Ratel (its name, description and the JSON schema of its input),
 * applies the mode of each sandbox run to its calls, and sets the description a run asks for.
 * A call that the run refuses (`no_fake`, `no_fixture`) answers the model with an error result.
 * A fake can answer with a `CallToolResult` (`{ content: [...] }`), a string, or any value: a value
 * that is not a `CallToolResult` goes to the model as text (JSON for an object).
 *
 * The name of a tool is the name it was made with (`refund_order`), not the name the model sees
 * through the server (`mcp__shop__refund_order`).
 */
export function claudeAgentSdk(): ToolsAdapter<AnySdkMcpTool> {
  return adapter;
}

function jsonSchemaOf(shape: unknown): unknown {
  if (!shape || typeof shape !== "object") return undefined;
  try {
    return z.toJSONSchema(z.object(shape as z.ZodRawShape), { unrepresentable: "any" });
  } catch {
    return undefined;
  }
}

function toCallToolResult(value: unknown): CallToolResult {
  if (
    value !== null &&
    typeof value === "object" &&
    Array.isArray((value as { content?: unknown }).content)
  ) {
    return value as CallToolResult;
  }
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  return { content: [{ type: "text", text }] };
}
