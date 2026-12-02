const TOOL_FAKE = Symbol.for("@ratel-ai/sdk.tool-fake");

/**
 * The fake of one tool, for the fakes of a run: see {@link fake}. A tool object, or the name of a
 * tool that the code does not hold (an MCP server's, a context function's).
 */
export interface ToolFake {
  /** The tool object, or the tool's name. */
  readonly tool: object | string;
  /**
   * A function of the tool's input that returns its output (or a promise of it), or a fixed
   * output.
   */
  readonly fake: unknown;
}

/**
 * The fake of one tool, for the eval entry: `serve(agent, { fakes: [fake(refundOrder, fn)] })`.
 * `tool` is the tool object, or the name of a tool that the code does not hold. `fn` is a
 * function of the tool's input (and the call, `{ name }`) that returns its output, or a fixed
 * output. Each adapter re-exports it typed from its framework's tools.
 */
export function fake(tool: object | string, fn: unknown): ToolFake {
  const kind = typeof tool;
  if (kind !== "string" && kind !== "function" && (kind !== "object" || tool === null)) {
    throw new TypeError("ratel: fake() takes a tool object or a tool name");
  }
  return Object.freeze({ [TOOL_FAKE]: true, tool, fake: fn }) as ToolFake;
}

/** Whether a value is a fake made by {@link fake}. */
export function isToolFake(value: unknown): value is ToolFake {
  return value !== null && typeof value === "object" && TOOL_FAKE in value;
}

/** @internal The fakes of a run, by tool object and by name. */
export class FakeTable {
  private readonly byName = new Map<string, unknown>();
  private readonly byTool = new Map<object, unknown>();

  constructor(entries: readonly ToolFake[] = []) {
    for (const entry of entries) {
      if (!isToolFake(entry)) throw new TypeError("ratel: each fake must come from fake()");
      if (typeof entry.tool === "string") this.byName.set(entry.tool, entry.fake);
      else this.byTool.set(entry.tool, entry.fake);
    }
  }

  /** The fake of a tool: by its object first, then by its name. */
  find(name: string, tool?: unknown): { fake: unknown } | undefined {
    if (isObject(tool) && this.byTool.has(tool)) return { fake: this.byTool.get(tool) };
    if (this.byName.has(name)) return { fake: this.byName.get(name) };
    return undefined;
  }

  /** Whether the table has a fake for this tool object. */
  hasTool(tool: unknown): boolean {
    return isObject(tool) && this.byTool.has(tool);
  }
}

function isObject(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}
