// The end of an image: a real process, a real SIGTERM, and the trace exporter of the OpenAI Agents
// SDK, which sends to a local receiver.
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  receiver,
  startAgent,
} from "../../../sdk/ts/src/test-support/agent-process.js";

afterEach(cleanUp);

const ENTRY = `
import { Agent, BatchTraceProcessor, OpenAITracingExporter, setTraceProcessors, Usage } from "@openai/agents";
import { serve } from ${JSON.stringify(new URL("./serve.ts", import.meta.url).href)};
const exporter = new OpenAITracingExporter({ endpoint: process.env.TRACES_URL, apiKey: "test" });
setTraceProcessors([new BatchTraceProcessor(exporter)]);
const model = {
  async getResponse() {
    const content = [{ type: "output_text", text: "Hello." }];
    return { usage: new Usage(), output: [{ type: "message", role: "assistant", status: "completed", content }] };
  },
};
const pool = setInterval(() => {}, 1000); // an open handle, as a database pool is
if (process.env.APP_HANDLER) {
  process.once("SIGTERM", async () => {
    await new Promise((done) => setTimeout(done, 1500));
    clearInterval(pool);
    console.log("app handler done");
  });
}
const { port } = await serve(new Agent({ name: "support", model }), { port: 0, host: "127.0.0.1" });
console.log("port " + port);
`;

async function runAndStop(env: Record<string, string>) {
  const traces = await receiver();
  const { run, stop } = await startAgent({
    entry: ENTRY,
    cwd: new URL("..", import.meta.url),
    env: {
      TRACES_URL: traces.url,
      OPENAI_AGENTS_DISABLE_TRACING: "0",
      NODE_ENV: "production",
      ...env,
    },
  });
  expect((await run()).status).toBe(200);
  const end = await stop();
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.ms).toBeLessThan(DONE_MS);
  expect(traces.text()).toContain('"object":"trace"');
  return end;
}

it("sends the trace of the run, and ends the process on SIGTERM", async () => {
  await runAndStop({});
}, 30_000);

it("lets the handler of the app run to its end", async () => {
  expect((await runAndStop({ APP_HANDLER: "1" })).out).toContain("app handler done");
}, 30_000);
