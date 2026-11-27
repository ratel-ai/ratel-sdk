import { describe, expect, it } from "vitest";
import { matchOf, stubsFor } from "./stubs.js";

describe("stubsFor", () => {
  it("adds no stub for a live tool", () => {
    expect(stubsFor({ tools: { search: { mode: "live" } }, fixtures: [] })).toEqual([]);
  });

  it("answers a simulated tool from its fake", () => {
    const stubs = stubsFor(
      { tools: { refund: { mode: "simulated" } }, fixtures: [] },
      { refund: { status: "refunded" } },
    );
    expect(stubs).toEqual([
      { id: "ratel:fake:refund", tool: "refund", outcome: { response: { status: "refunded" } } },
    ]);
  });

  it("keeps a fake that is false or 0", () => {
    const stubs = stubsFor(
      { tools: { ping: { mode: "simulated" }, count: { mode: "simulated" } }, fixtures: [] },
      { ping: false, count: 0 },
    );
    expect(stubs.map((stub) => stub.outcome)).toEqual([{ response: false }, { response: 0 }]);
  });

  it("reads a null fake as no fake yet (the placeholder of ratel init), so the call fails with no_fake", () => {
    const [stub] = stubsFor(
      { tools: { refund: { mode: "simulated" } }, fixtures: [] },
      { refund: null },
    );
    expect(stub.id).toBe("ratel:no_fake:refund");
  });

  it("fails a simulated tool with no fake with no_fake, so it never runs live", () => {
    const [stub] = stubsFor({ tools: { generate_image: { mode: "simulated" } }, fixtures: [] });
    expect(stub).toEqual({
      id: "ratel:no_fake:generate_image",
      tool: "generate_image",
      outcome: {
        throw: {
          name: "no_fake",
          message: "The tool generate_image is simulated and has no fake.",
        },
      },
    });
    expect(stub.match).toBeUndefined();
  });

  it("answers a recorded tool from the fixtures with the same arguments, then fails with no_fixture", () => {
    const stubs = stubsFor({
      tools: { lookup: { mode: "recorded" }, other: { mode: "live" } },
      fixtures: [
        { tool: "lookup", args: { id: "A1" }, result: { item: "lamp" } },
        { tool: "other", args: {}, result: 1 },
        { tool: "lookup", args: { id: "B2" }, result: { item: "vase" } },
        { tool: "lookup", args: { id: "A1" }, result: { item: "lamp v2" } },
      ],
    });
    expect(stubs).toEqual([
      {
        id: "ratel:fixture:lookup:0",
        tool: "lookup",
        match: { id: { const: "A1" } },
        outcomes: [{ response: { item: "lamp" } }, { response: { item: "lamp v2" } }],
      },
      {
        id: "ratel:fixture:lookup:1",
        tool: "lookup",
        match: { id: { const: "B2" } },
        outcome: { response: { item: "vase" } },
      },
      {
        id: "ratel:no_fixture:lookup",
        tool: "lookup",
        outcome: {
          throw: {
            name: "no_fixture",
            message: "The tool lookup is recorded and has no fixture for these arguments.",
          },
        },
      },
    ]);
  });

  it("groups fixtures whose arguments differ only in key order", () => {
    const stubs = stubsFor({
      tools: { t: { mode: "recorded" } },
      fixtures: [
        { tool: "t", args: { a: 1, b: 2 }, result: "one" },
        { tool: "t", args: { b: 2, a: 1 }, result: "two" },
      ],
    });
    expect(stubs[0].outcomes).toEqual([{ response: "one" }, { response: "two" }]);
  });
});

describe("matchOf", () => {
  it("matches nested values exactly", () => {
    expect(
      matchOf({ q: "lamp", n: 2, ok: true, none: null, tags: ["a"], filter: { s: "open" } }),
    ).toEqual({
      q: { const: "lamp" },
      n: { const: 2 },
      ok: { const: true },
      none: { type: "null" },
      tags: { type: "array", prefixItems: [{ const: "a" }], minItems: 1, maxItems: 1 },
      filter: {
        type: "object",
        properties: { s: { const: "open" } },
        required: ["s"],
        additionalProperties: false,
      },
    });
  });

  it("matches an empty array only", () => {
    expect(matchOf({ tags: [] })).toEqual({ tags: { type: "array", maxItems: 0 } });
  });
});
