import { logs } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import type { ServeHandle } from "@ratel-ai/sdk/tools";
import { generateText, type LanguageModel, stepCountIs, streamText, ToolLoopAgent, tool } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { fake, serve, withRatel } from "./index.js";
import {
  aiSdkMajor,
  aiSdkStreamsTools,
  MockLanguageModelV2,
  usage,
} from "./test-support/mock-model.js";

vi.mock("@ratel-ai/sdk", () => {
  throw new Error("serve loaded the native engine");
});

const realRefund = vi.fn(async ({ order_id }: { order_id: string }) => ({
  order_id,
  status: "refunded for real",
}));

function shopTools() {
  return {
    refund_order: tool({
      description: "Refunds an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: realRefund,
    }),
    lookup_order: tool({
      description: "Reads an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => ({ order_id, item: "Desk lamp" }),
    }),
  };
}

/** A model that calls refund_order for A100 once, then answers "Done.". */
function refundingModel() {
  return new MockLanguageModelV2([
    {
      content: [
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "refund_order",
          input: JSON.stringify({ order_id: "A100" }),
        },
      ],
      finishReason: "tool-calls",
      usage,
      warnings: [],
    },
    { content: [{ type: "text", text: "Done." }], finishReason: "stop", usage, warnings: [] },
  ]);
}

function streamingModel() {
  const chunks = (parts: unknown[]) =>
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  return new MockLanguageModelV2(
    [],
    [
      {
        stream: chunks([
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "refund_order",
            input: JSON.stringify({ order_id: "A100" }),
          },
          { type: "finish", finishReason: "tool-calls", usage },
        ]),
      },
      {
        stream: chunks([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "Done." },
          { type: "text-end", id: "t" },
          { type: "finish", finishReason: "stop", usage },
        ]),
      },
    ],
  );
}

const handles: ServeHandle[] = [];
let logExporter: InMemoryLogRecordExporter;

beforeEach(() => {
  logExporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(
    new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }),
  );
});

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  logs.disable();
  realRefund.mockClear();
});

const catalogAgents = () =>
  logExporter
    .getFinishedLogRecords()
    .filter((e) => e.eventName === "ratel.catalog.definition")
    .map((e) => e.attributes["gen_ai.agent.name"]);

