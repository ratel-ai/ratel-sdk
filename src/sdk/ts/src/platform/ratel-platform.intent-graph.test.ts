import { afterEach, describe, expect, it, vi } from "vitest";
import { onToolCatalogIdle } from "../catalog.js";
import { IntentGraph, ratel, ToolCatalog } from "../index.js";
import {
  type DelayedEmbeddingServer,
  startDelayedEmbeddingServer,
} from "../test-support/delayed-embedding-server.js";
import { type RatelPlatformHost, setupRatelPlatform } from "./ratel-platform.js";

/**
 * `ratel({ platform: { intentGraph } })` against the real native registry. A dense
 * operation (a semantic or hybrid register or search) holds the registry, and the
 * native subscribe and `experimentalEnableAdaptiveRanking` refuse with "registry
 * busy" meanwhile. These tests hold such an operation open with the delayed
 * embedding server and check that the sync still starts, that the tool catalog
 * still adopts each graph Platform serves, and that shutdown does not wait on it.
 */

const REGISTRY_BUSY = "registry busy; await the active operation before registering more items";

function tool(id: string) {
  return {
    id,
    name: id,
    description: `${id} rolls back deploys`,
    inputSchema: { type: "object" as const },
    outputSchema: { type: "object" as const },
    execute: () => ({ ok: true }),
  };
}

