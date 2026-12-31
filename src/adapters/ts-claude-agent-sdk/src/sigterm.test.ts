// The end of an image: a real process, a real SIGTERM, and a stand-in for the Claude Code binary. As
// the real one, it sends its own trace before it ends. The app has a global tracer provider.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  OTEL,
  receiver,
  startAgent,
} from "../../../sdk/ts/src/test-support/agent-process.js";

let dir: string | undefined;
afterEach(() => {
  cleanUp();
  if (dir) rmSync(dir, { recursive: true });
});

const CLAUDE = `
import { createInterface } from "node:readline";
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { type, request_id } = JSON.parse(line);
  if (type === "control_request")
    write({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
  if (type !== "user") continue;
  process.stderr.write("model call");
  await fetch(process.env.TRACES_URL, { method: "POST", body: "span.claude" });
  write({ type: "result", subtype: "success", is_error: false, result: "Hello.", session_id: "s",
    usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 });
}
`;

const ENTRY = `
import { tracer } from ${JSON.stringify(OTEL)};
import { serve } from ${JSON.stringify(new URL("./serve.ts", import.meta.url).href)};
const options = {
  pathToClaudeCodeExecutable: process.env.CLAUDE,
  stderr: () => tracer.startSpan("span.app").end(),
};
const { port } = await serve(options, { agent: "support", port: 0, host: "127.0.0.1" });
setInterval(() => {}, 1000); // an open handle, as a database pool is
console.log("port " + port);
`;

it("sends the trace of the run, and ends the process on SIGTERM", async () => {
  dir = mkdtempSync(join(tmpdir(), "ratel-claude-"));
  const claude = join(dir, "claude.mjs");
  writeFileSync(claude, CLAUDE);
  const traces = await receiver();
  const { run, stop } = await startAgent({
    entry: ENTRY,
    cwd: new URL("..", import.meta.url),
    env: { TRACES_URL: traces.url, CLAUDE: claude },
  });
  const answer = await run();
  expect(await answer.json()).toMatchObject({ output: "Hello." });
  const end = await stop();
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.ms).toBeLessThan(DONE_MS);
  expect(traces.names().sort()).toEqual(["span.app", "span.claude"]);
}, 30_000);
