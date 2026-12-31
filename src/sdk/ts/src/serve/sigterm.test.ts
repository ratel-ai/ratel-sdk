// The end of an agent process: a real process with serve(), a real SIGTERM and a local OTLP receiver.
import { once } from "node:events";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanUp,
  DONE_MS,
  GRACE_MS,
  receiver,
  startAgent,
  until,
} from "../test-support/agent-process.js";
import { serve, startServer } from "./index.js";

const AGENT = fileURLToPath(new URL("../test-support/serve-process.ts", import.meta.url));

afterEach(() => {
  cleanUp();
  vi.unstubAllEnvs();
});

type Env = Record<string, string | undefined>;

async function agent(scenario: string, statuses: (number | null)[] = [], env: Env = {}) {
  const otlp = await receiver(statuses);
  const started = await startAgent({
    entry: [AGENT],
    env: { SCENARIO: scenario, TRACES_URL: otlp.url, ...env },
  });
  return { ...started, otlp };
}

/** One run, then SIGTERM. */
async function runAndStop(scenario: string, env?: Env) {
  const { run, stop, otlp } = await agent(scenario, [], env);
  expect((await run()).status).toBe(200);
  const end = await stop();
  return { ...end, names: otlp.names() };
}

const ENDED = { code: 0, signal: null };

describe("serve on SIGTERM", () => {
  it("sends the spans of the run and ends the process", async () => {
    const { run, stop, otlp } = await agent("");
    expect((await run()).status).toBe(200);
    expect(otlp.names()).toEqual([]);

    const end = await stop();
    expect(end).toMatchObject(ENDED);
    // With no open work there is no wait.
    expect(end.ms).toBeLessThan(900);
    expect(otlp.names()).toEqual(["span.one"]);
  });

  it("waits for an export that already started", async () => {
    const { run, stop, otlp } = await agent("", [503], { TRACES_DELAY_MS: "1" });
    await run();
    await until(() => otlp.requests() === 1);

    // The exporter tries again after its backoff.
    expect(await stop()).toMatchObject(ENDED);
    expect(otlp.names()).toEqual(["span.one"]);
  });

  it("sends the log events and the metrics of the global providers", async () => {
    const { names, ...end } = await runAndStop("logs metrics");
    expect(end).toMatchObject(ENDED);
    expect(names.sort()).toEqual(["log.catalog", "metric.runs", "span.one"]);
  });

  it("finds a global provider of an older OpenTelemetry API", async () => {
    const { names, ...end } = await runAndStop("old-api");
    expect(end).toMatchObject(ENDED);
    expect(names).toEqual(["span.one"]);
  });

  it.each([
    "provider-void",
    "provider-throws",
    "provider-rejects",
  ])("a broken provider (%s) stops neither the other providers nor the end", async (scenario) => {
    const { names, ...end } = await runAndStop(scenario);
    expect(end).toMatchObject(ENDED);
    expect(names).toEqual(["span.one"]);
  });

  it("waits for the work that a run left, for at most a second", async () => {
    const [work, pool] = await Promise.all([runAndStop("late-work"), runAndStop("pool")]);
    expect(work).toMatchObject(ENDED);
    expect(work.names.sort()).toEqual(["span.late-work", "span.one"]);
    expect(pool).toMatchObject(ENDED);
    expect(pool.names).toEqual(["span.one"]);
    expect(pool.ms).toBeGreaterThan(900);
    expect(pool.ms).toBeLessThan(DONE_MS);
  });

  it("drops a run that is not complete, and sends its ended spans", async () => {
    const { run, stop, out, otlp } = await agent("pool");
    await run();
    const held = run("hold").then(
      (res) => res.status,
      () => "no answer",
    );
    await until(() => out().includes("run hold"));

    const end = await stop();
    expect(end).toMatchObject(ENDED);
    expect(end.ms).toBeLessThan(DONE_MS);
    expect(await held).toBe("no answer");
    expect(otlp.names()).toEqual(["span.one", "span.hold"]);
  });

  it("closes the server at the signal, and a second signal changes nothing", async () => {
    // The app handler keeps the process for 1.5 s after the first signal.
    const { run, stop, out, otlp } = await agent("app-handler");
    await run();
    const port = Number(/port (\d+)/.exec(out())?.[1]);
    const ended = stop(3);
    await new Promise((next) => setTimeout(next, 300));
    const [error] = await once(createConnection(port, "127.0.0.1"), "error");
    expect(error.code).toBe("ECONNREFUSED");
    expect(await ended).toMatchObject(ENDED);
    expect(out()).toContain("app handler done");
    expect(otlp.names()).toEqual(["span.one", "span.app-handler"]);
  });

  it("ends a clear time before SIGKILL when the receiver does not answer", async () => {
    const { run, stop } = await agent("", [null, null, null]);
    await run();
    const end = await stop();
    expect(end).toMatchObject(ENDED);
    expect(end.ms).toBeLessThan(GRACE_MS - 300);
  });

  it("ends before SIGKILL when the app has a handler and leaves work open", async () => {
    const { names, ...end } = await runAndStop("app-handler pool");
    expect(end).toMatchObject(ENDED);
    expect(end.out).toContain("app handler done");
    expect(end.ms).toBeLessThan(GRACE_MS);
    expect(names).toContain("span.one");
  });

  it("does not take the handler of the OpenAI Agents SDK for one of the app", async () => {
    const { names, ...end } = await runAndStop("openai pool");
    expect(end).toMatchObject(ENDED);
    expect(end.ms).toBeLessThan(DONE_MS);
    expect(names.sort()).toEqual(["span.one", "span.openai"]);
  });

  it("sends the spans of a private provider when a handler of the app flushes it", async () => {
    const { names, ...end } = await runAndStop("private-provider flush-handler");
    expect(end).toMatchObject(ENDED);
    expect(names).toEqual(["span.one"]);
  });
});

