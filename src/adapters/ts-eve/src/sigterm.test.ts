// The end of an eve image: the real entry process, a stand-in for `eve start`, and a real SIGTERM.
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  receiver,
  startAgent,
  until,
} from "../../../sdk/ts/src/test-support/agent-process.js";

// Answers the health check, and sends its spans 300 ms after SIGTERM. With NOT_READY it never answers.
const EVE = `
import { createServer } from "node:http";
const port = process.argv[process.argv.indexOf("--port") + 1];
const health = JSON.stringify({ ok: true, status: "ready", workflowId: "w" });
if (!process.env.NOT_READY)
  createServer((_, res) => res.setHeader("content-type", "application/json").end(health)).listen(port, "127.0.0.1");
else setInterval(() => {}, 1000);
process.on("SIGTERM", async () => {
  await new Promise((done) => setTimeout(done, 300));
  await fetch(process.env.TRACES_URL, { method: "POST", body: "span.eve" });
  process.exit(0);
});
console.log("eve pid " + process.pid);
`;

// OLD_SDK: as with an SDK whose serve() has no SIGTERM handler.
const ENTRY = `
import { serve } from ${JSON.stringify(new URL("./serve-eve.ts", import.meta.url).href)};
if (process.env.NOT_READY) console.log("port 0");
if (process.env.OLD_SDK) process.prependListener = () => process;
const { port } = await serve({ command: [process.execPath, process.env.EVE], port: 0, host: "127.0.0.1" });
if (!process.env.OLD_SDK) setInterval(() => {}, 1000); // an open handle, as a database pool is
console.log("port " + port);
`;

let dir: string | undefined;
let out = () => "";
const evePid = () => Number(/eve pid (\d+)/.exec(out())?.[1]);
const eveRuns = () => {
  try {
    return process.kill(evePid(), 0);
  } catch {
    return false;
  }
};

afterEach(() => {
  cleanUp();
  if (eveRuns()) process.kill(evePid(), "SIGKILL");
  if (dir) rmSync(dir, { recursive: true });
});

async function start(env: Record<string, string | undefined> = {}) {
  dir = mkdtempSync(join(tmpdir(), "ratel-eve-"));
  const eve = join(dir, "eve.mjs");
  writeFileSync(eve, EVE);
  const traces = await receiver();
  const agent = await startAgent({
    entry: ENTRY,
    cwd: new URL("..", import.meta.url),
    env: { TRACES_URL: traces.url, EVE: eve, ...env },
  });
  out = agent.out;
  await until(() => out().includes("eve pid"));
  return { ...agent, traces };
}

it.each([
  ["", {}],
  [", also with an SDK that has no SIGTERM handler", { OLD_SDK: "1" }],
])(
  "ends after eve sent its spans on SIGTERM%s",
  async (_, env) => {
    const { stop, traces } = await start(env);
    const end = await stop();
    // In a container, eve ends with this process: it must be gone already.
    expect(eveRuns()).toBe(false);
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.ms).toBeLessThan(DONE_MS);
    expect(traces.names()).toEqual(["span.eve"]);
  },
  30_000,
);

it.each([
  ["SIGTERM before the server of the runs is there", "SIGTERM", { NOT_READY: "1" }],
  ["SIGTERM outside a run container", "SIGTERM", { RATEL_SECRET_NAMES: undefined }],
  ["SIGINT", "SIGINT", {}],
] as const)(
  "ends at once on %s",
  async (_, signal, env) => {
    const { child } = await start(env);
    child.kill(signal);
    expect(await once(child, "exit")).toEqual([0, null]);
  },
  30_000,
);
