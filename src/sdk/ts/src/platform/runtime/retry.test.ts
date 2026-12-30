import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRetryConfig,
  parseRetryAfter,
  requestWithRetry,
  sleep,
  withKeepAlive,
} from "./retry.js";

describe("requestWithRetry", () => {
  it("does not return an earlier HTTP response when the final attempt has no response", async () => {
    const request = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("connection reset"));

    const response = await requestWithRetry(
      request,
      createRetryConfig({ maxAttempts: 2, random: () => 0 }),
      async () => {},
    );

    expect(request).toHaveBeenCalledTimes(2);
    expect(response).toBeUndefined();
  });

  it("returns redirects without retrying", async () => {
    const request = vi.fn(async () => new Response(null, { status: 302 }));

    const response = await requestWithRetry(
      request,
      createRetryConfig({ maxAttempts: 3 }),
      async () => {},
    );

    expect(response?.status).toBe(302);
    expect(request).toHaveBeenCalledOnce();
  });

  it("applies injected full jitter after clamping exponential backoff", async () => {
    const sleeps: number[] = [];
    const random = vi.fn(() => 0.5);
    const retry = createRetryConfig({
      maxAttempts: 3,
      initialBackoffMs: 100,
      maxBackoffMs: 150,
      random,
    });

    await requestWithRetry(
      async () => {
        throw new Error("offline");
      },
      retry,
      async (ms) => {
        sleeps.push(ms);
      },
    );

    expect(sleeps).toEqual([50, 75]);
    expect(random).toHaveBeenCalledTimes(2);
  });

  it("uses normal backoff for an empty Retry-After header", async () => {
    const delays: number[] = [];
    const request = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "" } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await requestWithRetry(
      request,
      createRetryConfig({ maxAttempts: 2, initialBackoffMs: 100, random: () => 1 }),
      async (ms) => {
        delays.push(ms);
      },
    );

    expect(request).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([100]);
  });
});

describe("parseRetryAfter", () => {
  it("ignores empty and whitespace-only values", () => {
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter(" \t ")).toBeUndefined();
  });
});

describe("withKeepAlive", () => {
  afterEach(() => vi.restoreAllMocks());

  it("holds a ref'd interval until awaited lifecycle work settles", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const result = await withKeepAlive(async () => {
      const keepAlive = setIntervalSpy.mock.results[0]?.value as NodeJS.Timeout;
      expect(keepAlive.hasRef()).toBe(true);
      return "drained";
    });

    expect(result).toBe("drained");
    expect(clearIntervalSpy).toHaveBeenCalledWith(setIntervalSpy.mock.results[0]?.value);
  });

  it("clears the keep-alive when the awaited work rejects", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    await expect(withKeepAlive(() => Promise.reject(new Error("offline")))).rejects.toThrow(
      "offline",
    );

    expect(clearIntervalSpy).toHaveBeenCalledWith(setIntervalSpy.mock.results[0]?.value);
  });
});

describe("retry sleep", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not keep Node alive while waiting", async () => {
    const unref = vi.fn();
    vi.spyOn(globalThis, "setTimeout").mockImplementationOnce(((callback: () => void) => {
      queueMicrotask(callback);
      return { unref };
    }) as unknown as typeof setTimeout);

    await sleep(60_000);

    expect(unref).toHaveBeenCalledOnce();
  });
});
