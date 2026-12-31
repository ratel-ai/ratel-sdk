// The end of an image: a real process with serve(agent) and a real SIGTERM. The OpenAI Agents SDK has
// a SIGTERM handler too, and the interval is an open handle, as a database pool is.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const SERVE = new URL("./serve.ts", import.meta.url).href;
const SOURCES = new URL("../../../sdk/ts/src/test-support/ts-source.mjs", import.meta.url).href;

let child: ChildProcess | undefined;
afterEach(() => {
  child?.kill("SIGKILL");
});

async function stop(appHandler: string) {
  const entry = `
    const { Agent } = await import("@openai/agents");
    const { serve } = await import(${JSON.stringify(SERVE)});
    ${appHandler}
    await serve(new Agent({ name: "support" }), { port: 0, host: "127.0.0.1" });
    const pool = setInterval(() => {}, 1000);
    console.log("ready");`;
  const args = ["--import", SOURCES, "--input-type=module", "-e", entry];
  const running = spawn(process.execPath, args, {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: ["ignore", "pipe", "inherit"],
  });
  child = running;
  let out = "";
  running.stdout.on("data", (chunk) => {
    out += chunk;
  });
  await once(running.stdout, "data");
  const start = performance.now();
  running.kill("SIGTERM");
  const [code] = await once(running, "close");
  return { code, out, ms: performance.now() - start };
}

it("ends the process on SIGTERM, with no wait for the handler of the framework", async () => {
  const end = await stop("");
  expect(end.code).toBe(0);
  expect(end.ms).toBeLessThan(3500);
}, 30_000);

it("lets the handler of the app run to its end", async () => {
  const end = await stop(`process.once("SIGTERM", async () => {
    await new Promise((done) => setTimeout(done, 300));
    clearInterval(pool);
    console.log("app handler done");
  });`);
  expect(end.code).toBe(0);
  expect(end.out).toContain("app handler done");
  expect(end.ms).toBeLessThan(3500);
}, 30_000);
