import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAgentConfigResponse } from "./agent-config.js";
import { RatelPlatformClient } from "./client.js";
import { PlatformError } from "./errors.js";
import { MockPlatform } from "./testing/mock-platform.js";
import type { AgentConfigResponse } from "./types.js";

const BASE_URL = "https://mock.test/api/v1";

const vectors = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../protocol/agent-config/v1/conformance/agent-config-vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { responses: { name: string; body: AgentConfigResponse }[] };

const FULL = vectors.responses.find((v) => v.name === "one prompt and one model")
  ?.body as AgentConfigResponse;
const ETAG = `"${FULL.configVersion}"`;

/** A client whose fetch answers with `respond` and records each request. */
function clientWith(respond: (init: RequestInit | undefined) => Response): {
  client: RatelPlatformClient;
  requests: { url: string; headers: Headers }[];
} {
  const requests: { url: string; headers: Headers }[] = [];
  const client = new RatelPlatformClient({
    apiKey: "rtl_test_key",
    baseUrl: BASE_URL,
    fetch: async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return respond(init);
    },
  });
  return { client, requests };
}

describe("parseAgentConfigResponse", () => {
  it.each(vectors.responses)("reads the $name vector as it is", ({ body }) => {
    expect(parseAgentConfigResponse(body)).toEqual(body);
  });

  it("drops the fields it does not know, on the body and on each item", () => {
    const body = {
      ...FULL,
      later: true,
      prompts: FULL.prompts.map((p) => ({ ...p, tags: ["x"] })),
      models: FULL.models.map((m) => ({ ...m, region: "eu" })),
    };
    expect(parseAgentConfigResponse(body)).toEqual(FULL);
  });

  it.each([
    ["a body that is not an object", null],
    ["no prompts", { configVersion: FULL.configVersion, models: [] }],
    ["no configVersion", { prompts: [], models: [] }],
    ["a prompt without text", { ...FULL, prompts: [{ ...FULL.prompts[0], text: 3 }] }],
    ["a prompt at version 0", { ...FULL, prompts: [{ ...FULL.prompts[0], version: 0 }] }],
    ["a prompt at version 1.5", { ...FULL, prompts: [{ ...FULL.prompts[0], version: 1.5 }] }],
    [
      "variables that are not strings",
      { ...FULL, prompts: [{ ...FULL.prompts[0], variables: [1] }] },
    ],
    ["a model with an empty name", { ...FULL, models: [{ ...FULL.models[0], name: "" }] }],
    ["a model without provider", { ...FULL, models: [{ ...FULL.models[0], provider: undefined }] }],
    ["an object setting", { ...FULL, models: [{ ...FULL.models[0], settings: { stop: ["x"] } }] }],
    ["settings that are a list", { ...FULL, models: [{ ...FULL.models[0], settings: [] }] }],
  ])("refuses %s", (_label, body) => {
    expect(() => parseAgentConfigResponse(body)).toThrow(TypeError);
  });
});

