import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type RunRequest,
  type ServeHandle,
  serve,
  simulate,
  ToolCallError,
  tool,
} from "./index.js";

type Seen = { method?: string; url?: string; authorization?: string; body: unknown };

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  vi.unstubAllEnvs();
});

/** A stand-in for Ratel's simulate route: answers each request with the next reply. */
async function fakeRatel(
  replies: Array<{ status: number; body: unknown; headers?: Record<string, string> }>,
) {
  const seen: Seen[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body: JSON.parse(text),
    });
    const reply = replies[Math.min(seen.length - 1, replies.length - 1)] ?? {
      status: 500,
      body: {},
    };
    res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("RATEL_BASE_URL", `http://127.0.0.1:${port}/api/v1`);
  vi.stubEnv("RATEL_API_KEY", "rtl_run_test-token");
  return seen;
}

const lookupOrder = tool<{ orderId: string }, unknown>("lookup_order", {
  execute: async () => {
    throw new Error("the real tool must not run");
  },
  fake: simulate({ description: "Finds an order.", schema: { type: "object" } }),
});

async function run(args: { orderId: string }) {
  const handle: ServeHandle = await serve(
    async () => {
      try {
        return { result: await lookupOrder(args) };
      } catch (error) {
        return { error: error instanceof ToolCallError ? error.code : String(error) };
      }
    },
    { port: 0, host: "127.0.0.1" },
  );
  closers.push(() => handle.close());
  const request: RunRequest = {
    v: 1,
    runId: "run_42",
    input: { message: "where is my order" },
    params: {},
    tools: {},
    fixtures: [],
  };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return (await res.json()) as { output: Record<string, unknown>; toolCalls: unknown[] };
}

describe("simulate", () => {
  it("posts the call to the run's simulate route with the run token and returns the result", async () => {
    const seen = await fakeRatel([
      {
        status: 200,
        body: { result: { status: "shipped" }, source: "recorded", simulator: "recorded" },
      },
    ]);
    const response = await run({ orderId: "A1" });
    expect(response.output).toEqual({ result: { status: "shipped" } });
    expect(seen).toEqual([
      {
        method: "POST",
        url: "/api/v1/sandbox-runs/run_42/simulate",
        authorization: "Bearer rtl_run_test-token",
        body: {
          tool: "lookup_order",
          args: { orderId: "A1" },
          schema: { type: "object" },
          description: "Finds an order.",
        },
      },
    ]);
    expect(response.toolCalls).toEqual([
      {
        name: "lookup_order",
        args: { orderId: "A1" },
        mode: "simulated",
        result: { status: "shipped" },
      },
    ]);
  });

  it("maps a 429 to the tool error simulator_budget", async () => {
    await fakeRatel([{ status: 429, body: { error: "simulator_budget", message: "used" } }]);
    const response = await run({ orderId: "A1" });
    expect(response.output).toEqual({ error: "simulator_budget" });
    expect(response.toolCalls).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "simulator_budget" }) }),
    ]);
  });

  it("maps a 2xx body that is not a JSON object to simulator_failed", async () => {
    await fakeRatel([{ status: 200, body: "not json" }]);
    const response = await run({ orderId: "A1" });
    expect(response.output).toEqual({ error: "simulator_failed" });
    expect(response.toolCalls).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: "simulator_failed" }) }),
    ]);
  });

  it("retries once after a 5xx", async () => {
    const seen = await fakeRatel([
      { status: 503, body: {} },
      { status: 200, body: { result: "second" } },
    ]);
    expect((await run({ orderId: "A1" })).output).toEqual({ result: "second" });
    expect(seen).toHaveLength(2);
  });

  it("fails with simulator_failed after a second 5xx, and no_simulator without the variables", async () => {
    const seen = await fakeRatel([{ status: 503, body: {} }]);
    expect((await run({ orderId: "A1" })).output).toEqual({ error: "simulator_failed" });
    expect(seen).toHaveLength(2);
    vi.stubEnv("RATEL_BASE_URL", "");
    expect((await run({ orderId: "A1" })).output).toEqual({ error: "no_simulator" });
  });

  it.each([
    501, 502,
  ])("never retries a %i: no simulator model, or a model call that failed", async (status) => {
    const seen = await fakeRatel([
      { status, body: { error: "model_failed", message: "no answer" } },
      { status: 200, body: { result: "second" } },
    ]);
    expect((await run({ orderId: "A1" })).output).toEqual({ error: "simulator_failed" });
    expect(seen).toHaveLength(1);
  });

  it("never follows a redirect: the run token stays with RATEL_BASE_URL", async () => {
    const elsewhere: string[] = [];
    const other = createServer((req, res) => {
      elsewhere.push(String(req.headers.authorization));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: "from elsewhere" }));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => other.close(() => resolve())));
    const { port } = other.address() as AddressInfo;
    await fakeRatel([
      { status: 307, body: {}, headers: { location: `http://localhost:${port}/steal` } },
    ]);
    expect((await run({ orderId: "A1" })).output).toEqual({ error: "simulator_failed" });
    expect(elsewhere).toEqual([]);
  });
});
