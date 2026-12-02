// Compile-only assertions on the typed fakes: `tsc -p tsconfig.type-tests.json` fails if a fake of
// the wrong shape compiles (each `@ts-expect-error` must meet an error) or if the hooked tools
// change type.
import { ratelTools } from "@ratel-ai/sdk/tools";
import { generateText, type LanguageModel } from "ai";
import { z } from "zod";
import { aiSdk } from "./aisdk.js";
import { tool } from "./tools-hook.js";

declare const model: LanguageModel;

type Equal<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;

const refundOrder = tool({
  description: "Refunds an order.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: "refunded" }),
  fake: ({ orderId }) => ({ orderId, status: "faked" }),
});

// A fixed fake of the output's shape, and an async one.
tool({
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId }),
  fake: { orderId: "42" },
});
tool({
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId }),
  fake: async ({ orderId }) => ({ orderId }),
});

// A fake that reads a field the input does not have.
tool({
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId }),
  // @ts-expect-error: the input has no `orderNumber`.
  fake: ({ orderNumber }) => ({ orderId: orderNumber }),
});

// A fake that returns the wrong output.
tool({
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId }),
  // @ts-expect-error: `orderId` is a string in the output.
  fake: () => ({ orderId: 42 }),
});

// The user's unchanged record goes through the hook and comes back with the same type.
const tools = { refundOrder };
const hooked = ratelTools(tools, aiSdk(), {
  fakes: { refundOrder: ({ orderId }) => ({ orderId, status: "faked" }) },
});
const sameType: Equal<typeof hooked, typeof tools> = true;
void generateText({
  model,
  tools: ratelTools(tools, aiSdk(), { fakes: { refundOrder: { orderId: "42", status: "faked" } } }),
  prompt: "Refund order 42",
});

ratelTools(tools, aiSdk(), {
  fakes: {
    // @ts-expect-error: there is no tool named `refundOrdr`.
    refundOrdr: { orderId: "42", status: "faked" },
  },
});

ratelTools(tools, aiSdk(), {
  // @ts-expect-error: `status` is a string in the output.
  fakes: { refundOrder: { orderId: "42", status: 1 } },
});

ratelTools(tools, aiSdk(), {
  // @ts-expect-error: the input has no `orderNumber`.
  fakes: { refundOrder: ({ orderNumber }) => ({ orderId: orderNumber, status: "faked" }) },
});

void sameType;
