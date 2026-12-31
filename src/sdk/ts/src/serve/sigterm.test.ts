// The end of an agent process: a real process with serve(), a real SIGTERM and a local OTLP receiver.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { serve, startServer } from "./index.js";

const AGENT = fileURLToPath(new URL("../test-support/serve-process.ts", import.meta.url));
const SOURCES = new URL("../test-support/ts-source.mjs", import.meta.url).href;
/** The time between SIGTERM and SIGKILL in a Ratel container. */
const GRACE_MS = 5000;
/** Less than the time limit of serve(): the process ended because its work was done. */
const DONE_MS = 3500;

const open: { server?: Server; child?: ChildProcess }[] = [];
afterEach(() => {
  for (const { server, child } of open.splice(0)) {
    child?.kill("SIGKILL");
    server?.closeAllConnections();
    server?.close();
  }
});

/** An OTLP receiver. `statuses` are its first answers, then 200. `null` never answers. */
async function receiver(statuses: (number | null)[] = []) {
  const accepted: string[] = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests += 1;
    const status = statuses.length > 0 ? statuses.shift() : 200;
    if (status === null) return;
    // Protobuf keeps a string as it is, so a span name is readable in the body.
    if (status === 200)
      accepted.push(
        ...(Buffer.concat(chunks)
          .toString("latin1")
          .match(/span\.[a-z-]+/g) ?? []),
      );
    res.writeHead(status ?? 200).end();
  });
  open.push({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traces`;
  return { url, accepted, requests: () => requests };
}

async function agent(scenario: string, tracesUrl: string, delay?: number) {
  const args = ["--import", SOURCES, AGENT, scenario, tracesUrl, ...(delay ? [`${delay}`] : [])];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "inherit"] });
  open.push({ child });
  let out = "";
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const listening = /port (\d+)/.exec(out);
      if (listening) resolve(listening[1]);
    });
    child.once("exit", () => reject(new Error("the agent did not start")));
  });
  const run = (runId: string) =>
    fetch(`http://127.0.0.1:${port}/ratel/run`, {
      method: "POST",
      body: JSON.stringify({ v: 1, runId, input: "hi", params: {}, tools: {}, fixtures: [] }),
    });
  const stop = async () => {
    const start = performance.now();
    child.kill("SIGTERM");
    const [code, signal] = await once(child, "exit");
    return { code, signal, ms: performance.now() - start, out };
  };
  return { run, stop, out: () => out };
}

async function until(done: () => boolean) {
  while (!done()) await new Promise((next) => setTimeout(next, 10));
}

describe("serve on SIGTERM", () => {
  it("sends the spans of the run and ends the process", async () => {
    const otlp = await receiver();
    const { run, stop } = await agent("agent", otlp.url);
    expect((await run("one")).status).toBe(200);
    expect(otlp.accepted).toEqual([]);

    const end = await stop();
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.ms).toBeLessThan(DONE_MS);
    expect(otlp.accepted).toEqual(["span.one"]);
  });

  it("waits for an export that already started", async () => {
    const otlp = await receiver([503]);
    const { run, stop } = await agent("agent", otlp.url, 1);
    await run("one");
    await until(() => otlp.requests() === 1);

    // The exporter tries again after its backoff.
    expect(await stop()).toMatchObject({ code: 0 });
    expect(otlp.accepted).toEqual(["span.one"]);
  });

  it("drops a run that is not complete, and sends its ended spans", async () => {
    const otlp = await receiver();
    const { run, stop, out } = await agent("agent", otlp.url);
    await run("one");
    const held = run("hold").then(
      (res) => res.status,
      () => "no answer",
    );
    await until(() => out().includes("run hold"));

    const end = await stop();
    expect(end).toMatchObject({ code: 0 });
    expect(end.ms).toBeLessThan(DONE_MS);
    expect(await held).toBe("no answer");
    expect(otlp.accepted).toEqual(["span.one", "span.hold"]);
  });

  it("ends before SIGKILL when the receiver does not answer", async () => {
    const otlp = await receiver([null, null, null]);
    const { run, stop } = await agent("agent", otlp.url);
    await run("one");
    const end = await stop();
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.ms).toBeLessThan(GRACE_MS);
  });

  it("lets the handler of the app run to its end, and sends the spans of both", async () => {
    const otlp = await receiver();
    const { run, stop } = await agent("app-handler", otlp.url);
    await run("one");
    const end = await stop();
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.out).toContain("app handler done");
    expect(otlp.accepted).toEqual(["span.one", "span.app-handler"]);
  });

  it("ends before SIGKILL when the app has a handler and leaves work open", async () => {
    const otlp = await receiver();
    const { run, stop } = await agent("app-handler-open", otlp.url);
    await run("one");
    const end = await stop();
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.out).toContain("app handler done");
    expect(end.ms).toBeLessThan(GRACE_MS);
    expect(otlp.accepted).toContain("span.one");
  });

  it("startServer adds no handler", async () => {
    const otlp = await receiver();
    const { run, stop } = await agent("start-server", otlp.url);
    expect((await run("one")).status).toBe(200);
    expect(await stop()).toMatchObject({ code: null, signal: "SIGTERM" });
  });

  it("has one handler for all servers of the process, until the last one closes", async () => {
    const before = process.listenerCount("SIGTERM");
    const options = { port: 0, host: "127.0.0.1" };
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
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });
});
