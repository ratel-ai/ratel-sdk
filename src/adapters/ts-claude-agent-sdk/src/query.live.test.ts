// A real query() through Claude Code: it needs ANTHROPIC_API_KEY, and is skipped without one.
import { afterEach, describe, expect, it } from "vitest";
import { fakes } from "../example/sandbox.js";
import { options } from "../example/shop-agent.js";
import { serve } from "./index.js";
import { closeAll, post, track } from "./test-support/run.js";

afterEach(closeAll);

describe.skipIf(!process.env.ANTHROPIC_API_KEY)("a real query() in a sandbox run", () => {
  it("simulates the shop tools and denies the built-in tools that are not live", async () => {
    const handle = await track(
      serve(options, { port: 0, host: "127.0.0.1", agent: "shop-support", fakes }),
    );
    const { status, body } = await post(
      handle,
      { lookup_order: { mode: "simulated" }, refund_order: { mode: "simulated" } },
      { input: { message: "Please refund order 42, it arrived broken. Check it first." } },
    );
    expect(status).toBe(200);
    const calls = body.toolCalls as { name: string; mode: string; error?: unknown }[];
    expect(calls.map((c) => c.name)).toContain("refund_order");
    for (const call of calls) {
      if (call.name === "lookup_order" || call.name === "refund_order") {
        expect(call).toMatchObject({ mode: "simulated" });
        expect(call.error).toBeUndefined();
      } else {
        expect(call).toMatchObject({ error: { code: "not_live" } });
      }
    }
    expect(body.declaredTools.map((t: { name: string }) => t.name)).toEqual([
      "lookup_order",
      "refund_order",
    ]);
    expect(typeof body.output).toBe("string");
    expect(body.usage.costUsd).toBeGreaterThan(0);
  }, 180_000);
});
