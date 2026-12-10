// llama.cpp's `llama-server` on a free loopback port, with its peak memory.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

const START_TIMEOUT_MS = 120_000;
const SAMPLE_MS = 250;

export interface LocalServer {
  url: string;
  /** The highest resident memory seen so far, in bytes. */
  peakMemory(): number;
  close(): Promise<void>;
}

export async function startServer(binary: string, model: string): Promise<LocalServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  // A decision model reads the whole question in one batch, so the batch is as
  // large as the context. One slot: the benchmark asks one question at a time.
  const args = ["-m", model, "--host", "127.0.0.1", "--port", String(port), "--offline"];
  const size = String(CONTEXT_TOKENS);
  const child = spawn(binary, [...args, "-c", size, "-b", size, "-ub", size, "-np", "1"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (chunk) => {
    log = (log + chunk).slice(-4000);
  });
  let exited = false;
  const exit = new Promise<void>((resolve) => {
    const done = () => {
      exited = true;
      resolve();
    };
    child.once("exit", done);
    child.once("error", (error) => {
      log += String(error);
      done();
    });
  });
  let peak = 0;
  const sampler = setInterval(() => {
    peak = Math.max(peak, residentMemory(child.pid));
  }, SAMPLE_MS);
  const close = async () => {
    clearInterval(sampler);
    child.kill();
    await exit;
  };

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (!(await healthy(url))) {
    if (exited || Date.now() > deadline) {
      await close();
      throw new Error(`llama-server did not start with ${model}:\n${log}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { url, peakMemory: () => peak, close };
}

const CONTEXT_TOKENS = 16_384;

async function healthy(url: string): Promise<boolean> {
  return fetch(`${url}/health`).then(
    (r) => r.ok,
    () => false,
  );
}

function residentMemory(pid: number | undefined): number {
  if (pid === undefined) return 0;
  try {
    return (
      Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" })) * 1024
    );
  } catch {
    return 0; // it just exited
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}
