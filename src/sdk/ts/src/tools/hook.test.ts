import { logs } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunRequest, type ServeHandle, serve } from "../serve/index.js";

// Tool discovery needs the native engine. The hook must never load it.
vi.mock("../../native/index.cjs", () => {
  throw new Error("the tools hook loaded the native engine");
});

const { clearDeclaredTools } = await import("../serve/declared.js");
const { ratelTools, declaredTools, flushToolDefinitions, hookTool, withFake } = await import(
  "./index.js"
);
const { resetDeclaredHashes } = await import("./hook.js");
type Mapping = import("./index.js").ToolsAdapter<FakeTool>;

/** A tool of a made-up framework: a list of objects with `name`, `description` and `run`. */
interface FakeTool {
  name: string;
  description: string;
  schema?: unknown;
  run?: (input: Record<string, unknown>, context: string) => Promise<unknown>;
}

const mapping: Mapping = {
  read: (tool) =>
    tool.run
      ? { name: tool.name, description: tool.description, inputSchema: tool.schema }
      : undefined,
  wrap: (tool, call) => {
    const run = tool.run as NonNullable<FakeTool["run"]>;
    return {
      ...tool,
      run: (input, context) => call(input, () => run(input, context)) as Promise<unknown>,
    };
  },
  describe: (tool, description) => ({ ...tool, description }),
};

const realRefund = vi.fn(async ({ order_id }: Record<string, unknown>, context: string) => ({
  order_id,
  status: "refunded for real",
  context,
}));

function tools(): FakeTool[] {
  return [
    {
      name: "refund_order",
      description: "Refunds an order.",
      schema: { type: "object", properties: { order_id: { type: "string" } } },
      run: realRefund,
    },
    { name: "web_search", description: "A hosted tool with nothing to run here." },
  ];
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
  clearDeclaredTools();
  resetDeclaredHashes();
  realRefund.mockClear();
});

