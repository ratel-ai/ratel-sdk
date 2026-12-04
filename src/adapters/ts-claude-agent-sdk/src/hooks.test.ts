import { type HookCallback, type HookInput, tool } from "@anthropic-ai/claude-agent-sdk";
import type { RunRequest } from "@ratel-ai/sdk/serve";
import { ratelTools } from "@ratel-ai/sdk/tools";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { claudeAgentSdk } from "./adapter.js";
import { type Hooks, INTERNAL_TOOLS, ratelHooks } from "./index.js";
import { closeAll, runOnce } from "./test-support/run.js";

afterEach(closeAll);

const base = { session_id: "s", transcript_path: "/tmp/t", cwd: "/tmp" };
const signal = new AbortController().signal;

/** Fire one event of the hooks, as Claude Code does. Returns the first answer. */
async function fire(hooks: Hooks, input: HookInput) {
  const answers = [];
  for (const matcher of hooks[input.hook_event_name] ?? []) {
    for (const callback of matcher.hooks as HookCallback[]) {
      const toolUseId = "tool_use_id" in input ? input.tool_use_id : undefined;
      answers.push(await callback(input, toolUseId, { signal }));
    }
  }
  return answers[0];
}

const pre = (tool_name: string, tool_input: unknown, tool_use_id = "tu_1"): HookInput => ({
  ...base,
  hook_event_name: "PreToolUse",
  tool_name,
  tool_input,
  tool_use_id,
});
const post = (tool_name: string, tool_input: unknown, tool_response: unknown): HookInput => ({
  ...base,
  hook_event_name: "PostToolUse",
  tool_name,
  tool_input,
  tool_response,
  tool_use_id: "tu_1",
});

const bash = { command: "rm -rf build" };