describe("AgentConfigClient", () => {
  it("GETs /agent-config with the key and answers 200 with the ETag and the body", async () => {
    const { client, requests } = clientWith(() =>
      Response.json(
        { ...FULL, later: 1 },
        { headers: { etag: ETAG, "cache-control": "no-cache" } },
      ),
    );

    await expect(client.agentConfig.get()).resolves.toEqual({
      status: 200,
      etag: ETAG,
      body: FULL,
    });
    expect(requests[0]?.url).toBe(`${BASE_URL}/agent-config`);
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer rtl_test_key");
    expect(requests[0]?.headers.has("if-none-match")).toBe(false);
  });

  it("sends If-None-Match and answers 304 when nothing changed", async () => {
    const { client, requests } = clientWith(
      () => new Response(null, { status: 304, headers: { etag: ETAG } }),
    );

    await expect(client.agentConfig.get({ ifNoneMatch: ETAG })).resolves.toEqual({ status: 304 });
    expect(requests[0]?.headers.get("if-none-match")).toBe(ETAG);
  });

  it("answers a 200 without an ETag with a null etag", async () => {
    const { client } = clientWith(() => Response.json(FULL));
    await expect(client.agentConfig.get()).resolves.toMatchObject({ status: 200, etag: null });
  });

  it.each([
    [404, "not_found"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [503, "unavailable"],
    [500, "server_error"],
  ] as const)("throws a PlatformError on %i", async (status, code) => {
    const { client } = clientWith(() =>
      Response.json({ error: { code: "x", message: "refused" } }, { status }),
    );
    const error = await client.agentConfig.get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformError);
    expect(error).toMatchObject({ status, code });
  });

  it("throws a server_error PlatformError on a body it cannot read", async () => {
    const { client } = clientWith(() =>
      Response.json({ configVersion: FULL.configVersion, prompts: "no", models: [] }),
    );
    const error = await client.agentConfig.get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformError);
    expect(error).toMatchObject({ status: 200, code: "server_error" });
    expect((error as Error).message).toMatch(/agent config/);
  });

  it("throws a server_error PlatformError on a 200 that is not JSON", async () => {
    const { client } = clientWith(() => new Response("<html>", { status: 200 }));
    await expect(client.agentConfig.get()).rejects.toMatchObject({ code: "server_error" });
  });
});

describe("MockPlatform GET /agent-config", () => {
  function sdk(mock: MockPlatform): RatelPlatformClient {
    return new RatelPlatformClient({ apiKey: mock.apiKey, baseUrl: BASE_URL, fetch: mock.fetch });
  }

  it("serves an empty config with the hash of no revisions", async () => {
    const result = await sdk(new MockPlatform()).agentConfig.get();
    expect(result).toEqual({
      status: 200,
      etag: `"${vectors.responses[0]?.body.configVersion}"`,
      body: vectors.responses[0]?.body,
    });
  });

  it("serves the seeded prompts and models, and 304 for the same ETag", async () => {
    const mock = new MockPlatform();
    mock.seedPrompt({ name: "support-agent", text: "Hi {{company}}.", version: 3 });
    mock.seedModel({ name: "support-agent", provider: "anthropic", model: "claude-opus-5-5" });
    const client = sdk(mock);

    const first = await client.agentConfig.get();
    if (first.status !== 200) throw new Error("expected 200");
    expect(first.body.prompts).toEqual([
      {
        id: "support-agent",
        name: "support-agent",
        description: "",
        text: "Hi {{company}}.",
        variables: ["company"],
        version: 3,
      },
    ]);
    expect(first.body.models).toEqual([
      {
        id: "support-agent",
        name: "support-agent",
        description: "",
        provider: "anthropic",
        model: "claude-opus-5-5",
        settings: {},
        version: 1,
      },
    ]);
    expect(first.etag).toBe(`"${first.body.configVersion}"`);
    await expect(client.agentConfig.get({ ifNoneMatch: first.etag })).resolves.toEqual({
      status: 304,
    });

    mock.seedPrompt({ name: "support-agent", text: "Hello {{company}}.", version: 4 });
    const second = await client.agentConfig.get({ ifNoneMatch: first.etag });
    expect(second).toMatchObject({ status: 200 });
    expect(second.status === 200 && second.etag).not.toBe(first.etag);
  });

  it("hashes the sorted kind:id:version lines, like the platform", async () => {
    const mock = new MockPlatform();
    mock.seedPrompt({ name: "support-agent", text: "x", version: 3 });
    mock.seedModel({ name: "support-agent", provider: "a", model: "m", version: 2 });
    const result = await sdk(mock).agentConfig.get();
    // sha256("model:support-agent:2\nprompt:support-agent:3")
    expect(result.status === 200 && result.body.configVersion).toBe(
      "d9c00ce4922d47f69db69f500f9b906999d914a70f8587469d49b618bf87c978",
    );
  });

  it("answers 404 while the feature is off for the project", async () => {
    const mock = new MockPlatform();
    mock.agentConfigEnabled = false;
    await expect(sdk(mock).agentConfig.get()).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
  });
});
