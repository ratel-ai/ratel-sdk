// The end of an eve image: the real entry process, a stand-in for `eve start`, and a real SIGTERM.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const SERVE = new URL("./serve-eve.ts", import.meta.url).href;
const SDK_SOURCES = fileURLToPath(
  new URL("../../../sdk/ts/src/test-support/ts-source.mjs", import.meta.url),
);

// Answers the health check, and takes 300 ms to send its spans after SIGTERM.
const EVE = `
import { createServer } from "node:http";
const port = process.argv[process.argv.indexOf("--port") + 1];
createServer((_, res) => res.setHeader("content-type", "application/json").end('{"ok":true,"status":"ready","workflowId":"w"}')).listen(port, "127.0.0.1");
process.on("SIGTERM", () => setTimeout(() => { console.log("eve sent its spans"); process.exit(0); }, 300));
console.log("eve pid " + process.pid);
`;

let child: ChildProcess | undefined;
let dir: string | undefined;
let out = "";
const evePid = () => Number(/eve pid (\d+)/.exec(out)?.[1]);

afterEach(() => {
  child?.kill("SIGKILL");
  try {
    process.kill(evePid(), "SIGKILL");
  } catch {} // It ended with its parent.
  if (dir) rmSync(dir, { recursive: true });
}, 30_000);

it("ends after eve sent its spans on SIGTERM", async () => {
  dir = mkdtempSync(join(tmpdir(), "ratel-eve-"));
  const eve = join(dir, "eve.mjs");
  writeFileSync(eve, EVE);
  const command = JSON.stringify([process.execPath, eve]);
  const entry = `
    const { serve } = await import(${JSON.stringify(SERVE)});
    await serve({ command: ${command}, port: 0, host: "127.0.0.1" });
    setInterval(() => {}, 1000); // an open handle, as a database pool is
    console.log("ready");`;
  const args = ["--import", SDK_SOURCES, "--input-type=module", "-e", entry];
  child = spawn(process.execPath, args, {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout?.on("data", (chunk) => {
    out += chunk;
  });
  while (!out.includes("ready")) {
    if (child.exitCode !== null) throw new Error(`the entry stopped: ${out}`);
    await new Promise((next) => setTimeout(next, 20));
  }

  const start = performance.now();
  child.kill("SIGTERM");
  const closed = once(child, "close");
  const [code] = await once(child, "exit");
  // In a container, eve ends with this process: it must be gone already.
  expect(() => process.kill(evePid(), 0)).toThrow("ESRCH");
  await closed;
  expect(out).toContain("eve sent its spans");
  expect(code).toBe(0);
  expect(performance.now() - start).toBeLessThan(3500);
}, 30_000);