/** One run of a sandbox whose agent builds its tools inside the run, as the lift recipe says. */
async function runOnce(
  setting: RunRequest["tools"],
  agent: (hooked: FakeTool[]) => Promise<unknown>,
  extra: Partial<RunRequest> = {},
) {
  const handle = await serve(
    async () =>
      agent(ratelTools(tools(), mapping, { fakes: { refund_order: { status: "faked" } } })),
    { port: 0, host: "127.0.0.1" },
  );
  handles.push(handle);
  const body: RunRequest = {
    v: 1,
    runId: "run_1",
    input: {},
    params: {},
    tools: setting,
    fixtures: [],
    ...extra,
  };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const refund = (hooked: FakeTool[]) =>
  (hooked[0]?.run as NonNullable<FakeTool["run"]>)({ order_id: "42" }, "ctx");

describe("ratelTools", () => {
  it("returns the tools in the shape it got, and leaves a tool with nothing to run as it is", () => {
    const list = tools();
    const hooked = ratelTools(list, mapping);
    expect(hooked).toHaveLength(2);
    expect(hooked[1]).toBe(list[1]);
    expect(hooked[0]).not.toBe(list[0]);

    const record = ratelTools(
      { refund: list[0] as FakeTool },
      {
        ...mapping,
        read: (tool, key) => ({ name: key ?? tool.name, description: tool.description }),
      },
    );
    expect(Object.keys(record)).toEqual(["refund"]);
  });

  it("keeps the definitions in the registry and sends nothing while hooking", () => {
    ratelTools(tools(), mapping);
    expect(declaredTools()).toEqual([
      {
        name: "refund_order",
        description: "Refunds an order.",
        inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
      },
    ]);
    expect(logExporter.getFinishedLogRecords()).toHaveLength(0);
  });

  it("flushes each definition once, as a catalog definition event", async () => {
    const first = ratelTools(tools(), mapping);
    const second = ratelTools(tools(), mapping);
    await refund(first);
    await refund(second);
    flushToolDefinitions();

    const events = logExporter.getFinishedLogRecords();
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe("ratel.catalog.definition");
    expect(events[0]?.attributes["ratel.catalog.kind"]).toBe("tool");
    expect(events[0]?.attributes["ratel.catalog.id"]).toBe("refund_order");
    expect(events[0]?.attributes["ratel.catalog.description"]).toBe("Refunds an order.");
  });

  it("wraps a tool once when its record is hooked twice", async () => {
    const hooked = ratelTools(ratelTools(tools(), mapping), mapping);
    const { body } = await runOnce({ refund_order: { mode: "live" } }, async () => refund(hooked));
    expect(body.toolCalls).toHaveLength(1);
  });

  it("takes the fake a tool carries, and a fake of the options wins over it", async () => {
    const carrying = [withFake(tools()[0] as FakeTool, { status: "carried" })];
    const carried = await runOnce({}, async () => refund(ratelTools(carrying, mapping)));
    expect(carried.body.output).toEqual({ status: "carried" });
    const given = await runOnce({}, async () =>
      refund(ratelTools(carrying, mapping, { fakes: { refund_order: { status: "given" } } })),
    );
    expect(given.body.output).toEqual({ status: "given" });
  });

  it("hooks one tool with hookTool, by the name the adapter reads", async () => {
    const one = hookTool(tools()[0] as FakeTool, mapping, { fake: { status: "one" } });
    const { body } = await runOnce({}, async () =>
      (one.run as NonNullable<FakeTool["run"]>)({}, "c"),
    );
    expect(body.output).toEqual({ status: "one" });
    expect(body.toolCalls[0].name).toBe("refund_order");
  });

  it("gives a fake the call, so simulate() and other two-argument fakes get its name", async () => {
    const fake = vi.fn((_input: unknown, call: { name: string }) => ({ by: call.name }));
    const { body } = await runOnce({}, async () =>
      refund(ratelTools(tools(), mapping, { fakes: { refund_order: fake } })),
    );
    expect(body.output).toEqual({ by: "refund_order" });
    expect(fake).toHaveBeenCalledWith({ order_id: "42" }, { name: "refund_order" });
  });

  it("runs the real tool outside a run", async () => {
    const result = await refund(ratelTools(tools(), mapping));
    expect(result).toEqual({ order_id: "42", status: "refunded for real", context: "ctx" });
  });

  it("answers from the fake in mode simulated, and never runs the tool", async () => {
    const { status, body } = await runOnce({ refund_order: { mode: "simulated" } }, refund);
    expect(status).toBe(200);
    expect(body.output).toEqual({ status: "faked" });
    expect(body.toolCalls).toEqual([
      {
        name: "refund_order",
        args: { order_id: "42" },
        mode: "simulated",
        result: { status: "faked" },
      },
    ]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("fails with no_fake when a simulated tool has no fake", async () => {
    const handle = await serve(
      async () => refund(ratelTools(tools(), mapping)).catch((e: { code?: string }) => e.code),
      { port: 0, host: "127.0.0.1" },
    );
    handles.push(handle);
    const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
      method: "POST",
      body: JSON.stringify({ v: 1, runId: "r", input: {}, params: {}, tools: {}, fixtures: [] }),
    });
    const body = await res.json();
    expect(body.output).toBe("no_fake");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers from the fixture in mode recorded", async () => {
    const { body } = await runOnce({ refund_order: { mode: "recorded" } }, refund, {
      fixtures: [
        { tool: "refund_order", args: { order_id: "42" }, result: { status: "recorded" } },
      ],
    });
    expect(body.output).toEqual({ status: "recorded" });
    expect(body.toolCalls[0].mode).toBe("recorded");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real tool, with its context, in mode live", async () => {
    const { body } = await runOnce({ refund_order: { mode: "live" } }, refund);
    expect(body.output).toEqual({ order_id: "42", status: "refunded for real", context: "ctx" });
    expect(body.toolCalls[0].mode).toBe("live");
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("lists the declared tools in the run response", async () => {
    const { body } = await runOnce({}, async () => "ok");
    expect(body.declaredTools).toEqual([
      {
        name: "refund_order",
        description: "Refunds an order.",
        inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
      },
    ]);
  });

  it("sets the description that the run sets, and declares the tool's own", async () => {
    const { body } = await runOnce(
      { refund_order: { mode: "simulated", description: "Refunds a paid order. Ask first." } },
      async (hooked) => hooked[0]?.description,
    );
    expect(body.output).toBe("Refunds a paid order. Ask first.");
    expect(body.declaredTools[0].description).toBe("Refunds an order.");
  });

  it("fails with override_unsupported when the framework cannot set a description", async () => {
    const { describe: _, ...noDescribe } = mapping;
    const handle = await serve(
      async () => {
        try {
          ratelTools(tools(), noDescribe);
          return "applied";
        } catch (error) {
          return (error as { code?: string }).code;
        }
      },
      { port: 0, host: "127.0.0.1" },
    );
    handles.push(handle);
    const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
      method: "POST",
      body: JSON.stringify({
        v: 1,
        runId: "r",
        input: {},
        params: {},
        tools: { refund_order: { mode: "simulated", description: "Other." } },
        fixtures: [],
      }),
    });
    expect((await res.json()).output).toBe("override_unsupported");
  });
});
