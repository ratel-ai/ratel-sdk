import { afterEach, describe, expect, it } from "vitest";
import { ratel } from "../index.js";
import { clearDeclaredTools } from "../serve/declared.js";
import { resetDeclaredHashes } from "./hook.js";
import { discoveryReady, ratelTools, type ToolsAdapter } from "./index.js";

/** A tool of a made-up framework, with an adapter that can run it outside the framework. */
interface FakeTool {
  name: string;
  description: string;
  run: (input: Record<string, unknown>) => Promise<unknown>;
}

const adapter: ToolsAdapter<FakeTool> = {
  read: (tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { type: "object", properties: { order_id: { type: "string" } } },
  }),
  wrap: (tool, call) => ({
    ...tool,
    run: (input) => call(input, () => tool.run(input)) as Promise<unknown>,
  }),
  execute: (tool, input) => tool.run(input as Record<string, unknown>),
};

const refundOrder: FakeTool = {
  name: "refund_order",
  description: "Refunds an order.",
  run: async ({ order_id }) => ({ order_id, status: "refunded" }),
};

afterEach(() => {
  clearDeclaredTools();
  resetDeclaredHashes();
});

describe("ratelTools with discovery", () => {
  it("registers the tools in the catalog of the ratel instance it is given", async () => {
    const core = ratel();
    const hooked = ratelTools([refundOrder], adapter, { discovery: core });
    await discoveryReady(hooked);

    expect(core.tools.has("refund_order")).toBe(true);
    expect(core.tools.search("refund an order", 5).map((hit) => hit.toolId)).toContain(
      "refund_order",
    );
    expect(await core.tools.invoke("refund_order", { order_id: "42" })).toEqual({
      order_id: "42",
      status: "refunded",
    });
  });

  it("registers nothing without discovery", async () => {
    const core = ratel();
    await discoveryReady(ratelTools([refundOrder], adapter));
    expect(core.tools.has("refund_order")).toBe(false);
  });

  it("needs an adapter that can run a tool", () => {
    const { execute: _, ...noExecute } = adapter;
    expect(() => ratelTools([refundOrder], noExecute, { discovery: ratel() })).toThrow(
      /needs an adapter with execute/,
    );
  });
});
