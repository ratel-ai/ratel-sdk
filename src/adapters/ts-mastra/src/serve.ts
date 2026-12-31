import type { Agent } from "@mastra/core/agent";
import type { Tool } from "@mastra/core/tools";
import {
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
import { toJsonSchema } from "./mastra.js";

// biome-ignore lint/suspicious/noExplicitAny: Mastra types the input and the context per tool.
type Execute = (inputData: any, context?: any) => unknown;

/** The part of a Mastra tool (`createTool`) that the hook reads. */
interface MastraToolShape {
  id?: string;
  description?: string;
  inputSchema?: unknown;
  execute?: Execute;
}

/**
 * The types of Mastra tools, for typed fakes: the input from the tool's `inputSchema`, the output
 * from its `outputSchema` (any output when it has none).
 */
export interface MastraTyping extends ToolTyping {
  // biome-ignore lint/suspicious/noExplicitAny: matches any other type parameter of the tool.
  readonly input: this["tool"] extends Tool<infer I, any, any, any, any, any, any> ? I : unknown;
  // biome-ignore lint/suspicious/noExplicitAny: matches any other type parameter of the tool.
  readonly output: this["tool"] extends Tool<any, infer O, any, any, any, any, any> ? O : unknown;
}

/**
 * The mapping of Mastra tools onto the tools hook of `@ratel-ai/sdk/tools`. The name of a tool
 * is its key in the agent's record: the name the model sees. Each copy keeps the tool's class.
 */
export function mastraToolsMapping(): Required<
  Pick<ToolsAdapter<MastraToolShape, MastraTyping>, "read" | "wrap" | "describe">
> {
  return {
    read(t, key) {
      const name = key ?? t.id;
      if (!name || typeof t.execute !== "function") return undefined;
      return {
        name,
        description: typeof t.description === "string" ? t.description : "",
        inputSchema: toJsonSchema(t.inputSchema),
      };
    },
    wrap(t, call) {
      const real = t.execute as Execute;
      const copy = cloneTool(t);
      copy.execute = (inputData: unknown, context?: unknown) =>
        call(inputData, () => real.call(t, inputData, context));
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
 *   Mastra tool; a value in place of `fn` is the answer of every call;
 * - `fake("name", fn)`: by name, for a tool you do not hold, such as one from an MCP server.
 *
 * Fakes belong in the eval entry only, next to `serve`.
 */
export const fake = fakeFor<MastraTyping>();

/** Options of {@link serve}. */
export interface MastraServeOptions extends AgentRunOptions, ServeOptions {
  /** The agent's name in its catalog. Default: the agent's `name`. */
  agent?: string;
}

/**
 * Serve a Mastra `Agent` on Ratel's run contract: the entry point of the agent's image. Each
 * run calls `generate` with the run's messages on a copy of the agent whose tools take the run's
 * modes and descriptions; the tools go in the agent's catalog. The output is the structured
 * `object` when the agent returns one, else its `text`. `fakes` answer the tools in mode
 * `simulated`. The traces of the agent's `Mastra` leave after each run.
 */
export function serve(agent: Agent, options: MastraServeOptions = {}): Promise<ServeHandle> {
  const { agent: name, ...rest } = options;
  const catalog = name ?? agent.name;
  // With no `Agent.__fork`, a run sets its tools on the agent itself: runs take turns, so one
  // run's tools (and its descriptions) never reach another.
  const forks = typeof (agent as unknown as Forkable).__fork === "function";
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    if (forks) return fn();
    const next = turn.then(fn, fn);
    turn = next.catch(() => {});
    return next;
  };
  return serveAgent((call) => inTurn(() => runOnce(agent, catalog, call)), {
    ...rest,
    framework: { flush: () => flushObservability(agent) },
  });
}

// The exporters of Mastra send in batches, outside the global OpenTelemetry providers. An agent that
// is not in a `Mastra` has none.
async function flushObservability(agent: Agent): Promise<void> {
  const mastra = agent.getMastraInstance?.() as
    | { observability?: { flush?: () => Promise<void> } }
    | undefined;
  await mastra?.observability?.flush?.();
}

// One run: the agent with the run's tools answers the run's messages.
async function runOnce(
  agent: Agent,
  catalog: string | undefined,
  call: { messages: unknown[] },
): Promise<unknown> {
  const tools = (await agent.listTools()) as Record<string, MastraToolShape>;
  const wrapped = ratelTools(tools, mastraToolsMapping(), withName(catalog));
  const result = (await withToolsFor(agent, wrapped, (run) =>
    run.generate(call.messages as never),
  )) as {
    text?: string;
    object?: unknown;
    totalUsage?: { inputTokens?: number; outputTokens?: number };
    usage?: { inputTokens?: number; outputTokens?: number };
  };
  const usage = result.totalUsage ?? result.usage;
  if (usage) {
    recordUsage({
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    });
  }
  return result.object !== undefined ? result.object : result.text;
}

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. Default: the agent's `name`. */
  agent?: string;
}

/**
 * The agent's tools in its Ratel catalog, for production: returns a copy of the agent whose
 * catalog goes out at the first call of one of its tools, and again when it changes. Outside a
 * run, the tools run as before. Takes no fakes. On a `@mastra/core` that cannot copy an agent
 * (no `Agent.__fork`, before 1.2x), it wraps the tools of the agent itself and returns it.
 */
export function withRatel<A extends Agent>(agent: A, options: WithRatelOptions = {}): A {
  const name = options.agent ?? agent.name;
  if (typeof name !== "string" || name === "") {
    throw new TypeError(
      'ratel: withRatel needs the agent\'s name: { agent: "..." }, or its `name`.',
    );
  }
  const mapping = mastraToolsMapping();
  const own = (agent as unknown as Forkable).__getOverridableFields?.().tools;
  const tools =
    typeof own === "function"
      ? async (context: unknown) =>
          ratelTools(
            (await (own as (c: unknown) => unknown)(context)) as Record<string, MastraToolShape>,
            mapping,
            { agent: name },
          )
      : ratelTools((own ?? {}) as Record<string, MastraToolShape>, mapping, { agent: name });
  return withTools(agent, tools);
}

interface Forkable {
  __fork?(): Agent;
  __setTools?(tools: unknown): void;
  __getOverridableFields?(): { tools: unknown };
}

// A copy of the agent with other tools: the original keeps its own. A `@mastra/core` with no
// `Agent.__fork` gets the tools on the agent itself.
function withTools<A extends Agent>(agent: A, tools: unknown): A {
  const forkable = agent as unknown as Forkable;
  if (typeof forkable.__setTools !== "function") throw cannotSetTools();
  const target = (typeof forkable.__fork === "function"
    ? forkable.__fork()
    : forkable) as unknown as Forkable;
  target.__setTools?.(tools);
  return target as unknown as A;
}

// Run `fn` on the agent with other tools. With no `Agent.__fork`, the agent takes the tools for
// the run and gets its own back after it.
async function withToolsFor<T>(agent: Agent, tools: unknown, fn: (run: Agent) => T): Promise<T> {
  const forkable = agent as unknown as Forkable;
  if (typeof forkable.__fork === "function") return await fn(withTools(agent, tools));
  if (
    typeof forkable.__setTools !== "function" ||
    typeof forkable.__getOverridableFields !== "function"
  ) {
    throw cannotSetTools();
  }
  const own = forkable.__getOverridableFields().tools;
  forkable.__setTools(tools);
  try {
    return await fn(agent);
  } finally {
    forkable.__setTools(own);
  }
}

function cannotSetTools(): TypeError {
  return new TypeError(
    "ratel: this @mastra/core cannot set an agent's tools (Agent.__setTools). Upgrade @mastra/core.",
  );
}

function withName(agent: string | undefined): { agent?: string } {
  return typeof agent === "string" && agent !== "" ? { agent } : {};
}

function cloneTool<T extends object>(t: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(t)), t) as T;
}