function graphResponse(graph: IntentGraph, etag: string): Response {
  return Response.json(
    { sourceId: "agent", rev: graph.rev, graph: JSON.parse(graph.toJson()) },
    { headers: { ETag: etag } },
  );
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function embeddingServer(delayMs?: number): Promise<DelayedEmbeddingServer> {
  const server = await startDelayedEmbeddingServer(delayMs);
  cleanups.push(() => server.close());
  return server;
}

/** Record every unhandled rejection while the test runs. */
function trackUnhandledRejections(): unknown[] {
  const reasons: unknown[] = [];
  const onRejection = (reason: unknown) => reasons.push(reason);
  process.on("unhandledRejection", onRejection);
  cleanups.push(() => process.off("unhandledRejection", onRejection));
  return reasons;
}

describe("ratel({ platform: { intentGraph } }) while a dense operation holds the registry", () => {
  it.each([
    "bm25",
    "semantic",
    "hybrid",
  ] as const)("%s: the sync starts and ranks when register follows ratel() at once", async (method) => {
    const server = await embeddingServer();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      return Response.json({ error: "not_found" }, { status: 404 });
    }) as typeof fetch;
    const r = ratel({
      method,
      ...(method === "bm25" ? {} : { embedding: { url: server.url, model: "test-model" } }),
      platform: { apiKey: "rtl_test", fetch: fetchImpl, events: false, intentGraph: true },
    });
    cleanups.push(() => r.platform.close());

    await r.tools.register(tool("deploy_rollback"), tool("deploy_status"));
    await r.platform.ready();

    expect(requests).toEqual(["GET /api/v1/intent-graph"]);
    expect(r.tools.catalog.experimentalAdaptiveRankingStatus.status).toBe("active");
    expect(warn).not.toHaveBeenCalled();
  });

  it("adopts a graph that loads during a dense register once the register ends, with no unhandled rejection", async () => {
    const server = await embeddingServer(50);
    const unhandled = trackUnhandledRejections();
    let answerGet!: () => void;
    const getAnswered = new Promise<void>((resolve) => {
      answerGet = resolve;
    });
    const requests: string[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(init?.method ?? "GET");
      if ((init?.method ?? "GET") !== "GET") return Response.json({ rev: 1 }, { status: 200 });
      await getAnswered;
      return graphResponse(new IntentGraph(), '"e1"');
    }) as typeof fetch;
    const r = ratel({
      method: "semantic",
      embedding: { url: server.url, model: "test-model" },
      platform: {
        apiKey: "rtl_test",
        fetch: fetchImpl,
        events: false,
        intentGraph: { debounceMs: 0, maxWaitMs: 0 },
      },
    });
    cleanups.push(() => r.platform.close());

    await server.armBatchHold(2);
    const registering = r.tools.register(tool("deploy_rollback"), tool("deploy_status"));
    await server.waitForHeld();
    let ready = false;
    const readyPromise = r.platform.ready().then(() => {
      ready = true;
    });
    answerGet();
    await pause(100);

    // The register still holds the registry: ranking waits, and so does ready().
    expect(r.tools.catalog.experimentalAdaptiveRankingStatus.status).toBe("inactive");
    expect(ready).toBe(false);

    server.releaseHeld();
    await registering;
    await readyPromise;
    expect(r.tools.catalog.experimentalAdaptiveRankingStatus.status).toBe("active");
    expect(unhandled).toEqual([]);

    // close() reaches the sync: usage after it sends nothing.
    await r.platform.close();
    const sent = requests.length;
    await r.turn(async () => {
      await r.tools.searchAsync("roll back the deploy", 5);
      await r.tools.invoke("deploy_rollback", {});
    });
    await pause(50);
    expect(requests.length).toBe(sent);
  });

  it("adopts a graph Platform replaces during a dense search, so later usage is learned into it and uploaded", async () => {
    const server = await embeddingServer(400);
    const platformGraph = new IntentGraph();
    const methods: string[] = [];
    let answerConflictGet: (() => void) | undefined;
    let gets = 0;
    let puts = 0;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET") {
        gets += 1;
        if (gets === 1) return Response.json({ error: "not_found" }, { status: 404 });
        await new Promise<void>((resolve) => {
          answerConflictGet = resolve;
        });
        return graphResponse(platformGraph, '"e2"');
      }
      puts += 1;
      if (puts === 1) return Response.json({ error: "stale_graph" }, { status: 409 });
      return Response.json({ rev: puts }, { headers: { ETag: `"p${puts}"` } });
    }) as typeof fetch;
    const replaced: IntentGraph[] = [];
    const r = ratel({
      method: "semantic",
      embedding: { url: server.url, model: "test-model" },
      platform: {
        apiKey: "rtl_test",
        fetch: fetchImpl,
        events: false,
        intentGraph: { debounceMs: 0, maxWaitMs: 0, onReplaced: (graph) => replaced.push(graph) },
      },
    });
    cleanups.push(() => r.platform.close());
    await r.platform.ready();
    await r.tools.register(tool("deploy_rollback"));

    // Local usage is saved; Platform answers 409 and the sync fetches the newer graph.
    await r.turn(async () => {
      await r.tools.searchAsync("roll back the deploy", 5);
      await r.tools.invoke("deploy_rollback", {});
    });
    for (let i = 0; i < 200 && answerConflictGet === undefined; i++) await pause(10);
    expect(answerConflictGet).toBeDefined();

    // The newer graph arrives while another request's semantic search holds the registry.
    const search = r.tools.searchAsync("another request", 5);
    await pause(50);
    answerConflictGet?.();
    await search;
    await pause(100);
    expect(replaced).toEqual([expect.any(IntentGraph)]);
    const adopted = replaced[0] as IntentGraph;
    const revAtAdoption = adopted.rev;
    const putsBefore = puts;

    for (let i = 0; i < 3; i++) {
      await r.turn(async () => {
        await r.tools.searchAsync(`roll back deploy number ${i}`, 5);
        await r.tools.invoke("deploy_rollback", {});
      });
    }
    await r.platform.flush();

    // The catalog learns into the graph the sync holds, and the sync uploads it.
    expect(adopted.rev).toBeGreaterThan(revAtAdoption);
    expect(puts).toBeGreaterThan(putsBefore);
  });

  it("close() during a pending adoption resolves without waiting for the register, and adopts nothing after", async () => {
    const server = await embeddingServer(50);
    const fetchImpl = (async () => graphResponse(new IntentGraph(), '"e1"')) as typeof fetch;
    let answerGet!: () => void;
    const getAnswered = new Promise<void>((resolve) => {
      answerGet = resolve;
    });
    const gatedFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      await getAnswered;
      return fetchImpl(url, init);
    }) as typeof fetch;
    const r = ratel({
      method: "hybrid",
      embedding: { url: server.url, model: "test-model" },
      platform: { apiKey: "rtl_test", fetch: gatedFetch, events: false, intentGraph: true },
    });

    await server.armBatchHold(2);
    const registering = r.tools.register(tool("deploy_rollback"), tool("deploy_status"));
    await server.waitForHeld();
    answerGet();
    await pause(50); // the graph loaded; its adoption waits on the register

    const closed = await Promise.race([
      r.platform.close().then(() => "closed"),
      pause(2_000).then(() => "timed out"),
    ]);
    expect(closed).toBe("closed");
    await expect(r.platform.ready()).resolves.toBeUndefined();

    server.releaseHeld();
    await registering; // the registry's idle callbacks have run by now
    expect(r.tools.catalog.experimentalAdaptiveRankingStatus.status).toBe("inactive");
  });

  it("does not adopt a graph Platform replaces while close() flushes", async () => {
    let puts = 0;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") {
        puts += 1;
        return Response.json({ error: "stale_graph" }, { status: 409 });
      }
      // The first GET finds nothing; the GET after the 409 serves Platform's newer graph.
      return puts === 0
        ? Response.json({ error: "not_found" }, { status: 404 })
        : graphResponse(new IntentGraph(), '"e2"');
    }) as typeof fetch;
    const replaced: IntentGraph[] = [];
    const r = ratel({
      platform: {
        apiKey: "rtl_test",
        fetch: fetchImpl,
        events: false,
        intentGraph: { debounceMs: 60_000, onReplaced: (graph) => replaced.push(graph) },
      },
    });
    await r.tools.register(tool("deploy_rollback"));
    await r.platform.ready();
    await r.turn(async () => {
      await r.tools.searchAsync("roll back the deploy", 5);
      await r.tools.invoke("deploy_rollback", {});
    });
    await pause(50); // the usage events reached the sync; its save waits on the debounce

    await r.platform.close(); // flushes: the PUT gets 409, and Platform's graph replaces the sync's
    expect(replaced).toHaveLength(1);
    const late = replaced[0] as IntentGraph;
    const rev = late.rev;
    await r.turn(async () => {
      await r.tools.searchAsync("roll back the deploy again", 5);
      await r.tools.invoke("deploy_rollback", {});
    });
    expect(late.rev).toBe(rev); // the catalog never ranked or learned with it
  });
});

