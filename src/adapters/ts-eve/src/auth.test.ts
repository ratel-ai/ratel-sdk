import { afterEach, describe, expect, it, vi } from "vitest";
import { ratelSandbox } from "./auth.js";

afterEach(() => vi.unstubAllEnvs());

const call = (authorization?: string) =>
  ratelSandbox()(
    new Request("http://eve/eve/v1/sessions", {
      headers: authorization ? { authorization } : {},
    }),
  );

describe("ratelSandbox", () => {
  it("admits the adapter's token and lets it stub tools", async () => {
    vi.stubEnv("RATEL_EVE_TOKEN", "secret-token");
    expect(await call("Bearer secret-token")).toEqual({
      attributes: {},
      authenticator: "ratel-sandbox",
      principalId: "ratel-run",
      principalType: "service",
      allowToolStubs: true,
    });
  });

  it("refuses another token, or none", async () => {
    vi.stubEnv("RATEL_EVE_TOKEN", "secret-token");
    expect(await call("Bearer nope")).toBeNull();
    expect(await call()).toBeNull();
  });

  it("admits nobody outside a sandbox, so the next authenticators decide", async () => {
    vi.stubEnv("RATEL_EVE_TOKEN", "");
    expect(await call("Bearer ")).toBeNull();
  });
});
