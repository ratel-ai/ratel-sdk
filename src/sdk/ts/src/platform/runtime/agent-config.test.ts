import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformError } from "../errors.js";
import { MockPlatform } from "../testing/mock-platform.js";
import {
  AgentConfigNotFoundError,
  type ExperimentalAgentConfig,
  type ExperimentalCreateAgentConfigOptions,
  experimentalCreateAgentConfig,
} from "./agent-config.js";

const BASE_URL = "https://mock.test/api/v1";
const FIVE_MINUTES = 300_000;

/**
 * A MockPlatform behind a fetch that records each `GET /agent-config` and can answer the next
 * ones itself (a status, a raw Response, or a thrown network error) before the mock does.
 */
function platform() {
  const mock = new MockPlatform();
  const requests: { ifNoneMatch: string | null }[] = [];
  const queued: (number | Response | Error)[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ ifNoneMatch: new Headers(init?.headers).get("if-none-match") });
    const next = queued.shift();
    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;
    if (typeof next === "number") {
      return Response.json({ error: { code: "x", message: `HTTP ${next}` } }, { status: next });
    }
    return mock.fetch(input, init);
  }) as typeof fetch;
  return {
    mock,
    requests,
    queue: (...items: (number | Response | Error)[]) => queued.push(...items),
    fetch: fetchImpl,
  };
}

function create(
  p: ReturnType<typeof platform>,
  options: Partial<ExperimentalCreateAgentConfigOptions> = {},
): ExperimentalAgentConfig {
  return experimentalCreateAgentConfig({
    apiKey: p.mock.apiKey,
    baseUrl: BASE_URL,
    fetch: p.fetch,
    onError: () => {},
    ...options,
  });
}

function seedSupportAgent(mock: MockPlatform, version = 3): void {
  mock.seedPrompt({
    name: "support-agent",
    text: "You are the support agent for {{company}}. Help {{ customer }}.",
    version,
  });
  mock.seedModel({
    name: "support-agent",
    provider: "anthropic",
    model: "claude-opus-5-5",
    settings: { temperature: 0.2, maxOutputTokens: 2048 },
    version: 2,
  });
}

let configs: ExperimentalAgentConfig[] = [];
function track(config: ExperimentalAgentConfig): ExperimentalAgentConfig {
  configs.push(config);
  return config;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  await Promise.all(configs.map((config) => config.close()));
  configs = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("experimentalCreateAgentConfig: the first fetch", () => {
  it("fetches at once, and ready() resolves when the first fetch ended", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    expect(config.status).toBe("pending");

    await config.ready();

    expect(p.requests).toEqual([{ ifNoneMatch: null }]);
    expect(config.status).toBe("ok");
    expect(config.configVersion).toMatch(/^[0-9a-f]{64}$/);
  });

  it("serves the fallbacks before the first fetch ended", () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));

    expect(config.prompts.get("support-agent", { fallback: "Local." })).toMatchObject({
      text: "Local.",
      source: "fallback",
    });
  });

  it("resolves ready() and keeps the fallbacks when the platform is unreachable", async () => {
    const p = platform();
    p.queue(new TypeError("fetch failed"));
    const onError = vi.fn();
    const config = track(create(p, { onError }));

    await config.ready();

    expect(config.status).toBe("error");
    expect(config.configVersion).toBeNull();
    expect(config.models.get("x", { fallback: { provider: "openai", model: "gpt" } })).toEqual({
      name: "x",
      provider: "openai",
      model: "gpt",
      settings: {},
      version: null,
      source: "fallback",
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(PlatformError);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "network_error" });
  });

  it("warns on the console when no onError is given", async () => {
    const p = platform();
    p.queue(503);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const config = track(create(p, { onError: undefined }));

    await config.ready();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/\[ratel-platform\] agent config/);
  });
});

