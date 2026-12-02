import { createHash } from "node:crypto";
import type { DeclaredToolDefinition } from "../serve/contract.js";
import { declareRunTools } from "../serve/scope.js";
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

/** @internal For tests: forget which catalogs went out. */
export function resetAgentCatalogs(): void {
  sentHashes.clear();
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
