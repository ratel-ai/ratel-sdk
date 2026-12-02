import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncHooksContextManager } from "@opentelemetry/context-async-hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunRequest, recordUsage, type ServeHandle, tool } from "../serve/index.js";

vi.mock("../../native/index.cjs", () => {
  throw new Error("the serve helper loaded the native engine");
});

const { fake, messagesOf, serveAgent } = await import("./index.js");
type AgentCall = import("./index.js").AgentCall;

const handles: ServeHandle[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
});

async function post(handle: ServeHandle, request: Partial<RunRequest>) {
  const body = { v: 1, runId: "run_1", input: {}, params: {}, tools: {}, fixtures: [], ...request };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe("messagesOf", () => {
  it("reads { messages }, { message } and a string", () => {
    const messages = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Refund order 42." },
    ];
    expect(messagesOf({ messages })).toEqual(messages);
    expect(messagesOf({ message: "Hi" })).toEqual([{ role: "user", content: "Hi" }]);
    expect(messagesOf("Hi")).toEqual([{ role: "user", content: "Hi" }]);
  });

  it("refuses another input with invalid_input", () => {
    expect(() => messagesOf(42)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(() => messagesOf({ messages: [{ role: "robot", content: "x" }] })).toThrow(
      expect.objectContaining({ code: "invalid_input" }),
    );
  });
});

describe("serveAgent", () => {
  const loadProfile = tool("load_profile", {
    execute: async () => {
      throw new Error("the real function must not run");
    },
  });

  it("calls the agent with the messages, the params and the run, and gives the run its fakes", async () => {
    const seen: AgentCall[] = [];
    const handle = await serveAgent(
      async (call) => {
        seen.push(call);
        recordUsage({ inputTokens: 3, outputTokens: 2 });
        return { profile: await loadProfile({}), last: call.messages.at(-1)?.content };
      },
      { port: 0, host: "127.0.0.1", fakes: [fake("load_profile", { tier: "gold" })] },
    );
    handles.push(handle);
    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const { status, body } = await post(handle, {
      input: { message: "Refund order 42." },
      params: { tone: "brief" },
      traceparent,
    });
    expect(status).toBe(200);
    expect(body.output).toEqual({ profile: { tier: "gold" }, last: "Refund order 42." });
    expect(body.toolCalls).toEqual([
      { name: "load_profile", args: {}, mode: "simulated", result: { tier: "gold" } },
    ]);
    expect(body.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(seen[0]).toMatchObject({
      messages: [{ role: "user", content: "Refund order 42." }],
      params: { tone: "brief" },
      runId: "run_1",
      traceparent,
    });
  });

  it("runs the agent inside the run's trace context", async () => {
    context.setGlobalContextManager(new AsyncHooksContextManager().enable());
    propagation.setGlobalPropagator({
      fields: () => ["traceparent"],
      inject() {},
      extract(ctx, carrier, getter) {
        const [, traceId = "", spanId = ""] = String(getter.get(carrier, "traceparent")).split("-");
        return trace.setSpanContext(ctx, { traceId, spanId, traceFlags: 1, isRemote: true });
      },
    });
    try {
      const handle = await serveAgent(
        async () => {
          await Promise.resolve();
          return trace.getSpanContext(context.active())?.traceId ?? null;
        },
        { port: 0, host: "127.0.0.1" },
      );
      handles.push(handle);
      const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
      const { body } = await post(handle, { input: "Hi", traceparent });
      expect(body.output).toBe("0af7651916cd43dd8448eb211c80319c");
    } finally {
      propagation.disable();
      context.disable();
    }
  });

  it("answers an input it cannot read with invalid_input", async () => {
    const handle = await serveAgent(async () => "never", { port: 0, host: "127.0.0.1" });
    handles.push(handle);
    const { status, body } = await post(handle, { input: 42 });
    expect(status).toBe(500);
    expect(body.error.code).toBe("invalid_input");
  });
});
