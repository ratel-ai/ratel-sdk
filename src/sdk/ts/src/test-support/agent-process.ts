/**
 * Test-only: start the entry point of an agent image as a real process, stop it with SIGTERM as
 * Ratel does, and see what a local receiver got. The adapters use it too: each adapter has a test
 * that its trace arrives.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/** The time between SIGTERM and SIGKILL in a Ratel container. */
export const GRACE_MS = 5000;
/** Less than the time limit of serve(): the process ended because its work was done. */
export const DONE_MS = 3500;
/** `import` this in an entry for a `tracer` of a global provider that sends to `$TRACES_URL`. */
export const OTEL = new URL("./otel.ts", import.meta.url).href;

const SOURCES = new URL("./ts-source.mjs", import.meta.url).href;
const servers: Server[] = [];
const children: ChildProcess[] = [];

/** For `afterEach`: end what a test left. */
export function cleanUp(): void {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
}

/** A telemetry receiver. `statuses` are its first answers, then 200. `null` never answers. */
export async function receiver(statuses: (number | null)[] = []) {
  let accepted = "";
  let requests = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    // LangSmith asks for the settings of the server first.
    if (req.method === "GET") return void res.writeHead(200).end("{}");
    requests += 1;
    const status = statuses.length > 0 ? statuses.shift() : 200;
    if (status === null) return;
    // Protobuf keeps a string as it is, so a name is readable in the body.
    if (status === 200) accepted += Buffer.concat(chunks).toString("latin1");
    res.writeHead(status ?? 200).end();
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    url: `${origin}/v1/traces`,
    /** All that the receiver accepted. */
    text: () => accepted,
    /** The names `span.*`, `log.*` and `metric.*` that it accepted. */
    names: () => accepted.match(/(span|log|metric)\.[a-z-]+/g) ?? [],
    requests: () => requests,
  };
}

/** What starts an agent process. */
export interface AgentProcess {
  /** The code of the entry point, or a file and its arguments. It prints `port <n>`. */
  entry: string | [file: string, ...args: string[]];
  /** The folder whose packages the entry imports. */
  cwd?: URL;
  /** More variables. The process has those of a run container; `undefined` takes one out. */
  env?: Record<string, string | undefined>;
}

/** Start an agent process and wait until its server listens. */
export async function startAgent({ entry, cwd, env }: AgentProcess) {
  const args = typeof entry === "string" ? ["--input-type=module", "-e", entry] : entry;
  const child = spawn(process.execPath, ["--import", SOURCES, ...args], {
    cwd: cwd && fileURLToPath(cwd),
    env: {
      ...process.env,
      RATEL_SECRET_NAMES: "",
      RATEL_BASE_URL: "http://127.0.0.1:9/api/v1",
      ...env,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  await until(() => {
    if (child.exitCode !== null) throw new Error(`the agent did not start: ${out}`);
    return /port \d+\n/.test(out);
  });
  const port = /port (\d+)/.exec(out)?.[1];
  return {
    child,
    out: () => out,
    run: (runId = "one") =>
      fetch(`http://127.0.0.1:${port}/ratel/run`, {
        method: "POST",
        body: JSON.stringify({ v: 1, runId, input: "hi", params: {}, tools: {}, fixtures: [] }),
      }),
    /** Send SIGTERM, `signals` times, and wait for the end. */
    stop: async (signals = 1) => {
      const start = performance.now();
      for (let sent = 0; sent < signals; sent++) {
        if (sent > 0) await new Promise((next) => setTimeout(next, 50));
        child.kill("SIGTERM");
      }
      const [code, signal] = await once(child, "exit");
      return { code, signal, ms: performance.now() - start, out };
    },
  };
}

/** Wait for a condition. */
export async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((next) => setTimeout(next, 10));
}
