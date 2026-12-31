import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import {
  currentRun,
  type DeclaredToolDefinition,
  declareRunTools,
  type ErrorBody,
  type RunArgs,
  recordToolCall,
  recordUsage,
  type ServeHandle,
  serve as serveRuns,
  ToolCallError,
  type ToolMode,
} from "@ratel-ai/sdk/serve";
import { fake as coreFake, isToolFake, messagesOf, type ToolFake } from "@ratel-ai/sdk/tools";
import { TOKEN_ENV } from "./auth.js";
import { type EveStub, type Fakes, type Json, NO_FAKE, NO_FIXTURE, stubsFor } from "./stubs.js";

/** One tool call of an eve turn, with the mode that answered it. */
export interface EveToolCall {
  name: string;
  args: Record<string, unknown>;
  mode: ToolMode;
  /** The answer, when the call completed. */
  output?: unknown;
  /** Why the call failed. */
  error?: ErrorBody;
}

/** What one run of the agent did: the reply, its structured output and its tool calls. */
export interface EveTurn {
  sessionId: string;
  reply: string;
  data?: unknown;
  calls: EveToolCall[];
}

/**
 * The fake of an eve tool for mode `simulated`, for the `fakes` of {@link serve}: the tool's name
 * (its file name in `agent/tools/`) and the JSON it answers. eve answers it through a tool stub,
 * in its own process, so the answer is a value, never a function.
 */
export function fake(tool: string, answer: Json): ToolFake {
  if (typeof tool !== "string" || tool === "") {
    throw new TypeError("ratel: fake() of @ratel-ai/eve takes the tool's name");
  }
  if (typeof answer === "function") {
    throw new TypeError(
      `ratel: the fake of the eve tool ${tool} must be JSON: eve answers it through a tool stub.`,
    );
  }
  return coreFake(tool, answer);
}

/** Options of {@link serve}. */
export interface ServeEveOptions {
  /**
   * The fakes of the tools in mode `simulated`: `fake(name, json)` for each, or an object from
   * tool name to its JSON answer (what `ratel.fakes.json` holds; the bin reads it).
   */
  fakes?: readonly ToolFake[] | Fakes;
  /** The first message of the session, from the input of the run. Default: the input if it is a
   * string, its `message`, or the one user message of its `messages`. */
  message?: (input: unknown, run: RunArgs) => string;
  /** The output of the run. Default: `{ reply }`, and `data` when the turn has structured output. */
  output?: (turn: EveTurn) => unknown;
  /** The URL of an eve server that already runs. Default: start `eve start` next to the adapter. */
  url?: string;
  /** The command that starts eve. Default: `node_modules/.bin/eve start`. */
  command?: readonly string[];
  /** The directory of the eve app. Default: the current directory. */
  cwd?: string;
  /** How long to wait for eve to answer its health check. Default: 120 s. */
  startupTimeoutMs?: number;
  /** The Ratel port. Default: `$PORT`, else 8080. */
  port?: number;
  /** The host of the Ratel port. Default: `0.0.0.0`. */
  host?: string;
  /** The names of the variables whose values never leave the container. */
  secrets?: readonly string[];
  /** @internal An eve client, for tests. */
  client?: EveClient;
}

/** The part of the `eve/client` `Client` that the adapter uses. */
export interface EveClient {
  health(): Promise<unknown>;
  /** The agent's inspection (`GET /eve/v1/info`): the adapter reads its static tools. */
  info(): Promise<{
    tools?: {
      static?: readonly {
        name: string;
        description?: string;
        inputSchema?: unknown;
        /** `false` for a tool with no `execute` (a provider tool like `web_search`): eve cannot stub it. */
        hasExecute?: boolean;
      }[];
    };
  }>;
  sessions: {
    create(input: { message: string; stubs?: readonly EveStub[] }): Promise<{
      session: {
        stream(options: { startIndex: number; follow: boolean }): AsyncIterable<unknown>;
        end(options?: { reason?: string }): Promise<unknown>;
      };
      delivery: {
        result(): Promise<{
          status: string;
          reply?: string;
          data?: unknown;
          error?: { message?: string };
          sessionId?: string;
        }>;
      };
    }>;
  };
}

