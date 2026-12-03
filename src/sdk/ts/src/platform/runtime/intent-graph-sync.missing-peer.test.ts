import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../types.js";

// An `@ratel-ai/sdk` with no IntentGraph: the one setup error attachIntentGraphSync rejects with.
vi.mock("../../registry.js", () => ({}));

const { attachIntentGraphSync } = await import("./intent-graph-sync.js");

afterEach(() => {
  vi.unstubAllEnvs();
});

it("releases its event subscription when the IntentGraph peer cannot load", async () => {
  vi.stubEnv("RATEL_PLATFORM_INTENT_GRAPH", "");
  let subscribed = 0;
  let unsubscribed = 0;
  const catalog = {
    events: {
      sourceId: "billing-agent",
      subscribe: (_handler: (batch: readonly RuntimeEvent[]) => void) => {
        subscribed += 1;
        return {
          unsubscribe: () => {
            unsubscribed += 1;
          },
          flush: async () => {},
          droppedCount: 0,
        };
      },
    },
  };

  await expect(attachIntentGraphSync(catalog, { apiKey: "rtl_test" })).rejects.toThrow(
    /requires @ratel-ai\/sdk/,
  );
  expect(subscribed).toBe(1);
  expect(unsubscribed).toBe(1);
});
