import type { RunRequest, ServeHandle } from "@ratel-ai/sdk/serve";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type EveClient, fake, type ServeEveOptions, serve } from "./serve-eve.js";
import type { EveStub } from "./stubs.js";

const handles: ServeHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

type Event = { type: string; data: Record<string, unknown> };

/** A fake eve: it records each session it creates and replays the given events. */
type ToolEntry = {
  name: string;
  description: string;
  inputSchema?: unknown;
  hasExecute?: boolean;
  owner?: { kind: string; feature?: string };
};

function fakeEve(turn: {
  events?: Event[];
  reply?: string;
  data?: unknown;
  failed?: string;
  tools?: ToolEntry[];
}) {
  const created: { message: string; stubs?: readonly EveStub[] }[] = [];
  const ended = vi.fn(async () => ({}));
  const client: EveClient = {
    health: async () => ({ ok: true }),
    info: async () => ({ agent: { name: "poster" }, tools: { static: turn.tools ?? [] } }),
    sessions: {
      create: async (input) => {
        created.push(input);
        return {
          session: {
            async *stream() {
              yield* turn.events ?? [];
            },
            end: ended,
          },
          delivery: {
            result: async () =>
              turn.failed
                ? { status: "failed", error: { message: turn.failed } }
                : {
                    status: "completed",
                    reply: turn.reply ?? "",
                    data: turn.data,
                    sessionId: "s1",
                  },
          },
        };
      },
    },
  };
  return { client, created, ended };
}

async function start(client: EveClient, options: ServeEveOptions = {}) {
  const handle = await serve({ client, port: 0, host: "127.0.0.1", ...options });
  handles.push(handle);
  return `http://127.0.0.1:${handle.port}`;
}

