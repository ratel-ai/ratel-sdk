/**
 * Test-only: the entry point of an agent image on the core `serve`. `$SCENARIO` selects what the
 * app has. Each run ends one span named `span.<runId>`, and the run `hold` never answers.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { type ServeHandle, serve, startServer } from "../serve/index.js";
import { serveAgent } from "../tools/agent.js";
import { flush, tracer } from "./otel.js";

const scenario = process.env.SCENARIO ?? "";
const has = (name: string) => scenario.split(" ").includes(name);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const send = (name: string) =>
  fetch(`${process.env.TRACES_URL}`, { method: "POST", body: name }).then(() => undefined);

// An open handle, as a database pool is: the process never ends by itself.
if (has("pool")) setInterval(() => {}, 1000);

if (has("logs")) {
  const exporter = new OTLPLogExporter({ url: process.env.TRACES_URL });
  const processor = new BatchLogRecordProcessor({ exporter, scheduledDelayMillis: 60_000 });
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [processor] }));
}
if (has("metrics")) {
  // The part of a meter provider that ends it: its last export leaves at shutdown.
  const noop = metrics.getMeterProvider();
  metrics.setGlobalMeterProvider(
    Object.assign(Object.create(noop), { shutdown: () => send("metric.runs") }),
  );
}
// A logger provider that breaks the contract of the SDK, as dd-trace does with its logs on.
const broken: Record<string, () => unknown> = {
  "provider-void": () => undefined,
  "provider-throws": () => {
    throw new Error("broken provider");
  },
  "provider-rejects": () => Promise.reject(new Error("broken provider")),
};
for (const [name, end] of Object.entries(broken)) {
  if (!has(name)) continue;
  const provider = { getLogger: () => ({ emit() {} }), forceFlush: end, shutdown: end };
  logs.setGlobalLoggerProvider(provider as never);
}
if (has("openai")) {
  // The global trace provider of the OpenAI Agents SDK, and its handler that exits when alone.
  const provider = { shutdown: () => sleep(200).then(() => send("span.openai")) };
  (globalThis as Record<symbol, unknown>)[Symbol.for("openai.agents.core.traceProvider")] =
    provider;
  process.on("SIGTERM", () => {});
}

let handle: ServeHandle | undefined;
if (has("app-handler")) {
  // The handler of an app: it closes what serve() closes too, does slow work and ends one span.
  process.once("SIGTERM", async () => {
    await handle?.close();
    await sleep(1500);
    tracer.startSpan("span.app-handler").end();
    console.log("app handler done");
  });
}
if (has("flush-handler")) process.once("SIGTERM", () => void flush());
if (has("product")) {
  // The server of the customer's product in the same process: it closes when its requests are done.
  const product = createServer(async (_, res) => {
    console.log("order started");
    await sleep(4500);
    res.end("order saved");
  }).listen(0, "127.0.0.1", () =>
    console.log(`product ${(product.address() as AddressInfo).port}`),
  );
  process.once("SIGTERM", () => {
    product.close();
    void handle?.close();
  });
}

const run = async ({ runId }: { runId: string }) => {
  tracer.startSpan(`span.${runId}`).end();
  if (has("logs")) logs.getLogger("agent").emit({ body: "log.catalog" });
  if (has("late-work")) void sleep(500).then(() => send("span.late-work"));
  console.log(`run ${runId}`);
  if (runId === "hold") await new Promise(() => {});
  return "done";
};
const options = { port: 0, host: "127.0.0.1" };
if (has("start-server")) handle = await startServer(run, options);
else if (has("old-adapter")) handle = await serveAgent(run, options);
else if (has("adapter")) {
  const framework = { flush: () => send("span.framework") };
  handle = await serveAgent(run, { ...options, framework });
} else handle = await serve(run, options);
console.log(`port ${handle.port}`);
