import { describe, expect, it, vi } from "vitest";

// The root of @ratel-ai/sdk loads the native engine. The tools hook must never import it.
vi.mock("@ratel-ai/sdk", () => {
  throw new Error("the adapter loaded the root of @ratel-ai/sdk and its native engine");
});

describe("package layout", () => {
  it("loads its root entry without the native engine", async () => {
    const entry = await import("./index.js");
    expect(Object.keys(entry).sort()).toEqual(["INTERNAL_TOOLS", "claudeAgentSdk", "ratelHooks"]);
  });
});
