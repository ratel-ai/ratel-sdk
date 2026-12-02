import type {
  AnyZodRawShape,
  InferShape,
  SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import { ToolCallError } from "@ratel-ai/sdk/serve";
import type { ToolsAdapter, ToolTyping } from "@ratel-ai/sdk/tools";
import { z } from "zod";

/** The answer of an MCP tool: `CallToolResult` of `@modelcontextprotocol/sdk`. */
type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition["handler"]>>;

/** A tool of an in-process MCP server, whatever its input shape. */
export type AnySdkMcpTool = Omit<SdkMcpToolDefinition, "handler"> & {
  // biome-ignore lint/suspicious/noExplicitAny: the input of each tool is its own.
  handler: (args: any, extra: unknown) => Promise<CallToolResult>;
};
type AnyTool = AnySdkMcpTool;

/**
 * The types of Claude Agent SDK tools, for typed fakes: the input of a tool is the input of its
 * zod shape, and its output a `CallToolResult`.
 */
export interface ClaudeAgentSdkTyping extends ToolTyping {
  readonly input: this["tool"] extends SdkMcpToolDefinition<infer S extends AnyZodRawShape>
    ? InferShape<S>
    : unknown;
  readonly output: CallToolResult;
}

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

const adapter: ToolsAdapter<AnyTool, ClaudeAgentSdkTyping> = {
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
};

/**
 * The mapping of Claude Agent SDK tools onto the tools hook, for `ratelTools()` of
 * `@ratel-ai/sdk/tools`: `serve()` and `withRatel()` give it the tools of each in-process MCP
 * server. Each hooked tool applies the mode of each sandbox run to its calls and takes the
 * description a run sets. A call that the run refuses (`no_fake`, `no_fixture`) answers the model
 * with an error result. A fake answers with a `CallToolResult` (`{ content: [...] }`); any other
 * value goes to the model as text (JSON for an object).
 *
 * The name of a tool is the name it was made with (`refund_order`), not the name the model sees
 * through the server (`mcp__shop__refund_order`).
 */
export function claudeAgentSdk(): ToolsAdapter<AnySdkMcpTool, ClaudeAgentSdkTyping> {
  return adapter;
}

// The JSON schema of a tool's input: a zod raw shape (a tool made with `tool()`) or a zod object
// (a tool that an MCP server registered).
function jsonSchemaOf(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return undefined;
  try {
    const zod = "_zod" in schema ? (schema as z.ZodType) : z.object(schema as z.ZodRawShape);
    return z.toJSONSchema(zod, { unrepresentable: "any" });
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
