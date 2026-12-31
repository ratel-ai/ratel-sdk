import {
  type AgentCall,
  type AgentRunOptions,
  fakeFor,
  ratelTools,
  recordUsage,
  type ServeHandle,
  type ServeOptions,
  sendToolCatalogs,
  serveAgent,
} from "@ratel-ai/sdk/tools";
import type { ModelMessage, Tool, ToolSet } from "ai";
import { type AiSdkTyping, aiSdkToolsMapping } from "./tools-hook.js";

/**
 * A fake for mode `simulated`, for the `fakes` of {@link serve}:
 *
 * - `fake(tool, fn)`: `fn` gets the tool's input and returns its output, both typed from the
 *   AI SDK `tool()`; a value in place of `fn` is the answer of every call;
 * - `fake("name", fn)`: by name, for a tool you do not hold, such as one from an MCP server.
 *
 * Fakes belong in the eval entry only, next to `serve`.
 */
export const fake = fakeFor<AiSdkTyping>();

/** The call of a function agent: the run's messages in AI SDK shape, its params and its id. */
export interface AiSdkAgentCall extends Omit<AgentCall, "messages"> {
  /** The run's input as AI SDK messages. */
  messages: ModelMessage[];
}

/** An agent of the AI SDK that {@link serve} and {@link withRatel} take: a `ToolLoopAgent`. */
export interface AiSdkAgent {
  readonly version: "agent-v1";
  readonly id: string | undefined;
  readonly tools: ToolSet;
  // biome-ignore lint/suspicious/noExplicitAny: an agent's call options are its own.
  generate(options: any): PromiseLike<unknown>;
}

/** What {@link serve} takes: a `ToolLoopAgent`, or a function that runs the agent once. */
export type ServableAgent = AiSdkAgent | ((call: AiSdkAgentCall) => unknown);

/** Options of {@link serve}. */
export interface AiSdkServeOptions extends AgentRunOptions, ServeOptions {
  /** The agent's name in its catalog. Default: the `id` of the `ToolLoopAgent`. */
  agent?: string;
}

/**
 * Serve an AI SDK agent on Ratel's run contract: the entry point of the agent's image.
 *
 * - With a `ToolLoopAgent`, each run calls `generate` with the run's messages, and with the
 *   run's params as call options when the agent has a `callOptionsSchema`. Its tools take the
 *   run's modes and descriptions, and go in its catalog.
 * - With a function, each run calls it with `{ messages, params }`. Its tools go through
 *   {@link withRatel}. A `generateText` or `streamText` result gives the run its text and usage;
 *   any other value is the output as it is.
 *
 * `fakes` answer the tools in mode `simulated`.
 */
export function serve(agent: ServableAgent, options: AiSdkServeOptions = {}): Promise<ServeHandle> {
  const { agent: name, ...rest } = options;
  if (typeof agent === "function") {
    return serveAgent(
      async (call) => readResult(await agent({ ...call, messages: modelMessages(call) })),
      { ...rest, framework },
    );
  }
  const settings = settingsOf(agent);
  if (!settings) {
    throw new TypeError(
      "ratel: serve() takes a ToolLoopAgent or a function. For another agent, serve a function that runs it.",
    );
  }
  const catalog = name ?? agent.id;
  return serveAgent(
    async (call) => {
      // The tools are wrapped inside the run: the run's descriptions apply, and the run response
      // lists them.
      const tools = ratelTools(agent.tools ?? {}, aiSdkToolsMapping(), withName(catalog));
      const runAgent = withSettings(agent, { ...settings, tools });
      const params = settings.callOptionsSchema != null ? { options: call.params } : {};
      const result = await runAgent.generate({ messages: modelMessages(call), ...params });
      return readResult(result, settings.output != null);
    },
    { ...rest, framework },
  );
}

// The AI SDK keeps no telemetry outside the global OpenTelemetry providers.
const framework = {};

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. Default: the `id` of the agent or of its settings. */
  agent?: string;
}