/**
 * Make an eve agent a Ratel sandbox: one process answers the Ratel run contract on `$PORT` and
 * runs the agent with `eve start` on a private port. Each run is one eve session:
 *
 * - The tool modes of the run become eve tool stubs. `simulated` answers from `fakes`,
 *   `recorded` from the fixtures of the run, and `live` runs the tool. A stubbed tool never runs.
 *   A tool of the agent that the run does not list is `simulated`, unless eve cannot stub it
 *   (a tool with no `execute`, such as `web_search`).
 * - The agent's tools (from eve's info) go in the run response's `declaredTools`.
 * - eve cannot change a tool's description: a run that sets one other than the tool's own fails
 *   with `override_unsupported`, before the session starts.
 * - Each tool call of the turn goes in the run response with the mode that answered it.
 * - The model usage of the turn goes in the run response.
 *
 * In a run container of Ratel, the process ends after eve on SIGTERM: eve sends its spans first.
 *
 * The eve channel must admit the adapter: add `ratelSandbox()` to its `auth`.
 */
export async function serve(options: ServeEveOptions = {}): Promise<ServeHandle> {
  const fakes = fakesOf(options.fakes);
  let child: ChildProcess | undefined;
  let handle: ServeHandle | undefined;
  let stopped: (() => Promise<void>) | undefined;
  let client = options.client;
  if (!client) {
    const started = options.url ? undefined : await startEve(options);
    child = started?.child;
    if (child) stopped = stopWithEve(child, () => handle);
    const token = started?.token ?? process.env[TOKEN_ENV];
    const baseUrl = options.url ?? `http://127.0.0.1:${started?.port}`;
    client = await eveClient(baseUrl, token);
    try {
      await waitForHealth(client, options.startupTimeoutMs ?? 120_000, child);
    } catch (error) {
      child?.kill("SIGTERM");
      throw error;
    }
  }
  const eve = client;
  let agentTools: Promise<AgentTools> | undefined;
  const server = await serveRuns(
    async (run) => {
      agentTools ??= toolsOf(eve).catch((error) => {
        agentTools = undefined;
        throw error;
      });
      const { declared, unstubbable } = await agentTools;
      declareRunTools(declared);
      refuseDescriptions(run.tools, declared);
      const message = (options.message ?? messageOf)(run.input, run);
      const tools = withUnlistedSimulated(run.tools, declared, unstubbable);
      const turn = await runTurn(eve, message, stubsFor({ ...run, tools }, fakes), tools);
      return (options.output ?? defaultOutput)(turn);
    },
    { port: options.port, host: options.host, secrets: options.secrets, framework: { stopped } },
  );
  handle = server;
  return {
    port: server.port,
    close: async () => {
      child?.kill("SIGTERM");
      await server.close();
    },
  };
}

interface AgentTools {
  declared: DeclaredToolDefinition[];
  /** The tools with no `execute`: eve refuses a stub for them. */
  unstubbable: Set<string>;
}

// The static tools of the agent, as eve's info lists them.
async function toolsOf(eve: EveClient): Promise<AgentTools> {
  let info: Awaited<ReturnType<EveClient["info"]>>;
  try {
    info = await eve.info();
  } catch (error) {
    throw new ToolCallError(
      "run_failed",
      `ratel: eve's info (GET /eve/v1/info) did not answer, so the run cannot know the agent's tools: ${String(error)}`,
    );
  }
  const listed = info.tools?.static ?? [];
  return {
    declared: listed.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    })),
    unstubbable: new Set(listed.filter((tool) => tool.hasExecute === false).map((t) => t.name)),
  };
}

// eve cannot change a tool's description: a run that sets one fails before the session starts.
function refuseDescriptions(tools: RunArgs["tools"], declared: DeclaredToolDefinition[]): void {
  for (const [name, setting] of Object.entries(tools)) {
    const description = setting.description;
    if (typeof description !== "string") continue;
    if (declared.find((tool) => tool.name === name)?.description === description) continue;
    throw new ToolCallError(
      "override_unsupported",
      `The run sets a description for the tool ${name}, and eve cannot change it.`,
    );
  }
}

