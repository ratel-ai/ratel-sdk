// The end of an image: a real process, a real SIGTERM, and LangSmith tracing to a local receiver.
import { afterEach, expect, it } from "vitest";
import {
  cleanUp,
  DONE_MS,
  receiver,
  startAgent,
} from "../../../sdk/ts/src/test-support/agent-process.js";

afterEach(cleanUp);

const ENTRY = `
import { AIMessage } from "@langchain/core/messages";
import { MessagesAnnotation, StateGraph } from "@langchain/langgraph";
import { serve } from ${JSON.stringify(new URL("./serve.ts", import.meta.url).href)};
const graph = new StateGraph(MessagesAnnotation)
  .addNode("agent", async () => ({ messages: [new AIMessage("Hello.")] }))
  .addEdge("__start__", "agent").addEdge("agent", "__end__").compile();
const { port } = await serve(graph, { port: 0, host: "127.0.0.1" });
setInterval(() => {}, 1000); // an open handle, as a database pool is
console.log("port " + port);
`;

it("sends the LangSmith trace of the run, and ends the process on SIGTERM", async () => {
  const langsmith = await receiver();
  const { run, stop } = await startAgent({
    entry: ENTRY,
    cwd: new URL("..", import.meta.url),
    env: {
      LANGSMITH_TRACING: "true",
      LANGSMITH_ENDPOINT: langsmith.origin,
      LANGSMITH_API_KEY: "test",
    },
  });
  expect((await run()).status).toBe(200);
  // Sent with the answer, not at the end.
  expect(langsmith.text()).toContain('"name":"LangGraph"');
  const end = await stop();
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.ms).toBeLessThan(DONE_MS);
}, 30_000);
