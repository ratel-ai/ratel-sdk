// What counts as this computer, for the key and for the proxy. The Rust and
// Python tests read the same address list.

import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ratelJevPlugin, ratelOpenAIDecisionPlugin } from "./index.js";

const addresses = JSON.parse(
  readFileSync(new URL("../../test-data/addresses.json", import.meta.url), "utf8"),
) as { thisComputer: string[]; otherComputers: string[] };

/** Counts its connections, answers 500 and closes. */
class CountingServer {
  connections = 0;
  private server!: Server;

  async start(): Promise<number> {
    this.server = createServer((socket) => {
      this.connections++;
      socket.on("error", () => {});
      socket.once("data", () =>
        socket.end("HTTP/1.1 500 no\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"),
      );
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const PROXY_VARIABLES = ["ALL_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];
const server = new CountingServer();
const proxy = new CountingServer();
const saved = new Map<string, string | undefined>();
let port = 0;

function setEnv(name: string, value: string | undefined): void {
  if (!saved.has(name)) saved.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(async () => {
  port = await server.start();
  const proxyPort = await proxy.start();
  for (const name of PROXY_VARIABLES) {
    setEnv(name, undefined);
    setEnv(name.toLowerCase(), undefined);
  }
  setEnv("ALL_PROXY", `http://127.0.0.1:${proxyPort}`);
});

afterAll(async () => {
  for (const [name, value] of saved) setEnv(name, value);
  await server.stop();
  await proxy.stop();
});

describe.each([
  ["ratelJevPlugin", ratelJevPlugin, "TYPESAFE_API_KEY"],
  ["ratelOpenAIDecisionPlugin", ratelOpenAIDecisionPlugin, "OPENAI_API_KEY"],
] as const)("%s", (_name, plugin, keyEnv) => {
  beforeEach(() => {
    setEnv(keyEnv, undefined);
    server.connections = 0;
    proxy.connections = 0;
  });

  /** The error code of one ranking at `host`. */
  const codeAt = async (host: string, apiKeyEnv?: string): Promise<string | undefined> => {
    const candidates = ["a", "b"].map((id) => ({ id, text: id, kind: "tool" as const }));
    const { rerank } = plugin({ url: `http://${host}:${port}`, apiKeyEnv });
    return Promise.resolve(rerank("q", candidates, 2)).then(
      () => undefined,
      (error: { code?: string }) => error.code,
    );
  };

  it("asks this computer with no key and no proxy", async () => {
    for (const host of addresses.thisComputer) {
      // "Unreachable": the test server listens on 127.0.0.1 only.
      expect(["Http", "Unreachable"], host).toContain(await codeAt(host));
      expect(proxy.connections, host).toBe(0);
    }
    expect(server.connections).toBeGreaterThan(0);
  });

  it("needs a key for another computer, before any request", async () => {
    for (const host of addresses.otherComputers) {
      for (const key of [undefined, ""]) {
        setEnv(keyEnv, key);
        expect(await codeAt(host), host).toBe("Config");
      }
    }
    expect(proxy.connections + server.connections).toBe(0);
  });

  it("asks another computer through the proxy when the key is set", async () => {
    setEnv(keyEnv, "k");
    for (const [i, host] of addresses.otherComputers.entries()) {
      expect(await codeAt(host), host).not.toBe("Config");
      expect(proxy.connections, host).toBe(i + 1);
    }
    expect(server.connections).toBe(0);
  });

  it("needs a key that is named, also for this computer", async () => {
    expect(await codeAt("127.0.0.1", "RATEL_RANKERS_TS_UNSET_KEY")).toBe("Config");
    expect(server.connections).toBe(0);
  });
});