// A tool of the agent that the run does not list is simulated: it never runs live unasked.
// A tool with no `execute` (a provider tool like `web_search`) runs at the model provider, and
// eve cannot stub it, so it is left as it is.
function withUnlistedSimulated(
  tools: RunArgs["tools"],
  declared: DeclaredToolDefinition[],
  unstubbable: Set<string>,
): RunArgs["tools"] {
  const all: RunArgs["tools"] = { ...tools };
  for (const tool of declared) {
    if (!unstubbable.has(tool.name)) all[tool.name] ??= { mode: "simulated" };
  }
  return all;
}

// The fakes as eve stubs take them: tool name to JSON answer.
function fakesOf(fakes: ServeEveOptions["fakes"]): Fakes {
  if (!Array.isArray(fakes)) return (fakes as Fakes | undefined) ?? {};
  const byName: Record<string, Json> = {};
  for (const entry of fakes as readonly ToolFake[]) {
    if (!isToolFake(entry) || typeof entry.tool !== "string") {
      throw new TypeError("ratel: each fake of an eve tool comes from fake(name, json)");
    }
    if (typeof entry.fake === "function") {
      throw new TypeError(
        `ratel: the fake of the eve tool ${entry.tool} must be JSON: eve answers it through a tool stub.`,
      );
    }
    byName[entry.tool] = entry.fake as Json;
  }
  return byName;
}

/** @internal One run: a new eve session with the stubs of the run, read back to its first event. */
export async function runTurn(
  eve: EveClient,
  message: string,
  stubs: readonly EveStub[],
  tools: RunArgs["tools"],
): Promise<EveTurn> {
  const { session, delivery } = await eve.sessions.create(
    stubs.length > 0 ? { message, stubs } : { message },
  );
  try {
    const result = await delivery.result();
    if (result.status === "failed") {
      throw new Error(result.error?.message ?? "The eve turn failed.");
    }
    const calls: EveToolCall[] = [];
    const requested = new Map<string, { name: string; args: Record<string, unknown> }>();
    // The result holds only the reply: the calls and the usage are on the session stream.
    for await (const event of session.stream({ startIndex: 0, follow: false })) {
      const { type, data } = event as { type?: string; data?: Record<string, unknown> };
      if (!data) continue;
      if (type === "call.requested") {
        const capability = data.capability as { kind?: string; name?: unknown; hidden?: boolean };
        const isTool = capability?.kind === "tool" || capability?.kind === "agent";
        if (typeof data.callId === "string" && isTool && !capability.hidden) {
          requested.set(data.callId, { name: String(capability.name), args: asObject(data.input) });
        }
      } else if (type === "call.settled") {
        const call = typeof data.callId === "string" ? requested.get(data.callId) : undefined;
        if (!call) continue;
        const mode: ToolMode = tools[call.name]?.mode ?? "live";
        const record: EveToolCall =
          data.outcome === "completed"
            ? { ...call, mode, output: data.output ?? null }
            : { ...call, mode, error: errorOf(data, mode) };
        calls.push(record);
        recordToolCall(
          record.error
            ? { name: record.name, args: record.args, mode, error: record.error }
            : { name: record.name, args: record.args, mode, result: record.output },
        );
      } else if (type === "usage.recorded") {
        const usage = data.usage as Record<string, unknown> | undefined;
        if (usage) {
          recordUsage({
            inputTokens: numberOr(usage.inputTokens),
            outputTokens: numberOr(usage.outputTokens),
            costUsd: numberOr(usage.costUsd),
          });
        }
      }
    }
    const turn: EveTurn = { sessionId: result.sessionId ?? "", reply: result.reply ?? "", calls };
    if (result.data !== undefined) turn.data = result.data;
    return turn;
  } finally {
    await session.end({ reason: "Ratel run done" }).catch(() => {});
  }
}

/**
 * The first message of the session: the input as a string, `{ "message": "..." }`, or
 * `{ "messages": [...] }` with one user message. An eve session starts from one message, so a
 * history fails with `invalid_input`.
 */
export function messageOf(input: unknown): string {
  const messages = messagesOf(input);
  const [first] = messages;
  if (messages.length !== 1 || first?.role !== "user") {
    throw new ToolCallError(
      "invalid_input",
      "An eve session starts from one user message: give the input as a string, { message } or { messages } with one user message.",
    );
  }
  const text = textOf(first.content);
  if (!text.trim()) {
    throw new ToolCallError("invalid_input", "The input's message has no text.");
  }
  return text;
}

