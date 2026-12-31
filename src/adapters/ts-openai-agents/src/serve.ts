import {
  Agent,
  type FunctionTool,
  getGlobalTraceProvider,
  Handoff,
  run,
  type ToolExecuteArgument,
} from "@openai/agents";
import { ToolCallError } from "@ratel-ai/sdk/serve";
import {
  type AgentMessage,
  type AgentRunOptions,
  fakeFor,
  ratelTools,
  recordUsage,
  type ServeHandle,
  type ServeOptions,
  sendToolCatalogs,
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
 * (see {@link withRatel}): its function tools, the tools of its MCP servers and those of the
 * agents it hands off to take the run's modes and descriptions, and go in their agent's catalog.
 * The output is the run's `finalOutput`. `fakes` answer the tools in mode `simulated`.
 */
export function serve(
  agent: AnyAgent,
  options: OpenAIAgentsServeOptions = {},
): Promise<ServeHandle> {
  const { agent: name, ...rest } = options;
  const served = onRatel(agent, catalogName(agent, name));
  return serveAgent(
    async (call) => {
      const result = await run(served, inputItems(call.messages) as never);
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
    },
    { ...rest, stopFramework },
  );
}

// The SIGTERM handler of the OpenAI Agents SDK sends its traces, then exits only when no other
// handler is there.
function stopFramework(): Promise<void> {
  return getGlobalTraceProvider().shutdown();
}

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. Default: the agent's `name`. */
  agent?: string;
}

/**
 * The agent's tools in its Ratel catalog, for production: returns a clone of the agent whose
 * catalog goes out at its first turn, and again when it changes, whether or not the model calls
 * a tool. Outside a run, the tools run as before. Takes no fakes.
 *
 * Every tool the agent can reach is on Ratel: its function tools, the tools of its MCP servers
 * (read at each turn, as the SDK lists them) and, recursively, those of the agents it hands off
 * to, listed or through `handoff(agent)`, each in its own catalog. The agents you pass do not
 * change. A clone made later with `agent.clone(...)` is a plain agent again.
 */
export function withRatel<A extends AnyAgent>(agent: A, options: WithRatelOptions = {}): A {
  return onRatel(agent, catalogName(agent, options.agent));
}

const ON_RATEL = Symbol.for("@ratel-ai/openai-agents.catalog");

function catalogName(agent: AnyAgent, name: string | undefined): string {
  const catalog = name ?? agent.name;
  if (typeof catalog !== "string" || catalog === "") {
    throw new TypeError(
      "ratel: withRatel needs the agent's name: { agent: \"...\" }, or the agent's `name`.",
    );
  }
  return catalog;
}

// A clone of the agent whose `getAllTools` (function and MCP tools, at each turn) goes through
// the tools hook, and whose handoffs lead to clones of the same kind. `seen` keeps one clone per
// agent, so a cycle of handoffs ends.
function onRatel<A extends AnyAgent>(
  agent: A,
  catalog: string,
  seen = new Map<AnyAgent, AnyAgent>(),
): A {
  if ((agent as { [ON_RATEL]?: string })[ON_RATEL] === catalog) return agent;
  const done = seen.get(agent);
  if (done) return done as A;
  const clone = agent.clone({});
  seen.set(agent, clone);
  Object.defineProperty(clone, ON_RATEL, { value: catalog });
  const getAllTools = clone.getAllTools;
  clone.getAllTools = async function (this: AnyAgent, ...args: Parameters<typeof getAllTools>) {
    const tools = await getAllTools.apply(this, args);
    const wrapped = ratelTools(tools as AgentTool[], openAIAgentsToolsMapping(), {
      agent: catalog,
    }) as typeof tools;
    // Each turn of the agent sends its catalog when it changed: an agent whose tools are never
    // called still has one.
    sendToolCatalogs(catalog);
    return wrapped;
  };
  clone.handoffs = agent.handoffs.map((h) => handedTo(h, seen)) as AnyAgent["handoffs"];
  return clone as A;
}

// A handoff that leads to an agent on Ratel. A `Handoff` from `handoff(agent)` is copied around
// the clone of its agent; one whose function returns another agent gets a clone of that one.
function handedTo(h: AnyAgent | Handoff, seen: Map<AnyAgent, AnyAgent>): AnyAgent | Handoff {
  if (h instanceof Agent) return onRatel(h, catalogName(h, undefined), seen);
  if (!(h instanceof Handoff)) return h;
  const target = h.agent as AnyAgent | undefined;
  const known =
    target instanceof Agent ? onRatel(target, catalogName(target, undefined), seen) : undefined;
  const invoke = h.onInvokeHandoff;
  const copy = Object.assign(Object.create(Object.getPrototypeOf(h)), h) as Handoff;
  if (known) copy.agent = known;
  copy.onInvokeHandoff = async (...args: Parameters<Handoff["onInvokeHandoff"]>) => {
    const handed = (await invoke.apply(h, args)) as AnyAgent;
    if (known && handed === target) return known;
    return handed instanceof Agent ? onRatel(handed, catalogName(handed, undefined)) : handed;
  };
  return copy;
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
