# @ratel-ai/eve

Make an [eve](https://www.npmjs.com/package/eve) agent a Ratel sandbox. You add one line to the eve
channel and write no HTTP client, no start script and no second process.

```bash
npm install @ratel-ai/eve @ratel-ai/sdk
npx @ratel-ai/cli init        # writes ratel.yaml, the Dockerfile and ratel.fakes.json
```

## The one line

```ts
// agent/channels/eve.ts
import { ratelSandbox } from "@ratel-ai/eve/auth";
import { localDev, vercelOidc } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

export default eveChannel({ auth: [ratelSandbox(), vercelOidc(), localDev()] });
```

`ratelSandbox()` admits only the adapter of the same container. The adapter starts eve with a
random token in `RATEL_EVE_TOKEN`, and only that token gets in. It may stub tools. Outside a
sandbox (`eve dev`, Vercel) it admits nobody, and the next authenticators decide.

## The image

```dockerfile
RUN ./node_modules/.bin/eve build
CMD ["./node_modules/.bin/ratel-eve"]
```

`ratel-eve` starts `eve start` on a private port and answers the Ratel run contract
(`protocol/sandbox/v1`) on `$PORT`. If eve stops, the container stops too. On SIGTERM in a run container of Ratel, eve sends its spans, then the container ends. Each run is one eve session:

- The input is a string, `{ "message": "..." }` or `{ "messages": [...] }` with one user message
  (a session starts from one message, so a history fails with `invalid_input`). The output is
  `{ reply }`, plus `data` when the turn has structured output.
- The agent's tools, from eve's info (`GET /eve/v1/info`), go in the run response's
  `declaredTools`.
- eve cannot change a tool's description: a run that sets one other than the tool's own fails
  with `override_unsupported` before the session starts.
- Each tool call goes in the run response with the mode that answered it. The model usage goes
  there too.
- The traceparent of the run reaches eve, so its spans continue the trace of the run.

## Tool modes

Each run sets the mode of each tool. The adapter turns the modes into
[eve tool stubs](https://www.npmjs.com/package/eve) of the session, so a stubbed tool never runs:

| Mode        | What answers                                                                      |
| ----------- | --------------------------------------------------------------------------------- |
| `simulated` | its fake in `ratel.fakes.json`. With no fake the call fails with the code `no_fake` |
| `recorded`  | the fixtures of the run with the same arguments. Other arguments fail with `no_fixture` |
| `live`      | the tool                                                                          |

A tool of the agent that ratel.yaml does not list is `simulated`, so it never runs live unasked. A tool with no `execute` (a provider tool such as `web_search`) runs at the model provider: eve cannot stub it, so the run leaves it as it is.
Stubs address the tools of the root agent. A
subagent's tools run as the subagent decides, so simulate the tool that calls the subagent.

`ratel.fakes.json` maps a tool name to the JSON that the tool returns. `null` is no fake yet (the
placeholder that `ratel init` writes), so the call fails with `no_fake`:

```json
{ "generate_image": { "url": "https://example.com/draft.png", "caption": "A draft" } }
```

A fake is one fixed answer for every call of the tool, whatever its arguments. For answers that
depend on the arguments, run the tool `recorded`: the fixtures of a run match the arguments.

## A custom output

For another output, write `ratel.serve.ts` and run it instead of `ratel-eve`. `ratel init` sees it
and uses `CMD ["node", "ratel.serve.ts"]`:

```ts
import { readFakes, serve } from "@ratel-ai/eve";

await serve({
  fakes: readFakes(),
  output: ({ reply, calls }) => ({ reply, images: calls.map((call) => call.output) }),
});
```

`serve` also takes `message` (input to the first message), `url` (an eve server that already
runs), `command`, `cwd` and `startupTimeoutMs`. `fakes` is the object of `ratel.fakes.json`, or a
list of `fake(name, json)`: eve answers a fake through a tool stub, so a fake is JSON, never a
function.

See [`examples/sandbox-eve-agent`](../../../examples/sandbox-eve-agent) for an agent that is tested
in each mode.