// The text of a message's content: a string, or the text of its text parts.
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { type?: unknown; text?: unknown })?.text)
    .filter((text): text is string => typeof text === "string")
    .join("\n");
}

function defaultOutput(turn: EveTurn): unknown {
  return turn.data === undefined ? { reply: turn.reply } : { reply: turn.reply, data: turn.data };
}

/** The error of a failed call: the code of a stub that refused it, else `tool_failed`. */
function errorOf(data: Record<string, unknown>, mode: ToolMode): ErrorBody {
  const error = (data.error ?? {}) as { name?: unknown; message?: unknown };
  const message =
    typeof error.message === "string" && error.message
      ? error.message
      : `The call ended ${String(data.outcome ?? "without an answer")}.`;
  // eve shows the model the message of an injected error, and keeps its name only for some
  // tools: the message of each stub of stubsFor() says which one refused the call.
  const named = typeof error.name === "string" ? error.name : "";
  if (mode === "simulated" && (named === NO_FAKE || /is simulated and has no fake/.test(message))) {
    return { code: NO_FAKE, message };
  }
  if (
    mode === "recorded" &&
    (named === NO_FIXTURE || /is recorded and has no fixture/.test(message))
  ) {
    return { code: NO_FIXTURE, message };
  }
  return { code: "tool_failed", message };
}

async function eveClient(baseUrl: string, token: string | undefined): Promise<EveClient> {
  const { Client } = await import("eve/client");
  return new Client({
    baseUrl,
    // eve continues the trace of the run, so its spans land on the turn that Ratel links to it.
    headers: () => {
      const traceparent = currentRun()?.traceparent;
      return {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(traceparent ? { traceparent } : {}),
      };
    },
  }) as unknown as EveClient;
}

async function startEve(options: ServeEveOptions) {
  const cwd = options.cwd ?? process.cwd();
  const port = await freePort();
  const token = randomBytes(24).toString("hex");
  const [command, ...args] = options.command ?? [eveBin(cwd), "start"];
  const env: NodeJS.ProcessEnv = { ...process.env, [TOKEN_ENV]: token };
  // $PORT is the Ratel port: eve gets its own.
  delete env.PORT;
  const child = spawn(command, [...args, "--host", "127.0.0.1", "--port", String(port)], {
    cwd,
    env,
    stdio: "inherit",
  });
  // The container must not answer runs without its agent.
  child.on("exit", (code, signal) => {
    if (child.killed) return;
    console.error(`ratel: eve stopped (${signal ?? `exit ${code}`}).`);
    process.exit(code || 1);
  });
  return { child, port, token };
}

// eve sends its spans after SIGTERM, and process 1 of a container ends every other process with it.
// So in a run container the adapter waits for eve: it returns the wait, and the core `serve()` limits
// it.
function stopWithEve(
  child: ChildProcess,
  server: () => ServeHandle | undefined,
): (() => Promise<void>) | undefined {
  const waits = inRatelRunContainer();
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      child.kill(signal);
      const running = server();
      if (signal === "SIGINT" || !waits || !running) process.exit(0);
      // An SDK whose serve() has no SIGTERM handler leaves the server open.
      void ended.then(() => running.close());
    });
  }
  return waits ? () => ended : undefined;
}

// The rule of `@ratel-ai/sdk`, which does not export it.
function inRatelRunContainer(): boolean {
  return process.env.RATEL_SECRET_NAMES !== undefined && !!process.env.RATEL_BASE_URL?.trim();
}

function eveBin(cwd: string): string {
  const local = resolve(cwd, "node_modules/.bin/eve");
  return existsSync(local) ? local : "eve";
}

async function waitForHealth(client: EveClient, timeoutMs: number, child?: ChildProcess) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await client.health();
      return;
    } catch (error) {
      if (child && child.exitCode !== null) throw new Error("eve stopped before it was healthy.");
      if (Date.now() > deadline) {
        throw new Error(`eve did not answer its health check in ${timeoutMs} ms: ${String(error)}`);
      }
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : value === undefined
      ? {}
      : { value };
}

function numberOr(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
