import type { DeclaredToolDefinition } from "./contract.js";

// The tools that this process declared through the tools hook, by name. A run response lists
// them, so a sandbox with no telemetry exporter still declares its tools to the eval run.
const declared = new Map<string, DeclaredToolDefinition>();
let version = 0;

/** @internal Keep the definition of a declared tool. A later definition of the same name wins. */
export function keepDeclaredTool(definition: DeclaredToolDefinition): void {
  declared.set(definition.name, definition);
  version += 1;
}

/** @internal Grows each time a definition is kept: a flush with no change can skip. */
export function declaredToolsVersion(): number {
  return version;
}

/** The definitions that this process declared through the tools hook, sorted by name. */
export function declaredTools(): DeclaredToolDefinition[] {
  return [...declared.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((definition) => ({ ...definition }));
}

/** @internal For tests: forget every declared tool. */
export function clearDeclaredTools(): void {
  declared.clear();
  version += 1;
}
