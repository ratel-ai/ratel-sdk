import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk";
import { currentRun, ToolCallError, tool } from "@ratel-ai/sdk/serve";

/**
 * The built-in tools that act only inside the agent (its plan, its to-do list, its subagents, the
 * search for deferred tools). In a run they always go ahead, and they are not in the run response.
 * The tools that a subagent calls still go through the hook.
 */
export const INTERNAL_TOOLS: readonly string[] = [
  "Agent",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "EnterPlanMode",
  "ExitPlanMode",
  "Skill",
];

/** Options of {@link ratelHooks}. */
export interface RatelHooksOptions {
  /** The tools that always go ahead in a run, unrecorded. Default: {@link INTERNAL_TOOLS}. */
  internal?: readonly string[];
  /**
   * The tools of in-process MCP servers that answer their own modes (wrapped with
   * `ratelTools(tools, claudeAgentSdk())`), by the name the model sees:
   * `mcp__<server key>__<tool>`. The hook leaves them to their handlers. Every other MCP tool is
   * live only when the run says so. `serve()` and `withRatel()` set it from their own servers.
   */
  inProcess?: Iterable<string>;
}

/** The hooks of a `query()`: its `options.hooks`. */
export type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/** The hook events that `ratelHooks()` adds to. */
const EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionDenied"] as const;

/**
 * The hooks that apply the sandbox modes to the tools that run inside Claude Code: the built-in
 * tools (`Bash`, `Read`, `WebFetch`...) and the tools of external MCP servers
 * (`mcp__github__create_issue`). Give them to `query()` as `options.hooks`; pass your own hooks
 * as `hooks` and they are kept, after Ratel's.
 *
 * Inside a sandbox run of `serve()`, a tool of this kind goes ahead only when the run sets its
 * mode to `live`. In any other mode (`simulated` is the default) the hook denies the call, and the
 * model reads why: Claude Code runs these tools itself, so a hook cannot answer one with a fake or
 * a fixture without running it. Each call goes in the run response with its mode: a live call
 * with its result, a denied call with the error code `not_live`. The name of such a tool in the
 * run request is the name the model sees.
 *
 * The tools of the in-process MCP servers that `serve()` and `withRatel()` wrap answer their own
 * modes: the hook leaves them alone, matched by server key and tool name (`options.inProcess`).
 * A tool of another server with the same tool name still goes through the hook. The tools of {@link INTERNAL_TOOLS} always go ahead. Outside a
 * run, the hooks do nothing. `serve()` and `withRatel()` add these hooks themselves.
 */
export function ratelHooks(hooks: Hooks = {}, options: RatelHooksOptions = {}): Hooks {
  const internal = new Set(options.internal ?? INTERNAL_TOOLS);
  const inProcess = new Set(options.inProcess ?? []);
  // The live calls that wait for their result, by tool use id.
  const pending = new Map<
    string,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();

  const settle = (id: string | undefined, outcome: { result: unknown } | { error: Error }) => {
    const entry = id === undefined ? undefined : pending.get(id);
    if (!entry || id === undefined) return;
    pending.delete(id);
    if ("error" in outcome) entry.reject(outcome.error);
    else entry.resolve(outcome.result);
  };

  const preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const run = currentRun();
    if (!run) return {};
    const name = input.tool_name;
    if (internal.has(name) || inProcess.has(name)) return {};

    const seen: { mode: "live" | "simulated" | "recorded" } = { mode: "recorded" };
    const call = tool(name, {
      execute: () => {
        seen.mode = "live";
        return new Promise<unknown>((resolve, reject) =>
          pending.set(input.tool_use_id, { resolve, reject }),
        );
      },
      fake: () => {
        seen.mode = "simulated";
        throw new ToolCallError(
          "not_live",
          `Claude Code runs the tool ${name} itself, so it runs only in mode live.`,
        );
      },
    })((input.tool_input ?? {}) as Record<string, unknown>);
    // The call settles later (a live one when Claude Code answers it); its record is all we keep.
    call.catch(() => {});

    if (seen.mode === "live") return {};
    return deny(
      `The sandbox run ${run.runId} sets the tool ${name} to mode ${seen.mode}. ` +
        `This tool runs only in mode live, so it did not run. Go on without it.`,
    );
  };

  const postToolUse: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name === "PostToolUse") {
      settle(input.tool_use_id ?? toolUseId, { result: input.tool_response });
    } else if (input.hook_event_name === "PostToolUseFailure") {
      settle(input.tool_use_id ?? toolUseId, { error: new Error(input.error) });
    } else if (input.hook_event_name === "PermissionDenied") {
      settle(input.tool_use_id ?? toolUseId, {
        error: new Error(`The permission was denied: ${input.reason}`),
      });
    }
    return {};
  };

  const ours: Record<(typeof EVENTS)[number], HookCallback> = {
    PreToolUse: preToolUse,
    PostToolUse: postToolUse,
    PostToolUseFailure: postToolUse,
    PermissionDenied: postToolUse,
  };
  const merged: Hooks = { ...hooks };
  for (const event of EVENTS) {
    merged[event] = [{ hooks: [ours[event]] }, ...(hooks[event] ?? [])];
  }
  return merged;
}

function deny(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}
