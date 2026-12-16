import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockPlatform } from "../testing/mock-platform.js";
import { type ExperimentalAgentConfig, experimentalCreateAgentConfig } from "./agent-config.js";

/**
 * Each prompt read through the SDK records which prompt it served (name, version, source) on a
 * `ratel.prompt.read` span, so the platform knows the prompt version of each run.
 */

const BASE_URL = "https://mock.test/api/v1";

let exporter: InMemorySpanExporter;
let config: ExperimentalAgentConfig | undefined;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
});

afterEach(async () => {
  await config?.close();
  config = undefined;
  trace.disable();
  context.disable();
});

async function published(...prompts: { name: string; text: string; version: number }[]) {
  const mock = new MockPlatform();
  for (const prompt of prompts) mock.seedPrompt(prompt);
  config = experimentalCreateAgentConfig({
    apiKey: mock.apiKey,
    baseUrl: BASE_URL,
    fetch: mock.fetch.bind(mock) as typeof fetch,
    onError: () => {},
  });
  await config.ready();
  return config;
}

function promptReads(): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((span) => span.name === "ratel.prompt.read");
}

describe("prompt read telemetry", () => {
  it("records the name, the version and source=platform of a published prompt", async () => {
    const c = await published({ name: "support-agent", text: "Help {{customer}}.", version: 3 });

    c.prompts.get("support-agent", { variables: { customer: "Ada" } });

    const [read, ...rest] = promptReads();
    expect(rest).toHaveLength(0);
    expect(read?.attributes).toEqual({
      "ratel.prompt.name": "support-agent",
      "ratel.prompt.version": "3",
      "ratel.prompt.source": "platform",
    });
  });

  it("records source=fallback and no version when the platform has no published copy", async () => {
    const c = await published();

    c.prompts.get("support-agent", { fallback: "You help customers." });

    const [read] = promptReads();
    expect(read?.attributes).toEqual({
      "ratel.prompt.name": "support-agent",
      "ratel.prompt.source": "fallback",
    });
  });

  it("never puts the prompt text or the variables in the span", async () => {
    const c = await published({ name: "support-agent", text: "Secret {{customer}}", version: 1 });

    c.prompts.get("support-agent", { variables: { customer: "Ada" } });

    const values = JSON.stringify(promptReads().map((span) => span.attributes));
    expect(values).not.toContain("Secret");
    expect(values).not.toContain("Ada");
  });

  it("is a root span when no span is active", async () => {
    const c = await published({ name: "support-agent", text: "Hi", version: 2 });

    c.prompts.get("support-agent");

    const [read] = promptReads();
    expect(read).toBeDefined();
    expect(read?.parentSpanContext).toBeUndefined();
  });

  it("is a child of the active span, in the run's trace, and leaves the active span as it is", async () => {
    const c = await published({ name: "support-agent", text: "Hi", version: 2 });

    trace.getTracer("host").startActiveSpan("agent.run", (run) => {
      c.prompts.get("support-agent");
      run.end();
    });

    const run = exporter.getFinishedSpans().find((span) => span.name === "agent.run");
    const [read] = promptReads();
    expect(read?.spanContext().traceId).toBe(run?.spanContext().traceId);
    expect(read?.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);
    expect(run?.attributes).toEqual({});
  });

  it("records one span per read when one run reads two prompts", async () => {
    const c = await published(
      { name: "planner", text: "Plan.", version: 4 },
      { name: "writer", text: "Write.", version: 7 },
    );

    trace.getTracer("host").startActiveSpan("agent.run", (run) => {
      c.prompts.get("planner");
      c.prompts.get("writer");
      c.prompts.get("critic", { fallback: "Criticize." });
      run.end();
    });

    expect(promptReads().map((span) => span.attributes)).toEqual([
      {
        "ratel.prompt.name": "planner",
        "ratel.prompt.version": "4",
        "ratel.prompt.source": "platform",
      },
      {
        "ratel.prompt.name": "writer",
        "ratel.prompt.version": "7",
        "ratel.prompt.source": "platform",
      },
      { "ratel.prompt.name": "critic", "ratel.prompt.source": "fallback" },
    ]);
  });

  it("records no span for a read that throws (no published copy, no fallback)", async () => {
    const c = await published();

    expect(() => c.prompts.get("support-agent")).toThrow();

    expect(promptReads()).toHaveLength(0);
  });
});
