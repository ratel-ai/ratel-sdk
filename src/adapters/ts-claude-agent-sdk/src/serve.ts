import {
  createSdkMcpServer,
  type McpServerConfig,
  type Options,
  query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ToolCallError } from "@ratel-ai/sdk/serve";
import {
  type AgentCall,
  type AgentMessage,
  type AgentRunOptions,
  fake as anyFake,
  fakeFor,
  ratelTools,
  recordUsage,
  type ServeHandle,
  type ServeOptions,
  serveAgent,
  type ToolFake,
} from "@ratel-ai/sdk/tools";
import { type AnySdkMcpTool, type ClaudeAgentSdkTyping, claudeAgentSdk } from "./adapter.js";
import { ratelHooks } from "./hooks.js";

/**
 * A fake for mode `simulated`, for the `fakes` of {@link serve}:
 *
 * - `fake(tool, fn)`: `fn` gets the input of a tool of an in-process MCP server (made with
 *   `tool()` of `@anthropic-ai/claude-agent-sdk`) and returns a `CallToolResult`, both typed from
 *   the tool; a value in place of `fn` is the answer of every call;
 * - `fake("name", fn)`: by name, untyped.
 *
 * Fakes belong in the eval entry only, next to `serve`. The built-in tools of Claude Code and the
 * tools of external MCP servers cannot be faked: see `ratelHooks()`.
 */
export const fake = fakeFor<ClaudeAgentSdkTyping>();

/** Options of {@link serve}. */
export interface ClaudeServeOptions extends AgentRunOptions, ServeOptions {
  /** The agent's name in its catalog. Without one, the run response still lists its tools. */
  agent?: string;
}

/** Options of {@link withRatel}. */
export interface WithRatelOptions {
  /** The agent's name in its catalog. */
  agent: string;
}

// The options that withRatel() got, on the options it returns: serve() starts again from them.
const ORIGINAL = Symbol.for("@ratel-ai/claude-agent-sdk.original-options");

/**
 * Serve a Claude Agent SDK agent on Ratel's run contract: the entry point of the agent's image.
 * Each run calls `query({ prompt, options })` with the run's input as the prompt, and answers
 * with the result: its text, or its `structured_output` when `options.outputFormat` is set. The
 * usage and cost of the result go in the run response.
 *
 * - The tools of each in-process MCP server (`createSdkMcpServer()`) take the run's modes and
 *   descriptions, and go in the agent's catalog. `fakes` answer them in mode `simulated`.
 * - The built-in tools and the tools of external MCP servers go through `ratelHooks()`: a run
 *   lets one act only in mode `live`.
 *
 * The input is `{ message }`, `{ messages }` (user and system messages) or a string.
 */
export function serve(
  options: Options,
  serveOptions: ClaudeServeOptions = {},
): Promise<ServeHandle> {
  const { agent, fakes, ...rest } = serveOptions;
  const base = originalOf(options);
  refuseSameNames(base);
  return serveAgent(
    async (call) => {
      // The servers are built inside the run: the run's descriptions apply, and the run response
      // lists the tools.
      const runOptions = withTools(base, agent);
      const result = await lastResult(
        query({ prompt: promptOf(call), options: withSystem(runOptions, call) }),
      );
      return outputOf(result, base.outputFormat !== undefined);
    },
    // Claude Code sends its own telemetry before it ends, which is before the answer.
    { ...rest, fakes: byName(fakes), framework: {} },
  );
}

/**
 * The agent's options with Ratel, for production: the tools of each in-process MCP server go in
 * the agent's catalog at their first call, and again when it changes, and `ratelHooks()` joins
 * `options.hooks`. Outside a run, every tool runs as before.
 */
export function withRatel(options: Options, { agent }: WithRatelOptions): Options {
  if (typeof agent !== "string" || agent === "") {
    throw new TypeError('ratel: withRatel needs the agent\'s name: { agent: "..." }.');
  }
  const base = originalOf(options);
  const wrapped = withTools(base, agent);
  Object.defineProperty(wrapped, ORIGINAL, { value: base, enumerable: false });
  return wrapped;
}

