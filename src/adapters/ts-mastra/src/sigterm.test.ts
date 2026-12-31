// The end of an image: a real process, a real SIGTERM, and a Mastra whose observability sends to a
// local receiver. The observability is a stand-in that buffers as the exporters of Mastra do: it
// works with each supported @mastra/core.
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  receiver,
  startAgent,
} from "../../../sdk/ts/src/test-support/agent-process.js";

afterEach(cleanUp);

const ENTRY = `
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { serve } from ${JSON.stringify(new URL("./serve.ts", import.meta.url).href)};
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const parts = [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "Hello." }, { type: "text-end", id: "t" },
  { type: "finish", finishReason: "stop", usage }];
const model = {
  specificationVersion: "v2", provider: "mock", modelId: "mock", supportedUrls: {},
  async doGenerate() {
    return { content: [{ type: "text", text: "Hello." }], finishReason: "stop", usage, warnings: [] };
  },
  async doStream() {
    return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
  },
};
let buffer = "";
const flush = async () => {
  const body = buffer;
  buffer = "";
  if (body) await fetch(process.env.TRACES_URL, { method: "POST", body });
};
const observability = {
  setMastraContext() {}, setLogger() {}, registerInstance() {}, getInstance() {},
  getDefaultInstance() {}, listInstances: () => new Map(), unregisterInstance: () => true,
  hasInstance: () => false, setConfigSelector() {}, clear() {},
  getSelectedInstance() { buffer = "span.mastra"; }, // each run asks for it to start its trace
  flush, shutdown: flush,
};
const agent = new Agent({ id: "support", name: "support", instructions: "Answer.", model });
const mastra = new Mastra({ agents: { support: agent }, observability });
const { port } = await serve(mastra.getAgent("support"), { port: 0, host: "127.0.0.1" });
setInterval(() => {}, 1000); // an open handle, as a database pool is
console.log("port " + port);
`;

it("sends the trace of the run, and ends the process on SIGTERM", async () => {
  const traces = await receiver();
  const { run, stop } = await startAgent({
    entry: ENTRY,
    cwd: new URL("..", import.meta.url),
    env: { TRACES_URL: traces.url },
  });
  expect((await run()).status).toBe(200);
  // Sent with the answer, not at the end.
  expect(traces.names()).toEqual(["span.mastra"]);
  const end = await stop();
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.ms).toBeLessThan(DONE_MS);
}, 30_000);