describe("prompts.get", () => {
  it("renders the platform copy with the variables, and lists the missing ones", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    expect(
      config.prompts.get("support-agent", {
        variables: { company: "Acme", unused: "x" },
        fallback: "Local {{company}}.",
      }),
    ).toEqual({
      name: "support-agent",
      text: "You are the support agent for Acme. Help {{ customer }}.",
      variables: ["company", "customer"],
      missing: ["customer"],
      version: 3,
      source: "platform",
    });
  });

  it("renders the fallback by the same rule when the platform has no such prompt", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    expect(
      config.prompts.get("billing-agent", {
        variables: { a: "{{b}}", b: "$& $1" },
        fallback: "{{a}} and {{b}} and {{c}}",
      }),
    ).toEqual({
      name: "billing-agent",
      text: "{{b}} and $& $1 and {{c}}",
      variables: ["a", "b", "c"],
      missing: ["c"],
      version: null,
      source: "fallback",
    });
  });

  it("takes an empty fallback as a fallback", async () => {
    const config = track(create(platform()));
    await config.ready();
    expect(config.prompts.get("x", { fallback: "" })).toMatchObject({
      text: "",
      source: "fallback",
    });
  });

  it("throws AgentConfigNotFoundError with no platform copy and no fallback", async () => {
    const config = track(create(platform()));
    await config.ready();

    const error = (() => {
      try {
        config.prompts.get("billing-agent");
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(AgentConfigNotFoundError);
    expect(error).toMatchObject({
      name: "AgentConfigNotFoundError",
      kind: "prompt",
      itemName: "billing-agent",
    });
  });
});

describe("models.get", () => {
  it("serves the platform copy, and ignores the fallback", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    expect(
      config.models.get("support-agent", {
        fallback: { provider: "openai", model: "gpt-5", settings: { temperature: 1 } },
      }),
    ).toEqual({
      name: "support-agent",
      provider: "anthropic",
      model: "claude-opus-5-5",
      settings: { temperature: 0.2, maxOutputTokens: 2048 },
      version: 2,
      source: "platform",
    });
  });

  it("serves the fallback with its settings when the platform has no such model", async () => {
    const config = track(create(platform()));
    await config.ready();

    expect(
      config.models.get("router", {
        fallback: { provider: "openai", model: "gpt-5", settings: { temperature: 1 } },
      }),
    ).toEqual({
      name: "router",
      provider: "openai",
      model: "gpt-5",
      settings: { temperature: 1 },
      version: null,
      source: "fallback",
    });
  });

  it("throws AgentConfigNotFoundError with no platform copy and no fallback", async () => {
    const config = track(create(platform()));
    await config.ready();
    expect(() => config.models.get("router")).toThrow(AgentConfigNotFoundError);
  });
});

describe("list()", () => {
  it("lists the published prompts and models, as copies", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    const prompts = config.prompts.list();
    expect(prompts.map((prompt) => [prompt.name, prompt.version])).toEqual([["support-agent", 3]]);
    expect(prompts[0]?.variables).toEqual(["company", "customer"]);
    const models = config.models.list();
    expect(models.map((model) => [model.name, model.provider, model.model])).toEqual([
      ["support-agent", "anthropic", "claude-opus-5-5"],
    ]);

    (prompts[0] as { text: string }).text = "changed";
    (models[0]?.settings as Record<string, unknown>).temperature = 9;
    expect(config.prompts.get("support-agent").text).toMatch(/^You are/);
    expect(config.models.get("support-agent").settings.temperature).toBe(0.2);
  });

  it("lists nothing before the first fetch ended", () => {
    const config = track(create(platform()));
    expect(config.prompts.list()).toEqual([]);
    expect(config.models.list()).toEqual([]);
  });
});