async function run(
  handle: ServeHandle,
  request: { tools?: Record<string, unknown>; fixtures?: unknown[]; params?: unknown } = {},
) {
  const body = {
    v: 1,
    runId: "run_1",
    input: { message: "My lamp of order A100 broke. Refund it." },
    params: {},
    tools: { refund_order: { mode: "simulated" }, lookup_order: { mode: "live" } },
    fixtures: [],
    ...request,
  };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function served(...args: Parameters<typeof serve>) {
  const [agent, options] = args;
  const handle = await serve(agent, { port: 0, host: "127.0.0.1", ...options });
  handles.push(handle);
  return handle;
}

const declared = [
  { name: "lookup_order", description: "Reads an order." },
  { name: "refund_order", description: "Refunds an order." },
];

describe.skipIf(aiSdkMajor < 6)("serve(agent) with a ToolLoopAgent", () => {
  function supportAgent(id = "support", model = refundingModel()) {
    const tools = shopTools();
    const agent = new ToolLoopAgent({
      id,
      model: model as unknown as LanguageModel,
      instructions: "You are a support agent.",
      tools,
    });
    return { agent, tools, model };
  }

  it("answers a simulated tool from its typed fake, and the real tool never runs", async () => {
    const { agent, tools } = supportAgent();
    const handle = await served(agent, {
      fakes: [fake(tools.refund_order, ({ order_id }) => ({ order_id, status: "refunded" }))],
    });
    const { status, body } = await run(handle);
    expect(status).toBe(200);
    expect(body.output).toBe("Done.");
    expect(body.toolCalls).toEqual([
      {
        name: "refund_order",
        args: { order_id: "A100" },
        mode: "simulated",
        result: { order_id: "A100", status: "refunded" },
      },
    ]);
    expect(body.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
    expect(body.declaredTools).toEqual(
      declared.map((d) => expect.objectContaining({ ...d, inputSchema: expect.any(Object) })),
    );
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("fakes a tool by its name", async () => {
    const { agent } = supportAgent();
    const handle = await served(agent, {
      fakes: [fake("refund_order", { status: "refunded by name" })],
    });
    const { body } = await run(handle);
    expect(body.toolCalls[0].result).toEqual({ status: "refunded by name" });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers mode recorded from the run's fixtures", async () => {
    const { agent } = supportAgent();
    const handle = await served(agent);
    const { body } = await run(handle, {
      tools: { refund_order: { mode: "recorded" } },
      fixtures: [{ tool: "refund_order", args: { order_id: "A100" }, result: { status: "old" } }],
    });
    expect(body.toolCalls).toEqual([
      expect.objectContaining({
        name: "refund_order",
        mode: "recorded",
        result: { status: "old" },
      }),
    ]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real tool in mode live", async () => {
    const { agent } = supportAgent();
    const handle = await served(agent);
    const { body } = await run(handle, { tools: { refund_order: { mode: "live" } } });
    expect(body.toolCalls[0]).toMatchObject({
      mode: "live",
      result: { status: "refunded for real" },
    });
    expect(realRefund).toHaveBeenCalledTimes(1);
  });

  it("fails a simulated tool with no fake with no_fake", async () => {
    const { agent } = supportAgent();
    const handle = await served(agent);
    const { body } = await run(handle);
    expect(body.toolCalls[0]).toMatchObject({ name: "refund_order", mode: "simulated" });
    expect(JSON.stringify(body)).toContain("no_fake");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("gives the model the run's description of a tool", async () => {
    const { agent, model } = supportAgent();
    const handle = await served(agent, { fakes: [fake("refund_order", {})] });
    await run(handle, {
      tools: { refund_order: { mode: "simulated", description: "Refunds one order, once." } },
    });
    const call = model.doGenerateCalls[0] as unknown as {
      tools: Array<{ name: string; description: string }>;
    };
    expect(call.tools.find((t) => t.name === "refund_order")?.description).toBe(
      "Refunds one order, once.",
    );
  });

  it("passes the run's params as the agent's call options", async () => {
    const model = refundingModel();
    const agent = new ToolLoopAgent({
      id: "support",
      model: model as unknown as LanguageModel,
      tools: shopTools(),
      callOptionsSchema: z.object({ tone: z.string() }),
      prepareCall: ({ options, ...settings }) => ({
        ...settings,
        instructions: `Answer in a ${options.tone} tone.`,
      }),
    });
    const handle = await served(agent, { fakes: [fake("refund_order", {})] });
    const { status } = await run(handle, { params: { tone: "dry" } });
    expect(status).toBe(200);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("Answer in a dry tone.");
  });

  it("sends the agent's catalog once, named by the agent's id; two agents are two catalogs", async () => {
    const support = await served(supportAgent("catalog").agent, {
      fakes: [fake("refund_order", {})],
    });
    expect(catalogAgents()).toEqual([]);
    await run(support);
    await run(support);
    expect(catalogAgents()).toEqual(["catalog", "catalog"]);

    const billing = new ToolLoopAgent({
      model: refundingModel() as unknown as LanguageModel,
      tools: shopTools(),
    });
    await run(await served(billing, { agent: "billing", fakes: [fake("refund_order", {})] }));
    expect(catalogAgents()).toEqual(["catalog", "catalog", "billing", "billing"]);
  });

  it("leaves the agent it got as it was", async () => {
    const { agent, tools } = supportAgent();
    await run(await served(agent, { fakes: [fake("refund_order", {})] }));
    expect(agent.tools).toBe(tools);
    expect(agent.tools.refund_order).toBe(tools.refund_order);
  });
});

describe("serve(agent) with a function", () => {
  it("calls it with the messages and the params, and reads a generateText result", async () => {
    const model = refundingModel();
    const tools = withRatel(shopTools(), { agent: "support-fn" });
    const seen: unknown[] = [];
    const handle = await served(
      async ({ messages, params }) => {
        seen.push({ messages, params });
        return generateText({
          model: model as unknown as LanguageModel,
          tools,
          messages,
          stopWhen: stepCountIs(5),
        });
      },
      { fakes: [fake(tools.refund_order, ({ order_id }) => ({ order_id, status: "refunded" }))] },
    );
    const { body } = await run(handle, { params: { tone: "dry" } });
    expect(body.output).toBe("Done.");
    expect(body.toolCalls).toEqual([
      expect.objectContaining({ name: "refund_order", mode: "simulated" }),
    ]);
    expect(body.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
    expect(seen).toEqual([
      {
        messages: [{ role: "user", content: "My lamp of order A100 broke. Refund it." }],
        params: { tone: "dry" },
      },
    ]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("reads a streamText result to its end", async () => {
    const model = streamingModel();
    const tools = withRatel(shopTools(), { agent: "support-stream" });
    const handle = await served(
      ({ messages }) =>
        streamText({
          model: model as unknown as LanguageModel,
          tools,
          messages,
          stopWhen: stepCountIs(5),
        }),
      { fakes: [fake("refund_order", { status: "refunded" })] },
    );
    const { body } = await run(handle);
    expect(body.output).toBe("Done.");
    expect(body.toolCalls[0]).toMatchObject({
      name: "refund_order",
      result: { status: "refunded" },
    });
    expect(body.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
  });

  it.each([
    {
      mode: "recorded",
      fixtures: [{ tool: "refund_order", args: { order_id: "A100" }, result: { status: "old" } }],
      result: { status: "old" },
      real: 0,
    },
    {
      mode: "live",
      fixtures: [],
      result: { order_id: "A100", status: "refunded for real" },
      real: 1,
    },
  ])("applies mode $mode to the tools of withRatel", async ({ mode, fixtures, result, real }) => {
    const model = refundingModel();
    const tools = withRatel(shopTools(), { agent: `support-fn-${mode}` });
    const handle = await served(({ messages }) =>
      generateText({
        model: model as unknown as LanguageModel,
        tools,
        messages,
        stopWhen: stepCountIs(5),
      }),
    );
    const { body } = await run(handle, { tools: { refund_order: { mode } }, fixtures });
    expect(body.output).toBe("Done.");
    expect(body.toolCalls).toEqual([
      expect.objectContaining({ name: "refund_order", mode, result }),
    ]);
    expect(realRefund).toHaveBeenCalledTimes(real);
  });

  it("returns another value as it is", async () => {
    const handle = await served(async () => ({ answer: 42 }));
    const { body } = await run(handle);
    expect(body.output).toEqual({ answer: 42 });
  });
});

describe("withRatel", () => {
  it("wraps nothing at import: no catalog until the first call, then the tool runs for real", async () => {
    const tools = withRatel(shopTools(), { agent: "prod" });
    expect(catalogAgents()).toEqual([]);
    const execute = tools.refund_order.execute as (input: unknown, options: unknown) => unknown;
    await expect(execute({ order_id: "A1" }, { toolCallId: "c", messages: [] })).resolves.toEqual({
      order_id: "A1",
      status: "refunded for real",
    });
    expect(catalogAgents()).toEqual(["prod", "prod"]);
  });

  it.skipIf(aiSdkMajor < 6)("takes the settings of an agent, named by their id", async () => {
    const settings = withRatel({
      id: "prod-settings",
      model: refundingModel() as unknown as LanguageModel,
      tools: shopTools(),
    });
    const agent = new ToolLoopAgent(settings);
    await agent.generate({ prompt: "Refund A100." });
    expect(realRefund).toHaveBeenCalledTimes(1);
    expect(catalogAgents()).toEqual(["prod-settings", "prod-settings"]);
  });

  it.skipIf(aiSdkMajor < 6)("takes an agent, and returns an agent", async () => {
    const original = new ToolLoopAgent({
      id: "prod-agent",
      model: refundingModel() as unknown as LanguageModel,
      tools: shopTools(),
    });
    const agent = withRatel(original);
    expect(agent.id).toBe("prod-agent");
    await agent.generate({ prompt: "Refund A100." });
    expect(catalogAgents()).toEqual(["prod-agent", "prod-agent"]);
  });

  it("needs the agent's name", () => {
    expect(() => withRatel(shopTools(), {} as { agent: string })).toThrow(/name/);
  });
});

/** A model that calls one tool once, then answers "Done."; with no tool, it answers at once. */
function callingModel(toolName?: string, input: unknown = {}) {
  const done = {
    content: [{ type: "text", text: "Done." }],
    finishReason: "stop",
    usage,
    warnings: [],
  };
  if (toolName === undefined) return new MockLanguageModelV2([done]);
  return new MockLanguageModelV2([
    {
      content: [
        { type: "tool-call", toolCallId: "call-1", toolName, input: JSON.stringify(input) },
      ],
      finishReason: "tool-calls",
      usage,
      warnings: [],
    },
    done,
  ]);
}

function textStreamModel() {
  return new MockLanguageModelV2(
    [],
    [
      {
        stream: new ReadableStream({
          start(controller) {
            for (const part of [
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "Hi." },
              { type: "text-end", id: "t" },
              { type: "finish", finishReason: "stop", usage },
            ])
              controller.enqueue(part);
            controller.close();
          },
        }),
      },
    ],
  );
}

function progressTools() {
  return {
    progress: tool({
      description: "Reports the progress of a refund.",
      inputSchema: z.object({}),
      async *execute() {
        yield { step: 1 };
        yield { step: 2 };
      },
    }),
  };
}

describe("a tool whose execute streams (async *execute)", () => {
  it("withRatel leaves it streaming outside a run", async () => {
    const tools = withRatel(progressTools(), { agent: "prod-stream" });
    const execute = tools.progress.execute as (input: unknown, options: unknown) => unknown;
    const result = execute({}, { toolCallId: "c", messages: [] });
    expect(typeof (result as AsyncIterable<unknown>)[Symbol.asyncIterator]).toBe("function");
    const values: unknown[] = [];
    for await (const value of result as AsyncIterable<unknown>) values.push(value);
    expect(values).toEqual([{ step: 1 }, { step: 2 }]);
  });

  it.skipIf(!aiSdkStreamsTools)(
    "in mode live, the model gets the last value and the run records it",
    async () => {
      const model = callingModel("progress");
      const tools = withRatel(progressTools(), { agent: "live-stream" });
      const handle = await served(async ({ messages }) =>
        generateText({
          model: model as unknown as LanguageModel,
          tools,
          messages,
          stopWhen: stepCountIs(5),
        }),
      );
      const { status, body } = await run(handle, { tools: { progress: { mode: "live" } } });
      expect(status).toBe(200);
      expect(body.toolCalls).toEqual([
        { name: "progress", args: {}, mode: "live", result: { step: 2 } },
      ]);
    },
  );
});

describe.skipIf(aiSdkMajor < 6)("withRatel sends the catalog when the agent is called", () => {
  it("with an agent whose tools are never called", async () => {
    const agent = withRatel(
      new ToolLoopAgent({
        id: "quiet-agent",
        model: callingModel() as unknown as LanguageModel,
        tools: shopTools(),
      }),
    );
    expect(catalogAgents()).toEqual([]);
    await agent.generate({ prompt: "Hi" });
    expect(catalogAgents()).toEqual(["quiet-agent", "quiet-agent"]);
  });

  it("with the settings of an agent, also on stream", async () => {
    const agent = new ToolLoopAgent(
      withRatel({
        id: "quiet-settings",
        model: textStreamModel() as unknown as LanguageModel,
        tools: shopTools(),
      }),
    );
    const result = await agent.stream({ prompt: "Hi" });
    await result.consumeStream();
    expect(catalogAgents()).toEqual(["quiet-settings", "quiet-settings"]);
  });
});
