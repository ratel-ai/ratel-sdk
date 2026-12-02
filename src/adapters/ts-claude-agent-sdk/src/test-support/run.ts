import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";

const handles: ServeHandle[] = [];

/** Stop every sandbox that {@link runOnce} started. */
export async function closeAll(): Promise<void> {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
}

/** One sandbox run: start `serve(agent)`, send one run request, read the response. */
export async function runOnce(
  agent: () => Promise<unknown>,
  tools: RunRequest["tools"],
  extra: Partial<RunRequest> = {},
  // biome-ignore lint/suspicious/noExplicitAny: the run response is JSON.
): Promise<{ status: number; body: any }> {
  const handle = await serve(agent, { port: 0, host: "127.0.0.1" });
  handles.push(handle);
  const request: RunRequest = {
    v: 1,
    runId: "run_1",
    input: {},
    params: {},
    tools,
    fixtures: [],
    ...extra,
  };
  const res = await fetch(`http://127.0.0.1:${handle.port}/ratel/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return { status: res.status, body: await res.json() };
}
