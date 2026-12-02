import { activeRun } from "./scope.js";
import { ToolCallError, type ToolCallInfo } from "./tool.js";

/** The time one simulator request may take. */
const TIMEOUT_MS = 30_000;

/** 501: no simulator model, a retry cannot succeed. 502: the model call failed and was charged. */
const NO_RETRY = new Set([501, 502]);

/** What Ratel's simulator reads besides the call: see {@link simulate}. */
export interface SimulateOptions {
  /** What the tool does, for the simulator model. Ratel's own description of the tool wins. */
  description?: string;
  /** The JSON schema of the tool's input. Ratel's own schema of the tool wins. */
  schema?: unknown;
}

/**
 * A fake handler for {@link tool} that asks Ratel for the simulated answer:
 *
 * ```ts
 * const lookupOrder = tool("lookup_order", { execute: lookup, fake: simulate({ description: "Finds an order." }) });
 * ```
 *
 * In mode `simulated`, the call goes to `POST $RATEL_BASE_URL/sandbox-runs/<runId>/simulate` with
 * the run token (`$RATEL_API_KEY`), which Ratel sets in the container of each run. Ratel answers
 * with a recorded result of the same arguments, else with its model. A request has 30 seconds and
 * one retry after a network error, a timeout or a 5xx, so one call can take a little over 60
 * seconds. A 501 (no simulator model) and a 502 (the model call failed, and was charged) are not
 * retried. A redirect is never followed. Errors (a {@link ToolCallError}):
 * `simulator_budget` when today's budget of the organization is used (429), `no_simulator`
 * outside a run or without the two variables, `simulator_failed` for any other failure.
 */
export function simulate<A = Record<string, unknown>, R = unknown>(
  options: SimulateOptions = {},
): (args: A, call: ToolCallInfo) => Promise<R> {
  return async (args, call) => {
    const runId = activeRun()?.info.runId;
    const base = process.env.RATEL_BASE_URL?.trim();
    const token = process.env.RATEL_API_KEY?.trim();
    if (!runId || !base || !token) {
      throw new ToolCallError(
        "no_simulator",
        `The tool ${call.name} asks Ratel's simulator, which answers only inside a Ratel run (RATEL_BASE_URL and RATEL_API_KEY set).`,
      );
    }
    const url = `${base.replace(/\/+$/, "")}/sandbox-runs/${encodeURIComponent(runId)}/simulate`;
    const body = JSON.stringify({
      tool: call.name,
      args: args ?? {},
      ...(options.schema === undefined ? {} : { schema: options.schema }),
      ...(options.description === undefined ? {} : { description: options.description }),
    });
    const res = await postWithRetry(url, token, body, call.name);
    const parsed: unknown = await res.json().catch(() => null);
    const answer =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { result?: unknown; error?: string; message?: string })
        : null;
    if (res.ok && answer && "result" in answer) return answer.result as R;
    const reason =
      typeof answer?.message === "string"
        ? answer.message
        : `Ratel's simulator answered ${res.status}.`;
    if (res.status === 429) {
      throw new ToolCallError(
        "simulator_budget",
        `The tool ${call.name} was not simulated: ${reason}`,
      );
    }
    throw new ToolCallError(
      "simulator_failed",
      `The tool ${call.name} was not simulated: ${reason}`,
    );
  };
}

async function postWithRetry(url: string, token: string, body: string, name: string) {
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // The run token goes to RATEL_BASE_URL only: a redirect is an answer, not a new request.
        redirect: "manual",
      });
      if (res.status < 500 || NO_RETRY.has(res.status) || attempt === 1) return res;
      failure = new Error(`Ratel's simulator answered ${res.status}.`);
      // Free the connection before the retry.
      await res.body?.cancel().catch(() => undefined);
    } catch (error) {
      failure = error;
    }
  }
  const why = failure instanceof Error ? failure.message : String(failure);
  throw new ToolCallError("simulator_failed", `The tool ${name} was not simulated: ${why}`, {
    cause: failure,
  });
}
