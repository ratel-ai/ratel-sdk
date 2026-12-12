// `startServer` against a stand-in for llama-server: a signal to the example
// must not leave the model running. Run: pnpm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const START_LIMIT_MS = 20_000;
const dir = mkdtempSync(join(tmpdir(), "ratel-llama-"));
after(() => rmSync(dir, { recursive: true }));

// It answers /health, which is all that `startServer` asks of llama-server.
const binary = join(dir, "llama-server");
writeFileSync(
  binary,
  `#!${process.execPath}
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
require("node:http").createServer((_, res) => res.end("ok")).listen(port, "127.0.0.1");
`,
);
chmodSync(binary, 0o755);

const serverModule = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const host = join(dir, "host.mts");
writeFileSync(
  host,
  `import { execFileSync } from "node:child_process";
import { startServer } from ${JSON.stringify(serverModule)};
await startServer(${JSON.stringify(binary)}, "model.gguf");
console.log(execFileSync("pgrep", ["-P", String(process.pid), "-f", "model.gguf"], { encoding: "utf8" }).trim());
setInterval(() => {}, 1000);
`,
);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`${signal} stops llama-server`, { skip: process.platform === "win32" }, async () => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), host], {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: START_LIMIT_MS,
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const pid = await new Promise<number>((resolve, reject) => {
      child.stdout.once("data", (chunk) => resolve(Number(String(chunk))));
      child.once("exit", () => reject(new Error("the example ended before its server started")));
    });
    assert.ok(isRunning(pid));

    child.kill(signal);
    await exited;

    const stopped = await gone(pid);
    if (!stopped) process.kill(pid, "SIGKILL");
    assert.ok(stopped, "llama-server is still running");
  });
}

/** Whether `pid` ends: the system needs a moment to remove a killed process. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (!isRunning(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