describe("native activity tracking", () => {
  it("runs the idle callback when a dense register settles, before its caller resumes, with the registry writable", async () => {
    const server = await embeddingServer(50);
    const catalog = new ToolCatalog({
      method: "semantic",
      embedding: { url: server.url, model: "test-model" },
    });
    const order: string[] = [];
    const registering = catalog.register(tool("deploy_rollback"));
    expect(() => catalog.experimentalEnableAdaptiveRanking(new IntentGraph())).toThrow(
      REGISTRY_BUSY,
    );
    expect(
      onToolCatalogIdle(catalog, () => {
        catalog.experimentalEnableAdaptiveRanking(new IntentGraph());
        order.push("idle");
      }),
    ).toBe(true);
    await registering;
    order.push("caller");

    expect(order).toEqual(["idle", "caller"]);
    expect(catalog.experimentalAdaptiveRankingStatus.status).toBe("active");
    expect(onToolCatalogIdle(catalog, () => {})).toBe(false);
  });

  it("waits for every overlapping operation, and counts a rejected one as settled", async () => {
    const server = await embeddingServer(50);
    const catalog = new ToolCatalog({
      method: "semantic",
      embedding: { url: server.url, model: "test-model" },
    });
    await catalog.register(tool("deploy_rollback"));
    const unreachable = new ToolCatalog({
      method: "semantic",
      embedding: { url: "http://127.0.0.1:9/v1/embeddings", model: "test-model" },
    });
    await expect(unreachable.register(tool("deploy_rollback"))).rejects.toThrow();
    expect(onToolCatalogIdle(unreachable, () => {})).toBe(false);

    let idle = 0;
    const first = catalog.searchAsync("roll back", 3);
    const second = catalog.searchAsync("deploy status", 3);
    onToolCatalogIdle(catalog, () => {
      idle += 1;
    });
    await first;
    await second;
    expect(idle).toBe(1);
  });

  it("does not count a rerankerFn's own work as registry activity", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reranking = false;
    const catalog = new ToolCatalog({
      rerankerFn: async (_query, candidates) => {
        reranking = true;
        await gate;
        return candidates.map((candidate) => ({ id: candidate.id, score: 1 }));
      },
    });
    await catalog.register(tool("deploy_rollback"));
    const search = catalog.searchAsync("roll back", 3);
    for (let i = 0; i < 100 && !reranking; i++) await pause(5);

    expect(reranking).toBe(true);
    expect(onToolCatalogIdle(catalog, () => {})).toBe(false);
    expect(() => catalog.experimentalEnableAdaptiveRanking(new IntentGraph())).not.toThrow();
    release();
    await search;
  });
});

/**
 * A tool catalog stand-in whose registry is busy until `settle()`: it refuses graphs
 * with "registry busy" and keeps each idle callback until then.
 */
function busyRegistry(rank: (graph: IntentGraph) => void = () => {}) {
  let busy = true;
  const adopted: IntentGraph[] = [];
  const idleCallbacks: (() => void)[] = [];
  const host: RatelPlatformHost = {
    events: {
      sourceId: "agent",
      subscribe: () => ({ unsubscribe: () => {}, flush: async () => {}, droppedCount: 0 }),
    },
    catalog: { snapshot: () => ({ source_id: "agent", tools: [] }) },
    tools: {
      experimentalEnableAdaptiveRanking: (graph) => {
        rank(graph);
        if (busy) throw new Error(REGISTRY_BUSY);
        adopted.push(graph);
      },
      onRegistryIdle: (callback) => {
        idleCallbacks.push(callback);
        return true;
      },
    },
  };
  const settle = (): void => {
    busy = false;
    for (const callback of idleCallbacks.splice(0)) callback();
  };
  return { host, adopted, idleCallbacks, settle };
}