/**
 * The agent's tools in its Ratel catalog, for production; outside a run the tools run as before,
 * a streaming tool too. With an agent or its settings, the catalog goes out at each call of the
 * agent (`generate` or `stream`) when it changed; with the tools only, at the first call of one
 * of them. Takes the tools (with `{ agent }`), the settings of a `ToolLoopAgent`, or the agent;
 * returns the same kind.
 */
export function withRatel<A extends AiSdkAgent>(agent: A, options?: WithRatelOptions): A;
export function withRatel<S extends { tools?: ToolSet; id?: string; model: unknown }>(
  settings: S,
  options?: WithRatelOptions,
): S;
export function withRatel<T extends ToolSet>(tools: T, options: { agent: string }): T;
export function withRatel(target: object, options: WithRatelOptions = {}): object {
  const settings = settingsOf(target);
  if (settings) {
    const agent = target as AiSdkAgent;
    const name = options.agent ?? agent.id;
    const tools = wrapNamed(agent.tools ?? {}, name);
    return withSettings(agent, { ...settings, tools, prepareCall: sendingCatalog(settings, name) });
  }
  if (isSettings(target)) {
    const name = options.agent ?? target.id;
    const tools = wrapNamed(target.tools ?? {}, name);
    return { ...target, tools, prepareCall: sendingCatalog(target, name) };
  }
  return wrapNamed(target as ToolSet, options.agent);
}

type PrepareCall = (args: Record<string, unknown>) => unknown;

// Each call of the agent (generate or stream) sends its catalog first, once per change: an agent
// whose tools are never called still has one. Its own `prepareCall` runs after.
function sendingCatalog(settings: Settings, agent: string | undefined): PrepareCall {
  const own = settings.prepareCall as PrepareCall | undefined;
  return (args) => {
    sendToolCatalogs(agent);
    return own ? own(args) : args;
  };
}

type Settings = Record<string, unknown> & {
  tools?: ToolSet;
  id?: string;
  callOptionsSchema?: unknown;
  output?: unknown;
  prepareCall?: unknown;
};

function wrapNamed(tools: ToolSet, agent: string | undefined): ToolSet {
  if (typeof agent !== "string" || agent === "") {
    throw new TypeError(
      "ratel: withRatel needs the agent's name: { agent: \"...\" }, or an `id` in the agent's settings.",
    );
  }
  return ratelTools(tools, aiSdkToolsMapping(), { agent });
}

function withName(agent: string | undefined): { agent?: string } {
  return typeof agent === "string" && agent !== "" ? { agent } : {};
}

// A ToolLoopAgent keeps its settings in a field that its types call private; every method reads
// them from there. An agent made from it with other settings runs as the agent, and leaves it
// as it was.
function settingsOf(target: unknown): Settings | undefined {
  if (target === null || typeof target !== "object") return undefined;
  const { version, settings } = target as { version?: unknown; settings?: unknown };
  if (version !== "agent-v1" || settings === null || typeof settings !== "object") return undefined;
  return settings as Settings;
}

function withSettings<A extends object>(agent: A, settings: Settings): A {
  return Object.create(agent, { settings: { value: settings, enumerable: false } }) as A;
}

function isSettings(target: object): target is Settings & { model: unknown } {
  const model = (target as { model?: unknown }).model;
  if (model === undefined || model === null) return false;
  // A tool named `model` in a set of tools has an input schema; a model does not.
  return !(typeof model === "object" && "inputSchema" in (model as Tool));
}

function modelMessages(call: AgentCall): ModelMessage[] {
  return call.messages as ModelMessage[];
}

interface TextResult {
  text: string | PromiseLike<string>;
  totalUsage?: unknown;
  usage?: unknown;
  output?: unknown;
  consumeStream?: () => PromiseLike<void>;
}

// The output and the usage of a generateText or streamText result; another value as it is.
async function readResult(result: unknown, structured = false): Promise<unknown> {
  if (result === null || typeof result !== "object" || !("text" in result)) return result;
  const read = result as TextResult;
  if (typeof read.consumeStream === "function") await read.consumeStream();
  const usage = (await (read.totalUsage ?? read.usage)) as
    | { inputTokens?: number; outputTokens?: number }
    | undefined;
  if (usage) {
    recordUsage({
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    });
  }
  return structured ? await read.output : await read.text;
}
