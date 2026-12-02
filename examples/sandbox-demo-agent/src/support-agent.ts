import { anthropic } from "@ai-sdk/anthropic";
import { stepCountIs, ToolLoopAgent, tool } from "ai";
import { z } from "zod";
import { SYSTEM_PROMPT } from "./prompt.js";
import { lookupOrder, refundOrder } from "./tools.js";

const MODEL = "claude-opus-5-5";
const orderInput = z.object({ order_id: z.string() });

/** The two tools of the shop, as AI SDK tools. */
export const tools = {
  lookup_order: tool({
    description: "Reads one order.",
    inputSchema: orderInput,
    execute: async (input) => lookupOrder(input),
  }),
  refund_order: tool({
    description: "Refunds one order.",
    inputSchema: orderInput,
    execute: async (input) => refundOrder(input),
  }),
};

/** The call options of the agent: the params `model` and `tone` of `ratel.yaml`. */
const callOptions = z.object({ model: z.string().optional(), tone: z.string().optional() });

/** The support agent: a model loop over the two tools, at most 8 steps. */
export function createAgent() {
  return new ToolLoopAgent({
    id: "support-demo",
    model: anthropic(MODEL),
    instructions: SYSTEM_PROMPT,
    tools,
    maxOutputTokens: 16000,
    providerOptions: { anthropic: { effort: "low" } },
    stopWhen: stepCountIs(8),
    callOptionsSchema: callOptions,
    prepareCall: ({ options, ...settings }) => ({
      ...settings,
      ...(options?.model ? { model: anthropic(options.model) } : {}),
      ...(options?.tone
        ? { instructions: `${SYSTEM_PROMPT}\nAnswer in a ${options.tone} tone.` }
        : {}),
    }),
  });
}