describe("the timer", () => {
  it("checks again every 5 minutes with If-None-Match, and keeps the copy on 304", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();
    const etag = `"${config.configVersion}"`;

    await vi.advanceTimersByTimeAsync(FIVE_MINUTES - 1);
    expect(p.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.requests).toEqual([{ ifNoneMatch: null }, { ifNoneMatch: etag }]);
    expect(config.prompts.get("support-agent").version).toBe(3);
    expect(config.status).toBe("ok");
  });

  it("adopts a published change on the next check", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();
    const before = config.configVersion;

    p.mock.seedPrompt({ name: "support-agent", text: "New {{company}}.", version: 4 });
    expect(config.prompts.get("support-agent").version).toBe(3); // no request per read
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);

    expect(config.prompts.get("support-agent", { variables: { company: "Acme" } })).toMatchObject({
      text: "New Acme.",
      version: 4,
    });
    expect(config.configVersion).not.toBe(before);
  });

  it("uses pollIntervalMs, with a floor of 15 s", async () => {
    const p = platform();
    const config = track(create(p, { pollIntervalMs: 1_000 }));
    await config.ready();

    await vi.advanceTimersByTimeAsync(14_999);
    expect(p.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.requests).toHaveLength(2);
  });

  it("stops on close(), and still serves the last copy", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    expect(vi.getTimerCount()).toBe(1);
    await config.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES * 3);

    expect(p.requests).toHaveLength(1);
    expect(config.status).toBe("closed");
    expect(config.prompts.get("support-agent").source).toBe("platform");
    await expect(config.refresh()).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("failures keep the last good copy", () => {
  async function loaded(options: Partial<ExperimentalCreateAgentConfigOptions> = {}) {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p, options));
    await config.ready();
    return { p, config };
  }

  it.each([500, 503, 401, 403])("keeps it on %i, then retries sooner", async (status) => {
    const onError = vi.fn();
    const { p, config } = await loaded({ onError });
    p.queue(status, status);

    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(config.status).toBe("error");
    expect(config.prompts.get("support-agent").source).toBe("platform");

    await vi.advanceTimersByTimeAsync(15_000); // the first retry
    expect(p.requests).toHaveLength(3);
    expect(onError).toHaveBeenCalledTimes(1); // one report for one failure episode
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ status });

    await vi.advanceTimersByTimeAsync(30_000); // the second retry waits twice as long
    expect(p.requests).toHaveLength(4);
    expect(config.status).toBe("ok");
    expect(config.prompts.get("support-agent").version).toBe(3);
  });

  it.each([
    ["a body it cannot read", Response.json({ configVersion: "x", prompts: {}, models: [] })],
    ["a 200 that is not JSON", new Response("<html>", { status: 200 })],
  ])("keeps it on %s", async (_label, response) => {
    const onError = vi.fn();
    const { p, config } = await loaded({ onError });
    const before = config.configVersion;
    p.queue(response);

    await expect(config.refresh()).resolves.toBe(false);

    expect(config.status).toBe("error");
    expect(config.configVersion).toBe(before);
    expect(config.prompts.get("support-agent").version).toBe(3);
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: "server_error" });
  });

  it("keeps it when the network fails", async () => {
    const { p, config } = await loaded();
    p.queue(new TypeError("fetch failed"));
    await config.refresh();
    expect(config.status).toBe("error");
    expect(config.models.get("support-agent").source).toBe("platform");
  });
});

describe("404: the feature is off for the project", () => {
  it("serves the fallbacks, never throws, and keeps checking", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    p.mock.agentConfigEnabled = false;
    const config = track(create(p));

    await config.ready();
    expect(config.status).toBe("disabled");
    expect(config.prompts.get("support-agent", { fallback: "Local." }).source).toBe("fallback");

    p.mock.agentConfigEnabled = true;
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(config.status).toBe("ok");
    expect(config.prompts.get("support-agent").source).toBe("platform");
  });

  it("drops the copy it held, as when nothing is published", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    p.mock.agentConfigEnabled = false;
    await expect(config.refresh()).resolves.toBe(true);

    expect(config.status).toBe("disabled");
    expect(config.configVersion).toBeNull();
    expect(config.prompts.list()).toEqual([]);
    expect(config.prompts.get("support-agent", { fallback: "Local." }).source).toBe("fallback");
    expect(p.requests.at(-1)?.ifNoneMatch).not.toBeNull();

    p.mock.agentConfigEnabled = true;
    await config.refresh();
    expect(p.requests.at(-1)?.ifNoneMatch).toBeNull(); // no copy, so no conditional GET
  });
});

describe("refresh()", () => {
  it("answers true when the copy changed and false on 304", async () => {
    const p = platform();
    seedSupportAgent(p.mock);
    const config = track(create(p));
    await config.ready();

    await expect(config.refresh()).resolves.toBe(false);
    p.mock.seedModel({ name: "support-agent", provider: "openai", model: "gpt-5", version: 3 });
    await expect(config.refresh()).resolves.toBe(true);
    expect(config.models.get("support-agent").model).toBe("gpt-5");
  });

  it("shares one request between calls that overlap", async () => {
    const p = platform();
    const config = track(create(p));
    await config.ready();

    await Promise.all([config.refresh(), config.refresh(), config.refresh()]);
    expect(p.requests).toHaveLength(2);
  });

  it("restarts the timer, so the next check is one interval after the refresh", async () => {
    const p = platform();
    const config = track(create(p));
    await config.ready();

    await vi.advanceTimersByTimeAsync(FIVE_MINUTES - 1_000);
    await config.refresh();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.requests).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
  });
});
