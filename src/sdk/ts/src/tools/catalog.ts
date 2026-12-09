import { createHash } from "node:crypto";
import type { DeclaredToolDefinition } from "../serve/contract.js";
import { activeRun, declareRunTools } from "../serve/scope.js";
import { ToolCallError } from "../serve/tool.js";
import { recordAgentCatalogDefinitions } from "../telemetry.js";

// The hash of the catalog that went out last, per agent: once per process and content.
const sentHashes = new Map<string, string>();

/**
 * Send the catalog of one agent: every tool it has, with its name, description and input
 * schema. Each adapter's `serve` calls it at each run, and its `withRatel` at the agent's first
 * call; never at import.
 *
 * - Inside a run, the tools go in the run response's `declaredTools`.
 * - The definitions go out as `ratel.catalog.definition` log events (when telemetry is set up),
 *   each with `gen_ai.agent.name`, the first time and again when the catalog's hash changes.
 *
 * Two agents in one process are two catalogs. Returns whether the events went out.
 */
export function sendAgentCatalog(agent: string, tools: readonly DeclaredToolDefinition[]): boolean {
  if (typeof agent !== "string" || agent === "") {
    throw new TypeError("ratel: an agent catalog needs the agent's name");
  }
  const definitions = tools
    .map((tool) => definitionOf(tool))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  declareRunTools(definitions);
  const hash = createHash("sha256").update(stableJson({ agent, definitions })).digest("hex");
  if (sentHashes.get(agent) === hash) return false;
  sentHashes.set(agent, hash);
  recordAgentCatalogDefinitions(
    agent,
    definitions.map((definition) => ({
      id: definition.name,
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema ?? null,
      outputSchema: null,
    })),
  );
  return true;
}

// The tools that were wrapped outside a run (withRatel at start-up), per agent ("" for none): a
// run declares them when it starts, whether or not the agent calls one.
const outside = new Map<string, Map<string, DeclaredToolDefinition>>();

/** @internal Keep the tools that `ratelTools` wrapped outside a run. */
export function keepOutsideTools(
  agent: string | undefined,
  tools: readonly DeclaredToolDefinition[],
): void {
  const kept = outside.get(agent ?? "") ?? new Map<string, DeclaredToolDefinition>();
  for (const tool of tools) kept.set(tool.name, tool);
  outside.set(agent ?? "", kept);
}

/**
 * Send the catalog of each agent whose tools were wrapped outside a run, once per change; inside
 * a run, the run response lists them too. `agentRun` calls it when a run starts, and an adapter
 * calls it on the agent's call path in production (never at import). `agent` sends one only.
 */
export function sendToolCatalogs(agent?: string): void {
  for (const [name, tools] of outside) {
    if (agent !== undefined && name !== agent) continue;
    if (name === "") declareRunTools([...tools.values()]);
    else sendAgentCatalog(name, [...tools.values()]);
  }
}

/**
 * Inside a run, fail with `override_unsupported` when the run sets a description for a tool that
 * `ratelTools` wrapped outside a run (of `agent`, or of every agent) and that description is not
 * the tool's own: the model cannot see it. An adapter whose serve never wraps the tools again
 * (a graph built at start-up) calls it when the run starts, before any tool runs.
 */
export function refuseOutsideDescriptions(agent?: string): void {
  const run = activeRun();
  if (!run) return;
  for (const [name, tools] of outside) {
    if (agent !== undefined && name !== agent) continue;
    for (const tool of tools.values()) {
      const wanted = run.tools[tool.name]?.description;
      if (typeof wanted === "string" && wanted !== tool.description) {
        throw new ToolCallError(
          "override_unsupported",
          `The run sets a description for the tool ${tool.name}, and the tool was wrapped before the run, so the model cannot see it. Build the agent inside the run, or leave the description out.`,
        );
      }
    }
  }
}

/** @internal For tests: forget which catalogs went out, and the tools wrapped outside a run. */
export function resetAgentCatalogs(): void {
  sentHashes.clear();
  outside.clear();
}

function definitionOf(tool: DeclaredToolDefinition): DeclaredToolDefinition {
  const definition: DeclaredToolDefinition = {
    name: tool.name,
    description: tool.description ?? "",
  };
  if (tool.inputSchema !== undefined) definition.inputSchema = tool.inputSchema;
  return definition;
}

// JSON with sorted object keys, so the same catalog always hashes the same.
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}
