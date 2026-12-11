import { afterEach, describe, expect, it, vi } from "vitest";
import { toCliError } from "./errors.js";
import { platformClient } from "./platform.js";

const env = { RATEL_API_KEY: "rk_test_secret", RATEL_BASE_URL: "http://localhost:3000/api/v1" };

function timeout(): never {
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

describe("platformClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names the request and the wait when Ratel does not answer in time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => timeout()),
    );
    const error = toCliError(
      await platformClient(env)
        .getVersion("v1")
        .catch((e: unknown) => e),
    );
    expect(error.message).toContain("GET /api/v1/sandboxes/versions/v1 did not answer in 30 s");
    expect(error.message).not.toContain("rk_test_secret");
    expect(error.code).toBe("network_error");
  });

  it("names the request of a text page that does not answer in time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => timeout()),
    );
    const error = await platformClient(env)
      .text("/sandboxes/guide")
      .catch((e: unknown) => e as Error);
    expect((error as Error).message).toContain(
      "GET /api/v1/sandboxes/guide did not answer in 30 s",
    );
  });
});