async function run(base: string, overrides: Partial<RunRequest> = {}) {
  const body: RunRequest = {
    v: 1,
    runId: "run_1",
    input: { message: "a poster" },
    params: {},
    tools: {},
    fixtures: [],
    ...overrides,
  };
  const res = await fetch(`${base}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const call = (id: string, name: string, input: unknown, kind = "tool"): Event => ({
  type: "call.requested",
  data: { callId: id, capability: { kind, name }, input },
});
const settled = (id: string, outcome: string, rest: Record<string, unknown> = {}): Event => ({
  type: "call.settled",
  data: { callId: id, outcome, ...rest },
});

describe("serve (eve)", () => {
  it("runs one eve session with the stubs of the run and answers with the reply", async () => {
    const eve = fakeEve({ reply: "Here is your poster." });
    const base = await start(eve.client, { fakes: { generate_image: { url: "https://x/1.png" } } });
    const { status, body } = await run(base, {
      tools: { generate_image: { mode: "simulated" }, research: { mode: "live" } },
    });
    expect(status).toBe(200);
    expect(body.output).toEqual({ reply: "Here is your poster." });
    expect(eve.created).toEqual([
      {
        message: "a poster",
        stubs: [
          {
            id: "ratel:fake:generate_image",
            tool: "generate_image",
            outcome: { response: { url: "https://x/1.png" } },
          },
        ],
      },
    ]);
    expect(eve.ended).toHaveBeenCalledOnce();
  });

  it("takes the fakes of fake(name, json), as the eval entry gives them", async () => {
    const eve = fakeEve({ reply: "ok" });
    const base = await start(eve.client, {
      fakes: [fake("generate_image", { url: "https://x/2.png" })],
    });
    await run(base, { tools: { generate_image: { mode: "simulated" } } });
    expect(eve.created[0]?.stubs).toEqual([
      {
        id: "ratel:fake:generate_image",
        tool: "generate_image",
        outcome: { response: { url: "https://x/2.png" } },
      },
    ]);
  });

  it("refuses a fake that is a function: eve answers through a stub", async () => {
    expect(() => fake("generate_image", (() => ({})) as never)).toThrow(/must be JSON/);
    const eve = fakeEve({ reply: "ok" });
    await expect(
      serve({
        client: eve.client,
        port: 0,
        host: "127.0.0.1",
        fakes: [{ ...fake("generate_image", {}), fake: () => ({}) } as never],
      }),
    ).rejects.toThrow(/fake\(name, json\)|must be JSON/);
  });

  it("sends no stubs when every tool is live", async () => {
    const eve = fakeEve({ reply: "ok" });
    const base = await start(eve.client);
    await run(base, { tools: { research: { mode: "live" } }, input: "plain text" });
    expect(eve.created).toEqual([{ message: "plain text" }]);
  });

  it("records each tool call with the mode that answered it", async () => {
    const eve = fakeEve({
      reply: "done",
      events: [
        call("c1", "research", { q: "jazz" }),
        settled("c1", "completed", { output: ["art deco"] }),
        call("c2", "generate_image", { prompt: "jazz" }),
        settled("c2", "completed", { output: { url: "https://x/1.png" } }),
        call("c3", "view_image", { url: "https://x/1.png" }),
        settled("c3", "failed", {
          error: {
            code: "tool_error",
            message: "The tool view_image is simulated and has no fake.",
          },
        }),
        call("c4", "lookup", { id: "B" }),
        settled("c4", "failed", {
          error: {
            code: "tool_error",
            message: "The tool lookup is recorded and has no fixture for these arguments.",
          },
        }),
        call("c5", "eve__tool", {}, "control"),
        settled("c5", "completed", { output: 1 }),
        call("c6", "live_tool", {}),
        settled("c6", "failed", { error: { code: "x", message: "boom" } }),
      ],
    });
    const base = await start(eve.client, { fakes: { generate_image: { url: "https://x/1.png" } } });
    const { body } = await run(base, {
      tools: {
        research: { mode: "live" },
        generate_image: { mode: "simulated" },
        view_image: { mode: "simulated" },
        lookup: { mode: "recorded" },
      },
    });
    expect(body.toolCalls).toEqual([
      { name: "research", args: { q: "jazz" }, mode: "live", result: ["art deco"] },
      {
        name: "generate_image",
        args: { prompt: "jazz" },
        mode: "simulated",
        result: { url: "https://x/1.png" },
      },
      {
        name: "view_image",
        args: { url: "https://x/1.png" },
        mode: "simulated",
        error: { code: "no_fake", message: "The tool view_image is simulated and has no fake." },
      },
      {
        name: "lookup",
        args: { id: "B" },
        mode: "recorded",
        error: {
          code: "no_fixture",
          message: "The tool lookup is recorded and has no fixture for these arguments.",
        },
      },
      {
        name: "live_tool",
        args: {},
        mode: "live",
        error: { code: "tool_failed", message: "boom" },
      },
    ]);
  });

  it("sums the model usage of the turn", async () => {
    const eve = fakeEve({
      reply: "ok",
      events: [
        {
          type: "usage.recorded",
          data: { kind: "model", usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.5 } },
        },
        {
          type: "usage.recorded",
          data: { kind: "model", usage: { inputTokens: 5, outputTokens: 1 } },
        },
      ],
    });
    const base = await start(eve.client);
    const { body } = await run(base);
    expect(body.usage).toEqual({ inputTokens: 15, outputTokens: 3, costUsd: 0.5 });
  });

  it("maps the turn to the output with output()", async () => {
    const eve = fakeEve({
      reply: "two drafts",
      events: [
        call("c1", "generate_image", {}),
        settled("c1", "completed", { output: { url: "u1" } }),
      ],
    });
    const base = await start(eve.client, {
      output: (turn) => ({ reply: turn.reply, images: turn.calls.map((c) => c.output) }),
    });
    const { body } = await run(base);
    expect(body.output).toEqual({ reply: "two drafts", images: [{ url: "u1" }] });
  });

  it("adds the structured output of the turn as data", async () => {
    const eve = fakeEve({ reply: "r", data: { score: 3 } });
    const base = await start(eve.client);
    expect((await run(base)).body.output).toEqual({ reply: "r", data: { score: 3 } });
  });

  it("fails the run when the eve turn fails, and ends the session", async () => {
    const eve = fakeEve({ failed: "model overloaded" });
    const base = await start(eve.client);
    const { status, body } = await run(base);
    expect(status).toBe(500);
    expect(body.error).toEqual({ code: "run_failed", message: "model overloaded" });
    expect(eve.ended).toHaveBeenCalledOnce();
  });

  it("refuses an input with no message", async () => {
    const eve = fakeEve({ reply: "ok" });
    const base = await start(eve.client);
    const { status, body } = await run(base, { input: { text: "hi" } });
    expect(status).toBe(500);
    expect(body.error.code).toBe("invalid_input");
    expect(eve.created).toEqual([]);
  });

  const POSTER_TOOLS: ToolEntry[] = [
    {
      name: "generate_image",
      description: "Generates an image.",
      inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
    },
    { name: "research", description: "Researches a topic." },
  ];

  it("declares the agent's tools from eve's info in each run, with no call", async () => {
    const eve = fakeEve({ reply: "ok", tools: POSTER_TOOLS });
    const base = await start(eve.client);
    const { status, body } = await run(base, { tools: { research: { mode: "live" } } });
    expect(status).toBe(200);
    expect(body.declaredTools).toEqual([
      {
        name: "generate_image",
        description: "Generates an image.",
        inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
      },
      { name: "research", description: "Researches a topic." },
    ]);
  });

  it("refuses a run that sets a description with override_unsupported, before any session", async () => {
    const eve = fakeEve({ reply: "ok", tools: POSTER_TOOLS });
    const base = await start(eve.client);
    const { status, body } = await run(base, {
      tools: { research: { mode: "simulated", description: "FIX" } },
    });
    expect(status).toBe(500);
    expect(body.error.code).toBe("override_unsupported");
    expect(eve.created).toEqual([]);
  });

  it("takes a run whose description is the tool's own", async () => {
    const eve = fakeEve({ reply: "ok", tools: POSTER_TOOLS });
    const base = await start(eve.client);
    const { status } = await run(base, {
      tools: {
        research: { mode: "live", description: "Researches a topic." },
        generate_image: { mode: "live" },
      },
    });
    expect(status).toBe(200);
  });

  it("takes the standard input { messages } with one user message", async () => {
    const eve = fakeEve({ reply: "ok" });
    const base = await start(eve.client);
    const { status } = await run(base, {
      input: { messages: [{ role: "user", content: "a jazz poster" }] },
    });
    expect(status).toBe(200);
    expect(eve.created[0]?.message).toBe("a jazz poster");
  });

  it("refuses { messages } with a history: an eve session starts from one message", async () => {
    const eve = fakeEve({ reply: "ok" });
    const base = await start(eve.client);
    const { status, body } = await run(base, {
      input: {
        messages: [
          { role: "user", content: "a poster" },
          { role: "assistant", content: "Which style?" },
          { role: "user", content: "jazz" },
        ],
      },
    });
    expect(status).toBe(500);
    expect(body.error.code).toBe("invalid_input");
    expect(eve.created).toEqual([]);
  });

  it("simulates a tool of the agent that the run does not list: its fake answers, or no_fake", async () => {
    const eve = fakeEve({
      reply: "ok",
      tools: POSTER_TOOLS,
      events: [
        call("c1", "generate_image", { prompt: "jazz" }),
        settled("c1", "completed", { output: { url: "https://x/9.png" } }),
      ],
    });
    const base = await start(eve.client, { fakes: { generate_image: { url: "https://x/9.png" } } });
    const { status, body } = await run(base, { tools: {} });
    expect(status).toBe(200);
    expect(eve.created[0]?.stubs).toEqual([
      {
        id: "ratel:fake:generate_image",
        tool: "generate_image",
        outcome: { response: { url: "https://x/9.png" } },
      },
      {
        id: "ratel:no_fake:research",
        tool: "research",
        outcome: {
          throw: { name: "no_fake", message: "The tool research is simulated and has no fake." },
        },
      },
    ]);
    expect(body.toolCalls).toEqual([
      {
        name: "generate_image",
        args: { prompt: "jazz" },
        mode: "simulated",
        result: { url: "https://x/9.png" },
      },
    ]);
  });

  it("does not stub an unlisted tool that eve cannot stub (no execute, like web_search)", async () => {
    const eve = fakeEve({
      reply: "ok",
      tools: [
        {
          name: "web_search",
          description: "Searches the web.",
          hasExecute: false,
          owner: { kind: "framework", feature: "eve:defaults" },
        },
        {
          name: "bash",
          description: "Runs a shell command.",
          hasExecute: true,
          owner: { kind: "framework", feature: "eve:defaults" },
        },
      ],
    });
    const base = await start(eve.client);
    const { status } = await run(base, { tools: {} });
    expect(status).toBe(200);
    expect(eve.created[0]?.stubs?.map((stub) => stub.tool)).toEqual(["bash"]);
  });
});