/** Consume mode with each poll serving a new graph: every poll after the first replaces it. */
function connectPolling(host: RatelPlatformHost, replaced: IntentGraph[] = []) {
  let poll = 0;
  const fetchImpl = (async () => {
    poll += 1;
    return graphResponse(new IntentGraph(), `"poll-${poll}"`);
  }) as typeof fetch;
  return setupRatelPlatform(
    {
      apiKey: "rtl_test",
      fetch: fetchImpl,
      events: false,
      intentGraph: {
        mode: "consume",
        pollIntervalMs: 15_000,
        onReplaced: (graph) => replaced.push(graph),
      },
    },
    {},
  ).connect(host);
}

/** Push mode: one load at start and no polling. */
function connectLoading(host: RatelPlatformHost) {
  const fetchImpl = (async () => graphResponse(new IntentGraph(), '"e1"')) as typeof fetch;
  return setupRatelPlatform(
    { apiKey: "rtl_test", fetch: fetchImpl, events: false, intentGraph: true },
    {},
  ).connect(host);
}

describe("intent graph adoption by the tool catalog", () => {
  it("adopts only the newest of consecutive replacements, from one idle callback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const registry = busyRegistry();
    const replaced: IntentGraph[] = [];
    const platform = connectPolling(registry.host, replaced);
    cleanups.push(() => platform.close());

    await vi.advanceTimersByTimeAsync(0); // the first load
    await vi.advanceTimersByTimeAsync(15_000); // replacement 1
    await vi.advanceTimersByTimeAsync(15_000); // replacement 2
    expect(replaced).toHaveLength(2);
    expect(registry.adopted).toEqual([]);
    expect(registry.idleCallbacks).toHaveLength(1);

    registry.settle();
    expect(registry.adopted).toEqual([replaced[1]]);
    await expect(platform.ready()).resolves.toBeUndefined();
  });

  it("bounds the wait with one deadline that replacements do not extend, in both modes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consume = busyRegistry();
    const push = busyRegistry();
    const polling = connectPolling(consume.host);
    const loading = connectLoading(push.host);
    cleanups.push(
      () => polling.close(),
      () => loading.close(),
    );
    const ready: string[] = [];
    void polling.ready().then(() => ready.push("consume"));
    void loading.ready().then(() => ready.push("push"));

    await vi.advanceTimersByTimeAsync(4 * 60_000 + 59_000); // 19 replacements in consume mode
    expect(ready).toEqual([]);
    expect(consume.idleCallbacks).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(ready.sort()).toEqual(["consume", "push"]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain(
      "the tool catalog has not adopted the intent graph yet; ranking keeps the previous graph until the registry's work settles: registry busy",
    );
    expect(consume.adopted).toEqual([]);
    expect(push.adopted).toEqual([]);
  });

  it("after the deadline, still adopts the waiting graph once the registry settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const offered: IntentGraph[] = [];
    const registry = busyRegistry((graph) => offered.push(graph));
    const platform = connectLoading(registry.host);
    cleanups.push(() => platform.close());

    // No replacement arrives: the loaded graph waits through two deadlines' worth of time.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(platform.ready()).resolves.toBeUndefined();
    expect(registry.idleCallbacks).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    registry.settle();
    // The catalog now ranks with the graph the sync holds, not the previous one.
    expect(registry.adopted).toEqual([offered[0]]);
  });

  it("repeated deadlines across replacements leave one idle callback, and the newest graph wins", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = busyRegistry();
    const replaced: IntentGraph[] = [];
    const platform = connectPolling(registry.host, replaced);
    cleanups.push(() => platform.close());

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(replaced.length).toBeGreaterThan(50);
    expect(registry.idleCallbacks).toHaveLength(1);

    registry.settle();
    expect(registry.adopted).toEqual([replaced.at(-1)]);
  });

  it("close() cancels the wait: a later idle callback adopts nothing and no timer remains", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const registry = busyRegistry();
    const platform = connectLoading(registry.host);
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.idleCallbacks).toHaveLength(1);

    await platform.close();
    registry.settle();
    expect(registry.adopted).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(platform.ready()).resolves.toBeUndefined();
  });

  it("warns at once on an error other than registry busy, without waiting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = busyRegistry(() => {
      throw new Error("intent graph lock poisoned");
    });
    const platform = connectLoading(registry.host);
    cleanups.push(() => platform.close());

    await expect(platform.ready()).resolves.toBeUndefined();
    expect(registry.idleCallbacks).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("intent graph lock poisoned");
  });

  it("warns at once when the registry is busy with no work to wait for", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = busyRegistry();
    const platform = connectLoading({
      ...registry.host,
      tools: { ...registry.host.tools, onRegistryIdle: () => false },
    });
    cleanups.push(() => platform.close());

    await expect(platform.ready()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("registry busy");
  });
});