function originalOf(options: Options): Options {
  return (options as { [ORIGINAL]?: Options })[ORIGINAL] ?? options;
}

// The options with the tools of each in-process MCP server wrapped, and Ratel's hooks.
function withTools(options: Options, agent: string | undefined): Options {
  refuseSameNames(options);
  const servers: Record<string, McpServerConfig> = {};
  // The tools that answer their own modes, by the name the model sees: mcp__<key>__<tool>.
  const inProcess: string[] = [];
  for (const [key, server] of Object.entries(options.mcpServers ?? {})) {
    if (server.type !== "sdk") {
      servers[key] = server;
      continue;
    }
    const { config, tools } = wrapServer(server, agent);
    servers[key] = config;
    for (const name of tools) inProcess.push(`mcp__${key}__${name}`);
  }
  return {
    ...options,
    ...(options.mcpServers ? { mcpServers: servers } : {}),
    hooks: ratelHooks(options.hooks, { inProcess }),
  };
}

type SdkServer = Extract<McpServerConfig, { type: "sdk" }>;

// A tool's name in a run is its bare name: two in-process servers with a tool of the same name
// would share one mode, one fake and one catalog entry, so they are refused.
function refuseSameNames(options: Options): void {
  const owner = new Map<string, string>();
  for (const [key, server] of Object.entries(options.mcpServers ?? {})) {
    if (server.type !== "sdk") continue;
    const registered = (server.instance as unknown as ServerInternals)._registeredTools ?? {};
    for (const [name, entry] of Object.entries(registered)) {
      if (entry.enabled === false) continue;
      const first = owner.get(name);
      if (first !== undefined) {
        throw new TypeError(
          `ratel: the tool ${name} is on the in-process MCP servers ${first} and ${key}. A run sets a tool's mode by its name, so give each tool its own name.`,
        );
      }
      owner.set(name, key);
    }
  }
}

// What an MCP server keeps of each tool it registered (see McpServer of @modelcontextprotocol/sdk).
interface RegisteredTool {
  description?: string;
  inputSchema?: unknown;
  annotations?: AnySdkMcpTool["annotations"];
  _meta?: Record<string, unknown>;
  handler?: AnySdkMcpTool["handler"];
  enabled?: boolean;
}

interface ServerInternals {
  _registeredTools?: Record<string, RegisteredTool>;
  server?: { _serverInfo?: { version?: string }; _instructions?: string };
}

// An in-process server built again from its tools, wrapped. `createSdkMcpServer()` keeps only its
// MCP server: the tools are read from it.
function wrapServer(
  server: SdkServer,
  agent: string | undefined,
): { config: SdkServer; tools: string[] } {
  const internals = server.instance as unknown as ServerInternals;
  const registered = internals._registeredTools;
  if (!registered || typeof registered !== "object") {
    throw new TypeError(
      `ratel: cannot read the tools of the in-process MCP server ${server.name}: this version of the Claude Agent SDK is not supported.`,
    );
  }
  const tools: AnySdkMcpTool[] = [];
  for (const [name, entry] of Object.entries(registered)) {
    if (entry.enabled === false || typeof entry.handler !== "function") continue;
    tools.push({
      name,
      description: entry.description ?? "",
      inputSchema: entry.inputSchema as AnySdkMcpTool["inputSchema"],
      handler: entry.handler,
      ...(entry.annotations ? { annotations: entry.annotations } : {}),
      ...(entry._meta ? { _meta: entry._meta } : {}),
    });
  }
  const wrapped = ratelTools(tools, claudeAgentSdk(), agent ? { agent } : {});
  const instructions = internals.server?._instructions;
  const rebuilt = createSdkMcpServer({
    name: server.name,
    version: internals.server?._serverInfo?.version ?? "1.0.0",
    ...(instructions ? { instructions } : {}),
    tools: wrapped,
  });
  return { config: { ...server, instance: rebuilt.instance }, tools: tools.map((t) => t.name) };
}

