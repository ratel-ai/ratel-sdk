// The end of an image: a real process, a real SIGTERM, and a global tracer provider that sends to a
// local receiver.
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  OTEL,
  receiver,
  startAgent,
} from "../../../sdk/ts/src/test-support/agent-process.js";

afterEach(cleanUp);

const ENTRY = `
import { tracer } from ${JSON.stringify(OTEL)};
import { serve } from ${JSON.stringify(new URL("./serve.ts", import.meta.url).href)};
const agent = async () => {
  tracer.startSpan("span.run").end();
  setTimeout(() => tracer.startSpan("span.after-answer").end(), 200);
  return "Hello.";
};
const { port } = await serve(agent, { port: 0, host: "127.0.0.1" });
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
  const end = await stop();
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.ms).toBeLessThan(DONE_MS);
  expect(traces.names()).toEqual(["span.run", "span.after-answer"]);
}, 30_000);
