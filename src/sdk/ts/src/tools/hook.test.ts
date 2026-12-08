import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { logs } from "@opentelemetry/api-logs";
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunRequest, type ServeHandle, serve, tool, useRunFakes } from "../serve/index.js";

// The core of the tools hook must never load the native engine.
vi.mock("../../native/index.cjs", () => {
  throw new Error("the tools hook loaded the native engine");
});

const { ratelTools, fake, refuseOutsideDescriptions, sendAgentCatalog, serveAgent } = await import(
  "./index.js"
);
const { resetAgentCatalogs } = await import("./catalog.js");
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

const SCHEMA = { type: "object", properties: { order_id: { type: "string" } } };

function tools(description = "Refunds an order."): FakeTool[] {
  return [
    { name: "refund_order", description, schema: SCHEMA, run: realRefund },
    { name: "web_search", description: "A hosted tool with nothing to run here." },
  ];
}

const handles: ServeHandle[] = [];
const closers: Array<() => Promise<void>> = [];
let logExporter: InMemoryLogRecordExporter;

beforeEach(() => {
  logExporter = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(
    new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logExporter })] }),
  );
});

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  await Promise.all(closers.splice(0).map((close) => close()));
  logs.disable();
  resetAgentCatalogs();
  realRefund.mockClear();
  vi.unstubAllEnvs();
});

const events = () => logExporter.getFinishedLogRecords();
const agentsOf = () => events().map((e) => e.attributes["gen_ai.agent.name"]);

/** One run of a sandbox whose agent runs `agent`, with the request's tool settings. */
async function runOnce(
  setting: RunRequest["tools"],
  agent: () => Promise<unknown>,
  extra: Partial<RunRequest> = {},
) {
  const handle = await serve(agent, { port: 0, host: "127.0.0.1" });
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
      { ...mapping, read: (tool, key) => ({ name: key ?? tool.name }) },
    );
    expect(Object.keys(record)).toEqual(["refund"]);
  });

  it("runs the real tool outside a run", async () => {
    const result = await refund(ratelTools(tools(), mapping));
    expect(result).toEqual({ order_id: "42", status: "refunded for real", context: "ctx" });
  });

  it("wraps a tool once when its tools are wrapped twice", async () => {
    const hooked = ratelTools(ratelTools(tools(), mapping), mapping);
    const { body } = await runOnce({ refund_order: { mode: "live" } }, () => refund(hooked));
    expect(body.toolCalls).toHaveLength(1);
  });
});

describe("the catalog of an agent", () => {
  it("sends nothing while wrapping outside a run", () => {
    ratelTools(tools(), mapping, { agent: "support" });
    expect(events()).toHaveLength(0);
  });

  it("goes out at the first call, once, with the agent's name", async () => {
    const hooked = ratelTools(tools(), mapping, { agent: "support" });
    await refund(hooked);
    await refund(hooked);
    expect(events()).toHaveLength(1);
    const [event] = events();
    expect(event?.eventName).toBe("ratel.catalog.definition");
    expect(event?.attributes["ratel.catalog.id"]).toBe("refund_order");
    expect(event?.attributes["ratel.catalog.description"]).toBe("Refunds an order.");
    expect(event?.attributes["gen_ai.agent.name"]).toBe("support");
  });

  it("goes out again when it changes, and not when the same catalog comes again", () => {
    expect(sendAgentCatalog("support", [{ name: "a", description: "A." }])).toBe(true);
    expect(sendAgentCatalog("support", [{ name: "a", description: "A." }])).toBe(false);
    expect(sendAgentCatalog("support", [{ name: "a", description: "A, changed." }])).toBe(true);
    expect(events().map((e) => e.attributes["ratel.catalog.description"])).toEqual([
      "A.",
      "A, changed.",
    ]);
  });

  it("is one catalog per agent", () => {
    sendAgentCatalog("support", [{ name: "a", description: "A." }]);
    sendAgentCatalog("billing", [{ name: "a", description: "A." }]);
    expect(agentsOf()).toEqual(["support", "billing"]);
  });

  it("goes out at once inside a run, and the run response lists the tools", async () => {
    const { body } = await runOnce({}, async () => {
      ratelTools(tools(), mapping, { agent: "support" });
      return "ok";
    });
    expect(agentsOf()).toEqual(["support"]);
    expect(body.declaredTools).toEqual([
      { name: "refund_order", description: "Refunds an order.", inputSchema: SCHEMA },
    ]);
  });

  it("lists the tools in each run's response, even when wrapped once outside the runs", async () => {
    const hooked = ratelTools(tools(), mapping, { agent: "support" });
    for (const runId of ["run_1", "run_2"]) {
      const { body } = await runOnce({ refund_order: { mode: "live" } }, () => refund(hooked), {
        runId,
      });
      expect(body.declaredTools?.map((d: { name: string }) => d.name)).toEqual(["refund_order"]);
    }
    expect(events()).toHaveLength(1);
  });
});