// A fake of a tool object finds its tool by name: serve() wraps copies of the tools that the
// in-process servers registered, not the objects that `tool()` returned.
function byName(fakes: readonly ToolFake[] | undefined): ToolFake[] {
  return (fakes ?? []).map((entry) => {
    const name = (entry.tool as { name?: unknown }).name;
    return typeof entry.tool === "object" && typeof name === "string"
      ? anyFake(name, entry.fake)
      : entry;
  });
}

function userAndSystem(call: AgentCall): { user: AgentMessage[]; system: string[] } {
  const user: AgentMessage[] = [];
  const system: string[] = [];
  for (const message of call.messages) {
    if (message.role === "user") user.push(message);
    else if (message.role === "system") system.push(textOf(message.content));
    else {
      throw new ToolCallError(
        "invalid_input",
        "The Claude Agent SDK takes user and system messages: the input cannot carry assistant or tool messages.",
      );
    }
  }
  if (user.length === 0) {
    throw new ToolCallError("invalid_input", "The input needs at least one user message.");
  }
  return { user, system };
}

// The prompt of query(): one string when the user messages are text, else one message each.
function promptOf(call: AgentCall): string | AsyncIterable<SDKUserMessage> {
  const { user } = userAndSystem(call);
  if (user.every((message) => typeof message.content === "string")) {
    return user.map((message) => message.content as string).join("\n\n");
  }
  return (async function* () {
    for (const message of user) {
      yield {
        type: "user",
        message: { role: "user", content: message.content as SDKUserMessage["message"]["content"] },
        parent_tool_use_id: null,
      } satisfies SDKUserMessage;
    }
  })();
}

// The run's system messages join the agent's system prompt.
function withSystem(options: Options, call: AgentCall): Options {
  const { system } = userAndSystem(call);
  if (system.length === 0) return options;
  const added = system.join("\n\n");
  const current = options.systemPrompt;
  let systemPrompt: Options["systemPrompt"];
  if (current === undefined) systemPrompt = added;
  else if (typeof current === "string") systemPrompt = `${current}\n\n${added}`;
  else if (Array.isArray(current)) systemPrompt = [...current, added];
  else if (current.type === "preset") {
    systemPrompt = { ...current, append: current.append ? `${current.append}\n\n${added}` : added };
  } else {
    const prompt = Array.isArray(current.prompt)
      ? [...current.prompt, added]
      : `${current.prompt}\n\n${added}`;
    systemPrompt = { ...current, prompt };
  }
  return { ...options, systemPrompt };
}

function textOf(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

type ResultMessage = Extract<SDKMessage, { type: "result" }>;

async function lastResult(messages: AsyncIterable<SDKMessage>): Promise<ResultMessage | undefined> {
  let result: ResultMessage | undefined;
  for await (const message of messages) {
    if (message.type === "result") result = message;
  }
  return result;
}

// The output of a run, and its usage into the run response.
function outputOf(result: ResultMessage | undefined, structured: boolean): unknown {
  if (!result) throw new Error("ratel: query() ended without a result.");
  recordUsage({
    inputTokens: result.usage.input_tokens,
    outputTokens: result.usage.output_tokens,
    costUsd: result.total_cost_usd,
  });
  if (result.subtype !== "success") {
    const errors = (result as { errors?: string[] }).errors ?? [];
    throw new Error(
      `ratel: query() ended with ${result.subtype}${errors.length ? `: ${errors.join("; ")}` : ""}.`,
    );
  }
  // An API error ends with subtype success and is_error: its text is the error, not an answer.
  if (result.is_error) {
    throw new Error(`ratel: query() ended with an error: ${result.result}`);
  }
  return structured ? result.structured_output : result.result;
}
