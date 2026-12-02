import { type RunRequest, type ServeHandle, serve } from "@ratel-ai/sdk/serve";

const handles: ServeHandle[] = [];

/** Stop every sandbox that {@link runOnce} or {@link track} kept. */
export async function closeAll(): Promise<void> {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
}

/** Keep a sandbox for {@link closeAll}. */
export async function track(started: Promise<ServeHandle>): Promise<ServeHandle> {
  const handle = await started;
  handles.push(handle);
  return handle;
}

/** One sandbox run: start the core `serve(agent)`, send one run request, read the response. */
export async function runOnce(
  agent: () => Promise<unknown>,
  tools: RunRequest["tools"],
  extra: Partial<RunRequest> = {},
  // biome-ignore lint/suspicious/noExplicitAny: the run response is JSON.
): Promise<{ status: number; body: any }> {
  const handle = await track(serve(agent, { port: 0, host: "127.0.0.1" }));
  return post(handle, tools, extra);
}

/** Send one run request to a running sandbox and read the response. */
export async function post(
  handle: ServeHandle,
  tools: RunRequest["tools"],
  extra: Partial<RunRequest> = {},
  // biome-ignore lint/suspicious/noExplicitAny: the run response is JSON.
): Promise<{ status: number; body: any }> {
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