describe("where serve does not end the process", () => {
  it.each([
    ["RATEL_SECRET_NAMES", { RATEL_SECRET_NAMES: undefined }],
    ["RATEL_BASE_URL", { RATEL_BASE_URL: undefined }],
  ])("outside a run container (no %s), an open request of another server completes", async (_, env) => {
    const { child, out } = await agent("product", [], env);
    const port = /product (\d+)/.exec(out())?.[1];
    const order = fetch(`http://127.0.0.1:${port}/`).then((res) => res.text());
    await until(() => out().includes("order started"));
    const ended = once(child, "exit");
    child.kill("SIGTERM");
    expect(await order).toBe("order saved");
    expect(await ended).toEqual([0, null]);
  });

  it("startServer, and serveAgent of an adapter that does not ask for it", async () => {
    const ends = await Promise.all([
      runAndStop("start-server pool"),
      runAndStop("old-adapter pool"),
    ]);
    for (const end of ends) expect(end).toMatchObject({ code: null, signal: "SIGTERM" });
  });

  it("serveAgent ends the process when the adapter asks, with the telemetry of its framework", async () => {
    const { run, stop, otlp } = await agent("adapter pool");
    expect((await run()).status).toBe(200);
    // After each run, before the answer.
    expect(otlp.names().sort()).toEqual(["span.framework", "span.one"]);
    expect(await stop()).toMatchObject(ENDED);
    expect(otlp.names().filter((name) => name === "span.framework")).toHaveLength(2);
  });

  it("a framework that does not answer holds no run", async () => {
    // The first request is the flush of the framework: it never gets an answer.
    const { run } = await agent("adapter private-provider", [null]);
    const start = performance.now();
    expect((await run()).status).toBe(200);
    expect(performance.now() - start).toBeLessThan(4000);
  });

  it("has one handler for all servers of a run container, until the last one closes", async () => {
    const before = process.listenerCount("SIGTERM");
    const options = { port: 0, host: "127.0.0.1" };
    const outside = await serve(() => "ok", options);
    expect(process.listenerCount("SIGTERM")).toBe(before);
    vi.stubEnv("RATEL_SECRET_NAMES", "");
    const plain = await startServer(() => "ok", options);
    expect(process.listenerCount("SIGTERM")).toBe(before);
    const first = await serve(() => "ok", options);
    const second = await serve(() => "ok", options);
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    await first.close();
    await first.close();
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    await second.close();
    await plain.close();
    await outside.close();
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});

describe("a run of an adapter", () => {
  it.each([
    "provider-void",
    "provider-throws",
    "provider-rejects",
  ])("answers with a broken provider (%s)", async (scenario) => {
    const { run, otlp } = await agent(`old-adapter ${scenario}`);
    expect((await run()).status).toBe(200);
    expect(otlp.names()).toEqual(["span.one"]);
  });
});
