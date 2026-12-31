import { awaitAllCallbacks } from "@langchain/core/callbacks/promises";
import type { StructuredTool } from "@langchain/core/tools";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import {
  type AgentRunOptions,
  fakeFor,
  ratelTools,
  recordUsage,
  refuseOutsideDescriptions,
  type ServeHandle,
  type ServeOptions,
  serveAgent,
  type ToolsAdapter,
  type ToolTyping,
} from "@ratel-ai/sdk/tools";

/** The protected method of a LangChain tool (`StructuredTool`) that runs it. */
type Call = (arg: unknown, runManager?: unknown, config?: unknown) => unknown;

/** The part of a LangChain tool that the hook reads. */
interface LangChainToolShape {
  name?: string;
  description?: string;
  schema?: unknown;
  responseFormat?: string;
}

/**
 * The types of LangChain tools, for typed fakes: the input from the tool's `schema`, the output
 * from what the tool returns.
 */
export interface LangGraphTyping extends ToolTyping {
  // biome-ignore lint/suspicious/noExplicitAny: matches any other type parameter of the tool.
  readonly input: this["tool"] extends StructuredTool<any, infer I, any, any, any> ? I : unknown;
  // biome-ignore lint/suspicious/noExplicitAny: matches any other type parameter of the tool.
  readonly output: this["tool"] extends StructuredTool<any, any, any, infer O, any> ? O : unknown;
}

/**
 * The mapping of LangChain tools (`tool(fn, …)`, `DynamicStructuredTool`, a `StructuredTool`
 * class, tools of `langchain-mcp-adapters`) onto the tools hook of `@ratel-ai/sdk/tools`. The
 * name of a tool is its `name`. The schema still checks the input before the mode applies. Each
 * copy keeps the tool's class.
 */
export function langGraphToolsMapping(): Required<
  Pick<ToolsAdapter<LangChainToolShape, LangGraphTyping>, "read" | "wrap" | "describe">
> {
  return {
    read(t) {
      const call = (t as { _call?: unknown })._call;
      if (typeof call !== "function" || !t.name) return undefined;
      return {
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: jsonSchemaOf(t.schema),
      };
    },
    wrap(t, call) {
      const real = (t as { _call: Call })._call;
      const copy = cloneTool(t);
      (copy as { _call: Call })._call = (arg, runManager, config) => {
        const result = call(arg ?? {}, () => real.call(t, arg, runManager, config));
        if (t.responseFormat !== "content_and_artifact") return result;
        return Promise.resolve(result).then(contentAndArtifact);
      };
      return copy;
    },
    describe(t, description) {
      const copy = cloneTool(t);
      copy.description = description;
      return copy;
    },
  };
}

/**
 * A fake for mode `simulated`, for the `fakes` of {@link serve}:
 *
 * - `fake(tool, fn)`: `fn` gets the tool's input and returns its output, both typed from the
 *   LangChain tool; a value in place of `fn` is the answer of every call;
 * - `fake("name", fn)`: by name, untyped.
 *
 * Fakes belong in the eval entry only, next to `serve`.
 */
export const fake = fakeFor<LangGraphTyping>();

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. */
  agent: string;
}

/**
 * The tools of a graph, wrapped for Ratel: wrap the list the code passes to `bindTools` and
 * `ToolNode` (or `createReactAgent`). Inside a run of {@link serve}, each tool applies the run's
 * mode, and the run lists the tools when it starts; a run that sets a description other than the
 * tool's own fails with `override_unsupported`, as the graph was built before it. In production
 * the tools go in the agent's catalog at the first call of one of them, and again when it
 * changes. Outside a run, the tools run as before. Returns the tools in the same shape and type.
 */
export function withRatel<TOOLS extends readonly object[]>(
  tools: TOOLS,
  options: WithRatelOptions,
): TOOLS {
  if (typeof options?.agent !== "string" || options.agent === "") {
    throw new TypeError('ratel: withRatel needs the agent\'s name: { agent: "..." }.');
  }
  return ratelTools(tools as readonly LangChainToolShape[], langGraphToolsMapping(), {
    agent: options.agent,
  }) as unknown as TOOLS;
}

/** A compiled LangGraph graph (or any runnable) that takes `{ messages }`. */
export interface MessagesGraph {
  // biome-ignore lint/suspicious/noExplicitAny: a graph's state and config are its own.
  invoke(input: { messages: any[] }, config?: any): Promise<unknown>;
}

/** Options of {@link serve}. */
export type LangGraphServeOptions = AgentRunOptions & ServeOptions;

/**
 * Serve a compiled LangGraph graph on Ratel's run contract: the entry point of the agent's
 * image. Each run invokes the graph with the run's messages; the output is the content of the
 * graph's last message. The graph's tools take the run's modes through {@link withRatel}. `fakes`
 * answer the tools in mode `simulated`. The traces of LangSmith leave after each run.
 */
export function serve(
  graph: MessagesGraph,
  options: LangGraphServeOptions = {},
): Promise<ServeHandle> {
  if (graph === null || typeof graph?.invoke !== "function") {
    throw new TypeError("ratel: serve() takes a compiled graph: an object with invoke().");
  }
  return serveAgent(
    async (call) => {
      // The graph and its tools were built before the run: a description the run sets cannot
      // reach the model, so the run fails before any tool runs.
      refuseOutsideDescriptions();
      const state = (await graph.invoke({ messages: call.messages })) as { messages?: unknown[] };
      const messages = Array.isArray(state?.messages) ? state.messages : [];
      recordGraphUsage(messages.slice(call.messages.length));
      const last = messages.at(-1) as { content?: unknown } | undefined;
      return last?.content ?? state;
    },
    { ...options, framework: { flush: awaitAllCallbacks } },
  );
}

// The tokens of the model calls of a run: the usage of each new AI message.
function recordGraphUsage(messages: unknown[]): void {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const message of messages) {
    const usage = (
      message as { usage_metadata?: { input_tokens?: number; output_tokens?: number } }
    )?.usage_metadata;
    inputTokens += usage?.input_tokens ?? 0;
    outputTokens += usage?.output_tokens ?? 0;
  }
  if (inputTokens > 0 || outputTokens > 0) recordUsage({ inputTokens, outputTokens });
}

// The JSON schema of a tool's schema (zod or JSON schema). A schema that cannot convert is
// declared without one.
function jsonSchemaOf(schema: unknown): unknown {
  if (schema === undefined || schema === null) return undefined;
  try {
    return toJsonSchema(schema as never);
  } catch {
    return undefined;
  }
}

// A tool with `responseFormat: "content_and_artifact"` (the tools of `@langchain/mcp-adapters`)
// returns `[content, artifact]`. A fake's or a fixture's plain value becomes one text block, with
// no artifact: a string as it is, another value as JSON.
function contentAndArtifact(result: unknown): unknown {
  if (Array.isArray(result) && result.length === 2) return result;
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return [[{ type: "text", text }], undefined];
}

function cloneTool<T extends object>(t: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(t)), t) as T;
}