describe("ratelHooks", () => {
  it("does nothing outside a run", async () => {
    expect(await fire(ratelHooks(), pre("Bash", bash))).toEqual({});
  });

  it("lets a built-in tool go ahead in mode live and records its real result", async () => {
    const { body } = await runOnce(
      async () => {
        const hooks = ratelHooks();
        const decision = await fire(hooks, pre("Bash", bash));
        await fire(hooks, post("Bash", bash, { stdout: "done", exitCode: 0 }));
        return decision;
      },
      { Bash: { mode: "live" } },
    );
    expect(body.output).toEqual({});
    expect(body.toolCalls).toEqual([
      { name: "Bash", args: bash, mode: "live", result: { stdout: "done", exitCode: 0 } },
    ]);
  });

  it("records a live call that fails as tool_failed", async () => {
    const { body } = await runOnce(
      async () => {
        const hooks = ratelHooks();
        await fire(hooks, pre("Bash", bash));
        await fire(hooks, {
          ...base,
          hook_event_name: "PostToolUseFailure",
          tool_name: "Bash",
          tool_input: bash,
          tool_use_id: "tu_1",
          error: "exit code 1",
        });
      },
      { Bash: { mode: "live" } },
    );
    expect(body.toolCalls[0]).toMatchObject({
      mode: "live",
      error: { code: "tool_failed", message: "exit code 1" },
    });
  });

  it("denies a built-in tool in mode simulated, the default, and says why", async () => {
    for (const tools of [{ Bash: { mode: "simulated" as const } }, {}] as RunRequest["tools"][]) {
      const { body } = await runOnce(async () => fire(ratelHooks(), pre("Bash", bash)), tools);
      expect(body.output.hookSpecificOutput).toMatchObject({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      });
      expect(body.output.hookSpecificOutput.permissionDecisionReason).toMatch(
        /sets the tool Bash to mode simulated.*runs only in mode live/,
      );
      expect(body.toolCalls).toEqual([
        {
          name: "Bash",
          args: bash,
          mode: "simulated",
          error: { code: "not_live", message: expect.stringContaining("only in mode live") },
        },
      ]);
    }
  });

  it("denies a built-in tool in mode recorded", async () => {
    const { body } = await runOnce(async () => fire(ratelHooks(), pre("WebFetch", { url: "x" })), {
      WebFetch: { mode: "recorded" },
    });
    expect(body.output.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(body.output.hookSpecificOutput.permissionDecisionReason).toMatch(/mode recorded/);
    expect(body.toolCalls[0]).toMatchObject({ mode: "recorded", error: { code: "no_fixture" } });
  });

  it("applies the modes to the tools of an external MCP server by the name the model sees", async () => {
    const name = "mcp__github__create_issue";
    const denied = await runOnce(async () => fire(ratelHooks(), pre(name, { title: "t" })), {});
    expect(denied.body.output.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(denied.body.toolCalls[0].name).toBe(name);

    const live = await runOnce(async () => fire(ratelHooks(), pre(name, { title: "t" })), {
      [name]: { mode: "live" },
    });
    expect(live.body.output).toEqual({});
  });

  it("leaves the in-process tools of the adapter to their own handlers", async () => {
    const { body } = await runOnce(async () => {
      ratelTools(
        [
          tool("refund_order", "Refunds an order.", { id: z.string() }, async () => ({
            content: [],
          })),
        ],
        claudeAgentSdk(),
      );
      return fire(
        ratelHooks({}, { inProcess: ["mcp__shop__refund_order"] }),
        pre("mcp__shop__refund_order", { id: "1" }),
      );
    }, {});
    expect(body.output).toEqual({});
    expect(body.toolCalls ?? []).toEqual([]);
  });

  it("matches in-process tools by the full name the model sees, server and tool", async () => {
    const inProcess = ["mcp__shop__search", "mcp__my__shop__lookup"];
    const { body } = await runOnce(async () => {
      // Another agent of the process wraps a tool named search: it changes nothing here.
      ratelTools([tool("search", "Search.", {}, async () => ({ content: [] }))], claudeAgentSdk());
      const hooks = ratelHooks({}, { inProcess });
      return [
        await fire(hooks, pre("mcp__shop__search", {})),
        await fire(hooks, pre("mcp__my__shop__lookup", {})),
        await fire(hooks, pre("mcp__github__search", { q: "x" }, "tu_2")),
      ];
    }, {});
    expect(body.output[0]).toEqual({});
    expect(body.output[1]).toEqual({});
    expect(body.output[2].hookSpecificOutput.permissionDecision).toBe("deny");
    expect(body.toolCalls).toEqual([
      expect.objectContaining({
        name: "mcp__github__search",
        error: expect.objectContaining({ code: "not_live" }),
      }),
    ]);
  });

  it("lets the internal tools go ahead, unrecorded", async () => {
    expect(INTERNAL_TOOLS).toContain("ToolSearch");
    const { body } = await runOnce(async () => {
      const hooks = ratelHooks();
      return [await fire(hooks, pre("TodoWrite", {})), await fire(hooks, pre("ToolSearch", {}))];
    }, {});
    expect(body.output).toEqual([{}, {}]);
    expect(body.toolCalls ?? []).toEqual([]);

    const strict = await runOnce(
      async () => fire(ratelHooks({}, { internal: [] }), pre("TodoWrite", {})),
      {},
    );
    expect(strict.body.output.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("keeps the hooks it is given, after its own", async () => {
    const mine: HookCallback = async () => ({ systemMessage: "mine" });
    const hooks = ratelHooks({
      PreToolUse: [{ matcher: "Bash", hooks: [mine] }],
      Stop: [{ hooks: [mine] }],
    });
    expect(hooks.PreToolUse).toHaveLength(2);
    expect(hooks.PreToolUse?.[1]?.hooks[0]).toBe(mine);
    expect(hooks.Stop?.[0]?.hooks[0]).toBe(mine);
    expect(Object.keys(hooks).sort()).toEqual([
      "PermissionDenied",
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "Stop",
    ]);
  });
});
