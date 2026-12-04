import { type Agent, type FunctionTool, run, type ToolExecuteArgument } from "@openai/agents";
import { ToolCallError } from "@ratel-ai/sdk/serve";
import {
  type AgentMessage,
  type AgentRunOptions,
  fakeFor,
  ratelTools,
  recordUsage,
  type ServeHandle,
  type ServeOptions,
  serveAgent,
  type ToolsAdapter,
  type ToolTyping,
} from "@ratel-ai/sdk/tools";

/** The part of a tool of `@openai/agents` that the hook reads. */
interface AgentTool {
  type?: string;
  name?: string;
  description?: string;
  parameters?: unknown;
  // biome-ignore lint/suspicious/noExplicitAny: the SDK types the context per agent.
  invoke?: (runContext: any, input: string, details?: any) => Promise<unknown>;
}

/**
 * The types of OpenAI Agents function tools, for typed fakes: the input from the tool's
 * `parameters`. The output is not typed: a `FunctionTool` does not keep the type of what its
 * `execute` returns.
 */
export interface OpenAIAgentsTyping extends ToolTyping {
  // biome-ignore lint/suspicious/noExplicitAny: matches any context and result.
  readonly input: this["tool"] extends FunctionTool<any, infer P, any>
    ? ToolExecuteArgument<P>
    : unknown;
  readonly output: object | string | number | boolean | null;
}

/**
 * The mapping of OpenAI Agents tools onto the tools hook of `@ratel-ai/sdk/tools`. The name of a
 * tool is its `name`. Only function tools are wrapped: hosted tools (web search, file search, …)
 * run at the provider and stay as they are. A refused call (`no_fake`, `no_fixture`) answers the
 * model with the error, as a failing tool does.
 */
export function openAIAgentsToolsMapping(): Required<
  Pick<ToolsAdapter<AgentTool, OpenAIAgentsTyping>, "read" | "wrap" | "describe">
> {
  return {
    read(t) {
      if (t.type !== "function" || typeof t.invoke !== "function" || !t.name) return undefined;
      return {
        name: t.name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: t.parameters,
      };
    },
    wrap(t, call) {
      const invoke = t.invoke as NonNullable<AgentTool["invoke"]>;
      const copy = cloneTool(t);
      copy.invoke = async (runContext: unknown, input: string, details?: unknown) => {
        try {
          return await call(parse(input), () => invoke.call(t, runContext, input, details));
        } catch (error) {
          if (error instanceof ToolCallError) return `Error (${error.code}): ${error.message}`;
          throw error;
        }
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
 * - `fake(tool, fn)`: `fn` gets the tool's parsed input and returns its output, both typed from
 *   the function tool; a value in place of `fn` is the answer of every call;
 * - `fake("name", fn)`: by name, untyped.
 *
 * Fakes belong in the eval entry only, next to `serve`.
 */
export const fake = fakeFor<OpenAIAgentsTyping>();

/** Options of {@link serve}. */
export interface OpenAIAgentsServeOptions extends AgentRunOptions, ServeOptions {
  /** The agent's name in its catalog. Default: the agent's `name`. */
  agent?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: any context and output of an agent.
type AnyAgent = Agent<any, any>;

/**
 * Serve an OpenAI Agents `Agent` on Ratel's run contract: the entry point of the agent's image.
 * Each run calls `run()` of `@openai/agents` with the run's messages, on a clone of the agent
 * whose function tools take the run's modes and descriptions; the tools go in the agent's
 * catalog. The output is the run's `finalOutput`. `fakes` answer the tools in mode `simulated`.
 */
export function serve(
  agent: AnyAgent,
  options: OpenAIAgentsServeOptions = {},
): Promise<ServeHandle> {
  const { agent: name, ...rest } = options;
  const catalog = name ?? agent.name;
  return serveAgent(async (call) => {
    const tools = ratelTools(agent.tools as AgentTool[], openAIAgentsToolsMapping(), {
      agent: catalog,
    });
    const result = await run(
      agent.clone({ tools: tools as AnyAgent["tools"] }),
      inputItems(call.messages) as never,
    );
    const usage = (
      result as { state?: { usage?: { inputTokens?: number; outputTokens?: number } } }
    ).state?.usage;
    if (usage) {
      recordUsage({
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      });
    }
    return result.finalOutput;
  }, rest);
}

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. Default: the agent's `name`. */
  agent?: string;
}

/**
 * The agent's tools in its Ratel catalog, for production: returns a clone of the agent whose
 * catalog goes out at the first call of one of its tools, and again when it changes. Outside a
 * run, the tools run as before. Takes no fakes.
 */
export function withRatel<A extends AnyAgent>(agent: A, options: WithRatelOptions = {}): A {
  const name = options.agent ?? agent.name;
  if (typeof name !== "string" || name === "") {
    throw new TypeError(
      "ratel: withRatel needs the agent's name: { agent: \"...\" }, or the agent's `name`.",
    );
  }
  const tools = ratelTools(agent.tools as AgentTool[], openAIAgentsToolsMapping(), {
    agent: name,
  });
  return agent.clone({ tools: tools as AnyAgent["tools"] }) as A;
}

// The run's messages as input items of `run()`: an assistant's text becomes an output message.
function inputItems(messages: AgentMessage[]): unknown[] {
  return messages.map(({ role, content }) =>
    role === "assistant" && typeof content === "string"
      ? {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: content }],
        }
      : { role, content },
  );
}

function parse(input: string): Record<string, unknown> {
  try {
    const value = JSON.parse(input || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : { value };
  } catch {
    return { input };
  }
}

function cloneTool<T extends object>(t: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(t)), t) as T;
}
