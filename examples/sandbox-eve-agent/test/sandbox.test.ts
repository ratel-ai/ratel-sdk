// The example as Ratel runs it: `eve build`, then the adapter starts `eve start` and answers runs.
// The model is scripted (agent/agent.ts), so the test needs no provider key.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { readFakes, serveEve } from "@ratel-ai/eve";
import type { ServeHandle } from "@ratel-ai/sdk/serve";

const app = resolve(import.meta.dirname, "..");
let handle: ServeHandle;

before(async () => {
  if (!existsSync(resolve(app, ".output"))) {
    execFileSync(resolve(app, "node_modules/.bin/eve"), ["build"], { cwd: app, stdio: "ignore" });
  }
  handle = await serveEve({ cwd: app, fakes: readFakes(app), port: 0, host: "127.0.0.1" });
});
after(() => handle?.close());

async function run(tools: Record<string, string>, fixtures: unknown[] = []) {
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      v: 1,
      runId: "run_1",
      input: { message: "My lamp of order A100 never worked." },
      params: {},
      tools: Object.fromEntries(Object.entries(tools).map(([name, mode]) => [name, { mode }])),
      fixtures,
    }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as {
    toolCalls: { name: string; mode: string; result?: unknown; error?: { code: string } }[];
    usage?: { inputTokens?: number };
  };
}

describe("the eve example as a Ratel sandbox", () => {
  it("answers simulated tools from ratel.fakes.json and never runs them", async () => {
    const body = await run({ lookup_order: "live", refund_order: "simulated" });
    assert.deepEqual(
      body.toolCalls.map(({ name, mode, result }) => ({ name, mode, result })),
      [
        {
          name: "lookup_order",
          mode: "live",
          result: { order_id: "A100", item: "Desk lamp", total_usd: 39 },
        },
        {
          name: "refund_order",
          mode: "simulated",
          result: { order_id: "A100", status: "refunded", simulated: true },
        },
      ],
    );
    assert.ok((body.usage?.inputTokens ?? 0) > 0);
  });

  it("fails a simulated tool with no fake with no_fake", async () => {
    const body = await run({ lookup_order: "simulated", refund_order: "simulated" });
    assert.equal(body.toolCalls[0].error?.code, "no_fake");
    assert.equal(body.toolCalls[0].mode, "simulated");
  });

  it("answers recorded tools from the fixtures of the run", async () => {
    const lamp = { order_id: "A100", item: "Recorded lamp", total_usd: 1 };
    const body = await run({ lookup_order: "recorded", refund_order: "recorded" }, [
      { tool: "lookup_order", args: { order_id: "A100" }, result: lamp },
    ]);
    assert.deepEqual(body.toolCalls[0].result, lamp);
    assert.equal(body.toolCalls[1].error?.code, "no_fixture");
  });

  it("runs live tools for real", async () => {
    const body = await run({ lookup_order: "live", refund_order: "live" });
    assert.deepEqual(body.toolCalls[1].result, { order_id: "A100", status: "refunded", real: true });
  });
});
