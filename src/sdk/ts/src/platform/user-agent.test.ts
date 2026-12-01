import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePlatformConfig } from "./config.js";
import { SDK_VERSION, sdkUserAgent, withUserAgent } from "./user-agent.js";

const manifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

const servers: Array<{ close(): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A local fake server that records the headers of each request. */
async function fakeServer(): Promise<{ url: string; received: IncomingHttpHeaders[] }> {
  const received: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    received.push(req.headers);
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received };
}

describe("sdkUserAgent", () => {
  it("names the SDK with the version of its package.json and the Node major", () => {
    expect(SDK_VERSION).toBe(manifest.version);
    const major = process.versions.node.split(".")[0];
    expect(sdkUserAgent()).toBe(`ratel-sdk-ts/${manifest.version} node/${major}`);
  });
});

describe("withUserAgent", () => {
  it("sends the product token to the Ratel base URL", async () => {
    const ratel = await fakeServer();
    const fetchImpl = withUserAgent(fetch, `${ratel.url}/api/v1`, "ratel-sdk-ts/1.2.3 node/24");

    await fetchImpl(`${ratel.url}/api/v1/skills`, { headers: { authorization: "Bearer k" } });

    expect(ratel.received[0]["user-agent"]).toBe("ratel-sdk-ts/1.2.3 node/24");
    expect(ratel.received[0].authorization).toBe("Bearer k");
  });

  it("sends no Ratel product token to another host, or outside the base path", async () => {
    const ratel = await fakeServer();
    const storage = await fakeServer();
    const fetchImpl = withUserAgent(fetch, `${ratel.url}/api/v1`, "ratel-sdk-ts/1.2.3 node/24");

    await fetchImpl(`${storage.url}/bucket/object?X-Amz-Signature=x`, { method: "PUT", body: "x" });
    await fetchImpl(`${ratel.url}/api/v1-other/x`);

    expect(storage.received[0]["user-agent"] ?? "").not.toContain("ratel-");
    expect(ratel.received[0]["user-agent"] ?? "").not.toContain("ratel-");
  });

  it("keeps a User-Agent the caller set, and keeps the shape of plain header objects", async () => {
    const seen: Array<RequestInit | undefined> = [];
    const spy = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init);
      return new Response("{}");
    }) as typeof fetch;
    const fetchImpl = withUserAgent(spy, "https://app.ratel.sh/api/v1", "ratel-sdk-ts/1.2.3");

    await fetchImpl("https://app.ratel.sh/api/v1/a", { headers: { "User-Agent": "mine/1" } });
    await fetchImpl("https://app.ratel.sh/api/v1/b", { headers: { accept: "x" } });
    await fetchImpl(new URL("https://app.ratel.sh/api/v1/c"));

    expect(seen[0]?.headers).toEqual({ "User-Agent": "mine/1" });
    expect(seen[1]?.headers).toEqual({ accept: "x", "user-agent": "ratel-sdk-ts/1.2.3" });
    expect(new Headers(seen[2]?.headers).get("user-agent")).toBe("ratel-sdk-ts/1.2.3");
  });
});

describe("resolvePlatformConfig", () => {
  it("sends the SDK User-Agent through the resolved fetch, or the one the caller names", async () => {
    const ratel = await fakeServer();
    const env = { RATEL_BASE_URL: `${ratel.url}/api/v1` };

    await resolvePlatformConfig({}, env).fetch(`${ratel.url}/api/v1/skills`);
    await resolvePlatformConfig({ userAgent: "ratel-cli/9.9.9 node/24" }, env).fetch(
      `${ratel.url}/api/v1/sandbox-runs`,
    );

    expect(ratel.received.map((headers) => headers["user-agent"])).toEqual([
      sdkUserAgent(),
      "ratel-cli/9.9.9 node/24",
    ]);
  });
});
