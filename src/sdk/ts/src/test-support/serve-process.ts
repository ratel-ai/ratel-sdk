/**
 * Test-only: an agent process as the entry point of an image. `node serve-process.ts <scenario>`
 * prints the port. The run `hold` never answers, and each run ends one span named `span.<runId>`.
 * The interval is an open handle, as a database pool is: the process never ends by itself. The
 * scenario `app-handler` has none.
 */
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { type ServeHandle, serve, startServer } from "../serve/index.js";

const [scenario, tracesUrl, delay = "60000"] = process.argv.slice(2);

const provider = new BasicTracerProvider({
  spanProcessors: [
    new BatchSpanProcessor(new OTLPTraceExporter({ url: tracesUrl }), {
      scheduledDelayMillis: Number(delay),
    }),
  ],
});
trace.setGlobalTracerProvider(provider);
const tracer = trace.getTracer("agent");

let handle: ServeHandle | undefined;
if (scenario.startsWith("app-handler")) {
  // The handler of an app: it closes what serve() closes too, does slow work and ends one span.
  process.once("SIGTERM", async () => {
    await handle?.close();
    await new Promise((done) => setTimeout(done, 300));
    tracer.startSpan("span.app-handler").end();
    console.log("app handler done");
  });
}
if (scenario !== "app-handler") setInterval(() => {}, 1000);

const start = scenario === "start-server" ? startServer : serve;
handle = await start(
  async ({ runId }) => {
    tracer.startSpan(`span.${runId}`).end();
    console.log(`run ${runId}`);
    if (runId === "hold") await new Promise(() => {});
    return "done";
  },
  { port: 0, host: "127.0.0.1" },
);
console.log(`port ${handle.port}`);
