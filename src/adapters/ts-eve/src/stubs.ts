import type { RunRequest, ToolMode } from "@ratel-ai/sdk/serve";

/** JSON, as eve stubs carry it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * The fake answer of a tool in mode `simulated`: the JSON that the tool returns. eve never runs
 * the real tool for it. `null` is no fake yet (the placeholder that `ratel init` writes): the call
 * fails with `no_fake`.
 */
export type Fakes = Readonly<Record<string, Json>>;

/** One eve tool stub (`ToolStub` of `eve/client`), as plain JSON. */
export interface EveStub {
  id: string;
  tool: string;
  match?: Record<string, Json>;
  outcome?: StubOutcome;
  outcomes?: [StubOutcome, ...StubOutcome[]];
}

type StubOutcome = { response: Json } | { throw: { name: string; message: string } };

/** The error names that the stubs throw. They are the codes of the run contract. */
export const NO_FAKE = "no_fake";
export const NO_FIXTURE = "no_fixture";

/**
 * The eve stubs that apply the tool modes of one run:
 *
 * - `live`: no stub, eve runs the tool.
 * - `simulated`: the fake of the tool. With no fake, the call fails with `no_fake`.
 * - `recorded`: the fixtures of the run with the same arguments, in order (the last repeats).
 *   A call with other arguments fails with `no_fixture`.
 *
 * A stubbed tool never runs live: each one ends with a rule that matches any call.
 */
export function stubsFor(request: Pick<RunRequest, "tools" | "fixtures">, fakes: Fakes = {}) {
  const stubs: EveStub[] = [];
  for (const [tool, setting] of Object.entries(request.tools)) {
    const mode: ToolMode = setting.mode;
    if (mode === "live") continue;
    if (mode === "simulated") {
      stubs.push(
        Object.hasOwn(fakes, tool) && fakes[tool] !== null
          ? { id: `ratel:fake:${tool}`, tool, outcome: { response: fakes[tool] } }
          : failing(tool, NO_FAKE, `The tool ${tool} is simulated and has no fake.`),
      );
      continue;
    }
    const groups = new Map<string, { args: Record<string, unknown>; results: Json[] }>();
    for (const fixture of request.fixtures) {
      if (fixture.tool !== tool) continue;
      const key = normalize(fixture.args);
      const group = groups.get(key) ?? { args: fixture.args, results: [] };
      group.results.push(toJson(fixture.result));
      groups.set(key, group);
    }
    let index = 0;
    for (const { args, results } of groups.values()) {
      const [first, ...rest] = results.map((response) => ({ response }));
      stubs.push({
        id: `ratel:fixture:${tool}:${index++}`,
        tool,
        match: matchOf(args),
        ...(rest.length === 0 ? { outcome: first } : { outcomes: [first, ...rest] }),
      });
    }
    stubs.push(
      failing(
        tool,
        NO_FIXTURE,
        `The tool ${tool} is recorded and has no fixture for these arguments.`,
      ),
    );
  }
  return stubs;
}

function failing(tool: string, name: string, message: string): EveStub {
  return { id: `ratel:${name}:${tool}`, tool, outcome: { throw: { name, message } } };
}

/** An eve `match`: each argument must equal the recorded one. */
export function matchOf(args: Record<string, unknown>): Record<string, Json> {
  return Object.fromEntries(
    Object.entries(toJson(args) as Record<string, Json>).map(([name, value]) => [
      name,
      exactly(value),
    ]),
  );
}

/** A JSON Schema (the subset that eve stubs accept) that only `value` satisfies. */
function exactly(value: Json): Json {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    if (value.length === 0) return { type: "array", maxItems: 0 };
    return {
      type: "array",
      prefixItems: value.map(exactly),
      minItems: value.length,
      maxItems: value.length,
    };
  }
  if (typeof value === "object") {
    const names = Object.keys(value);
    return {
      type: "object",
      properties: Object.fromEntries(names.map((name) => [name, exactly(value[name])])),
      required: names,
      additionalProperties: false,
    };
  }
  return { const: value };
}

/** JSON with sorted keys: equal arguments give equal text. */
export function normalize(value: unknown): string {
  return JSON.stringify(sortKeys(toJson(value)));
}

/** The value as JSON carries it. */
export function toJson(value: unknown): Json {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : (JSON.parse(text) as Json);
  } catch {
    return String(value);
  }
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, sortKeys(item)]),
  );
}