describe("fake(tool, fn)", () => {
  it("answers by the tool object, from the options", async () => {
    const list = tools();
    const { body } = await runOnce({}, () =>
      refund(
        ratelTools(list, mapping, {
          fakes: [
            fake(list[0] as FakeTool, ({ order_id }: Record<string, unknown>) => ({ order_id })),
          ],
        }),
      ),
    );
    expect(body.output).toEqual({ order_id: "42" });
    expect(body.toolCalls[0]).toMatchObject({ name: "refund_order", mode: "simulated" });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("answers by the tool's name, from the run's fakes", async () => {
    const hooked = ratelTools(tools(), mapping);
    const { body } = await runOnce({}, async () => {
      useRunFakes([fake("refund_order", { status: "by name" })]);
      return refund(hooked);
    });
    expect(body.output).toEqual({ status: "by name" });
  });

  it("answers by the tool object, from the run's fakes, after the tools were wrapped", async () => {
    const list = tools();
    const hooked = ratelTools(list, mapping);
    const { body } = await runOnce({}, async () => {
      useRunFakes([fake(list[0] as FakeTool, { status: "by object" })]);
      return refund(hooked);
    });
    expect(body.output).toEqual({ status: "by object" });
  });

  it("a fake of the options wins over the run's", async () => {
    const list = tools();
    const hooked = ratelTools(list, mapping, {
      fakes: [fake("refund_order", { from: "options" })],
    });
    const { body } = await runOnce({}, async () => {
      useRunFakes([fake("refund_order", { from: "run" })]);
      return refund(hooked);
    });
    expect(body.output).toEqual({ from: "options" });
  });

  it("gives a fake function the call", async () => {
    const fn = vi.fn((_input: unknown, call: { name: string }) => ({ by: call.name }));
    const { body } = await runOnce({}, () =>
      refund(ratelTools(tools(), mapping, { fakes: [fake("refund_order", fn)] })),
    );
    expect(body.output).toEqual({ by: "refund_order" });
    expect(fn).toHaveBeenCalledWith({ order_id: "42" }, { name: "refund_order" });
  });

  it("fakes a context function of tool() by its name, from the run's fakes", async () => {
    const loadProfile = tool("load_profile", {
      execute: async () => {
        throw new Error("the real function must not run");
      },
    });
    const { body } = await runOnce({}, async () => {
      useRunFakes([fake("load_profile", { tier: "gold" })]);
      return loadProfile({});
    });
    expect(body.output).toEqual({ tier: "gold" });
  });

  it("refuses what is not a tool or a name, and fakes that fake() did not make", () => {
    expect(() => fake(42 as unknown as string, {})).toThrow(TypeError);
    expect(() => ratelTools(tools(), mapping, { fakes: [{ tool: "x", fake: 1 }] })).toThrow(
      TypeError,
    );
  });
});

describe("the modes", () => {
  const withFake = () =>
    ratelTools(tools(), mapping, { fakes: [fake("refund_order", { status: "faked" })] });

  it("answers from the fake in mode simulated, and never runs the tool", async () => {
    const hooked = withFake();
    const { body } = await runOnce({ refund_order: { mode: "simulated" } }, () => refund(hooked));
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

  it("answers from the fixture in mode recorded", async () => {
    const hooked = withFake();
    const { body } = await runOnce({ refund_order: { mode: "recorded" } }, () => refund(hooked), {
      fixtures: [
        { tool: "refund_order", args: { order_id: "42" }, result: { status: "recorded" } },
      ],
    });
    expect(body.output).toEqual({ status: "recorded" });
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("runs the real tool, with its context, in mode live", async () => {
    const hooked = withFake();
    const { body } = await runOnce({ refund_order: { mode: "live" } }, () => refund(hooked));
    expect(body.output).toEqual({ order_id: "42", status: "refunded for real", context: "ctx" });
    expect(realRefund).toHaveBeenCalledOnce();
  });

  it("fails with no_fake outside Ratel's run container when a simulated tool has no fake", async () => {
    vi.stubEnv("RATEL_BASE_URL", "");
    const hooked = ratelTools(tools(), mapping);
    const { body } = await runOnce({}, () =>
      refund(hooked).catch((e: { code?: string }) => e.code),
    );
    expect(body.output).toBe("no_fake");
    expect(realRefund).not.toHaveBeenCalled();
  });

  // A Ratel API that answers each simulate call, on RATEL_BASE_URL, with RATEL_API_KEY set.
  async function simulator(): Promise<Array<{ url?: string; body: unknown }>> {
    const seen: Array<{ url?: string; body: unknown }> = [];
    const server: Server = createServer(async (req: IncomingMessage, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      seen.push({ url: req.url, body: JSON.parse(text) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { status: "simulated by Ratel" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => server.close(() => resolve())));
    vi.stubEnv(
      "RATEL_BASE_URL",
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`,
    );
    vi.stubEnv("RATEL_API_KEY", "rtl_project-key");
    return seen;
  }

  it("fails with no_fake in a local run with RATEL_BASE_URL and RATEL_API_KEY set", async () => {
    const seen = await simulator();
    vi.stubEnv("RATEL_SECRET_NAMES", undefined);
    const hooked = ratelTools(tools(), mapping);
    const { body } = await runOnce({}, () =>
      refund(hooked).catch((e: { code?: string }) => e.code),
    );
    expect(body.output).toBe("no_fake");
    expect(seen).toEqual([]);
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("asks Ratel's simulator in Ratel's run container when a simulated tool has no fake", async () => {
    const seen = await simulator();
    // Ratel sets it in each run container, empty when the agent has no secrets.
    vi.stubEnv("RATEL_SECRET_NAMES", "");

    const hooked = ratelTools(tools(), mapping);
    const { body } = await runOnce({}, () => refund(hooked));
    expect(body.output).toEqual({ status: "simulated by Ratel" });
    expect(seen[0]?.url).toBe("/api/v1/sandbox-runs/run_1/simulate");
    expect(realRefund).not.toHaveBeenCalled();
  });

  it("sets the description that the run sets, and declares the tool's own", async () => {
    const { body } = await runOnce(
      { refund_order: { mode: "simulated", description: "Refunds a paid order. Ask first." } },
      async () => ratelTools(tools(), mapping)[0]?.description,
    );
    expect(body.output).toBe("Refunds a paid order. Ask first.");
    expect(body.declaredTools[0].description).toBe("Refunds an order.");
  });

  it("fails with override_unsupported when the framework cannot set a description", async () => {
    const { describe: _, ...noDescribe } = mapping;
    const { body } = await runOnce(
      { refund_order: { mode: "simulated", description: "Other." } },
      async () => {
        try {
          ratelTools(tools(), noDescribe);
          return "applied";
        } catch (error) {
          return (error as { code?: string }).code;
        }
      },
    );
    expect(body.output).toBe("override_unsupported");
  });
});

describe("a run of an agent (serveAgent)", () => {
  async function agentRunOnce(setting: RunRequest["tools"], agent: () => Promise<unknown>) {
    const handle = await serveAgent(agent, { port: 0, host: "127.0.0.1" });
    handles.push(handle);
    const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        v: 1,
        runId: "r",
        input: "Hi",
        params: {},
        tools: setting,
        fixtures: [],
      }),
    });
    return { status: res.status, body: await res.json() };
  }

  it("declares the tools wrapped outside the run when it starts, with no call", async () => {
    ratelTools(tools(), mapping, { agent: "support" });
    const { body } = await agentRunOnce({}, async () => "no tool called");
    expect(body.declaredTools).toEqual([
      { name: "refund_order", description: "Refunds an order.", inputSchema: SCHEMA },
    ]);
  });

  it("fails with override_unsupported when a tool wrapped outside the run keeps its description", async () => {
    ratelTools(tools(), mapping, { agent: "support" });
    const { status, body } = await agentRunOnce(
      { refund_order: { mode: "simulated", description: "New." } },
      async () => "ran with the old description",
    );
    expect(status).toBe(500);
    expect(body.error.code).toBe("override_unsupported");
  });

  it("refuseOutsideDescriptions fails the run before the agent runs", async () => {
    ratelTools(tools(), mapping, { agent: "support" });
    let ran = false;
    const { status, body } = await agentRunOnce(
      { refund_order: { mode: "live", description: "New." } },
      async () => {
        refuseOutsideDescriptions("support");
        ran = true;
        return "ran";
      },
    );
    expect(status).toBe(500);
    expect(body.error.code).toBe("override_unsupported");
    expect(ran).toBe(false);
  });

  it("refuseOutsideDescriptions takes the tool's own description and other agents' tools", async () => {
    ratelTools(tools(), mapping, { agent: "support" });
    const { status } = await agentRunOnce(
      { refund_order: { mode: "live", description: "Refunds an order." } },
      async () => {
        refuseOutsideDescriptions("support");
        refuseOutsideDescriptions("billing");
        return "ran";
      },
    );
    expect(status).toBe(200);
  });

  it("passes when the run wraps the tool again and the description applies", async () => {
    ratelTools(tools(), mapping, { agent: "support" });
    const { status, body } = await agentRunOnce(
      { refund_order: { mode: "simulated", description: "New." } },
      async () => ratelTools(tools(), mapping, { agent: "support" })[0]?.description,
    );
    expect(status).toBe(200);
    expect(body.output).toBe("New.");
  });
});

describe("a tool whose function streams (async *execute)", () => {
  const streaming = (): FakeTool[] => [
    {
      name: "progress",
      description: "Reports progress.",
      run: async function* () {
        yield { step: 1 };
        yield { step: 2 };
      } as unknown as FakeTool["run"],
    },
  ];
  const collect = async (value: unknown) => {
    const seen: unknown[] = [];
    for await (const item of value as AsyncIterable<unknown>) seen.push(item);
    return seen;
  };

  it("outside a run, returns what the tool returns, as it is", async () => {
    const result = ratelTools(streaming(), mapping)[0]?.run?.({}, "ctx");
    expect(result).not.toBeInstanceOf(Promise);
    expect(await collect(result)).toEqual([{ step: 1 }, { step: 2 }]);
  });

  it("in mode live, passes each value on and records the last one", async () => {
    const { body } = await runOnce({ progress: { mode: "live" } }, async () =>
      collect(ratelTools(streaming(), mapping)[0]?.run?.({}, "ctx")),
    );
    expect(body.output).toEqual([{ step: 1 }, { step: 2 }]);
    expect(body.toolCalls).toEqual([
      { name: "progress", args: {}, mode: "live", result: { step: 2 } },
    ]);
  });
});
