# Ratel sandbox contract: sandbox/v1

> **Experimental preview.** sandbox/v1 may change before it is stable.

The wire contract between an agent image and Ratel. The developer brings a Docker image and
one `ratel.yaml`. Ratel starts a new container for each run, sends one request and reads one
response. The platform, `@ratel-ai/sdk/serve` and the `ratel` CLI build against these schemas.

| Schema | Use |
|---|---|
| `run-request` | The body of `POST /ratel/run` (HTTP mode), or stdin (command mode) |
| `run-response` | The body of a 200 answer (HTTP mode), or a JSON object on stdout (command mode) |
| `error` | The body of each non-200 answer: `{"error": {"code", "message"}}` |
| `ratel-yaml` | The parsed `ratel.yaml` of an agent |
| `create-version.request`, `create-version.response`, `version` | The push API (below) |
| `start-run.request`, `sandbox-run` | The runs API (below) |
| `api-error` | The body of each refused call of the platform API: `{"error": code, "message"}` |

## HTTP mode (default)

The container listens on `$PORT` (`run.port`, default 8080) on all interfaces.

- `GET /ratel/health` answers 200 when the agent can take a run.
- `POST /ratel/run` takes a `run-request` and answers 200 with a `run-response`.
  An invalid request answers 400 with an `error`. A failed run answers 500 with an `error`.

When a run ends, Ratel sends SIGTERM to the container: after the answer, after the timeout of the
run and after a failed health check. The container has 5 seconds to end, then Ratel sends SIGKILL.
The server sends its spans and ends the process as soon as they are sent.

## Command mode

`run.mode: command` with `run.command` (exec form). Ratel starts the container with the
command, writes the `run-request` JSON on stdin and closes stdin. When the command exits 0,
stdout is the answer: a JSON object with `output` is a `run-response`, and any other text is the
output as a string. An exit code other than 0 is a failed run, and Ratel keeps stderr as the
logs. Command mode has no tool control. Ratel stops this container in the same way: a command that
runs longer than the timeout gets SIGTERM, possibly more than one time, and SIGKILL after 5 seconds.

## Environment

Ratel starts each container with the values of the secrets of `ratel.yaml` as environment
variables, and sets `RATEL_SECRET_NAMES` to their names, separated by commas. A server never
returns the value of a secret: `@ratel-ai/sdk/serve` redacts them from each response.

`RATEL_SECRET_NAMES` is set in every run container and smoke check container, also when it is
empty. Ratel also sets `RATEL_BASE_URL` (the API root, with `/api/v1`) and `RATEL_API_KEY` (the
token of the run). The tools hook of `@ratel-ai/sdk/tools` and `ratel_ai.tools` takes a process
as a run container when `RATEL_SECRET_NAMES` is defined and `RATEL_BASE_URL` is set. Only there
does a simulated tool without a fake call `POST $RATEL_BASE_URL/sandbox-runs/<runId>/simulate`.
A local process with only `RATEL_BASE_URL` and `RATEL_API_KEY` set gets `no_fake`. `ratel run
--local` sets `RATEL_SECRET_NAMES` but not `RATEL_BASE_URL`, so it gets `no_fake` too.

## Request

`{v: 1, runId, input, params, tools: {<name>: {mode, description?}}, fixtures: [{tool, args, result}], traceparent?}`

- `input` and `output` are any JSON. Conversation history belongs in `input`, never in `params`.
- `params` is a flat object of the parameters that `ratel.yaml` declares.
- `traceparent` is a W3C trace context. The run continues that trace.
- `tools.<name>.description`, when present, is the description the model sees for that tool in
  this run, in place of its own. The tools hook (`ratelTools()`, `ratel_tools()`) applies it.

## Tool modes

Each tool has a mode for a run: `simulated` (default), `recorded` or `live`.

- `simulated` answers from the fake handler of the tool. With no fake handler the call fails
  with the code `no_fake`, and the message names the tool. In a run container (see
  [Environment](#environment)), the tools hook asks Ratel's simulator instead.
- `recorded` answers from the fixture with the same tool name and the same normalized
  arguments. With no fixture the call fails with the code `no_fixture`.
- `live` runs the real function.

The response lists each call in `toolCalls` with its mode and its `result` or `error`. When the
agent declares its tools through the tools hook, `declaredTools` lists their definitions
(`name`, `description`, `inputSchema`).

## ratel.yaml

One file for each agent holds the configuration. The Dockerfile holds the environment.

```yaml
name: support-agent
image: { dockerfile: Dockerfile, context: . }   # or { ref: ghcr.io/acme/agent:1.2 }
run: { mode: http, port: 8080, timeoutSeconds: 120 }
input:
  example: { message: Refund order 42 }
params:
  model: { type: enum, options: [claude-sonnet-5-5, claude-haiku-5-5], default: claude-sonnet-5-5 }
  tone: { type: string, default: friendly }
secrets: [ANTHROPIC_API_KEY]          # names only; RATEL_, AWS_ and BOAT_ are reserved
tools:
  lookup_order: { mode: live }
  refund_order: { mode: simulated }
network:
  allow: [api.anthropic.com]
```

Unknown fields are refused, so a typo fails before a build. The default of an `enum`
parameter must be one of its `options`: `verify.mjs` checks this rule in `ratelYamlRules`.
The smoke check of each version runs `input.example` with simulated tools.

## Platform API

The `ratel` CLI calls these routes with a project key (`Authorization: Bearer $RATEL_API_KEY`).
`RATEL_BASE_URL` is the API root, with `/api/v1`. It is required: there is no default.

Push (`ratel push`):

1. `POST /sandboxes/versions` with a `create-version.request`: the parsed `ratel.yaml`, the image
   digest, the git commit and the SHA-256 and size of the tarball. 201 answers a
   `create-version.response` with the upload target. In a GitHub Actions job, `ratel push --ci`
   also sends, in `git`:
   - the repository, the branch, the pull request, the base commit, the title and the author;
   - the diff from the base, at most 512 KiB (`diffTruncated` when larger).

   Ratel records the commit and picks the evals that the diff touches.
2. `PUT <upload.url>` with `upload.headers` sends the gzip of `docker save`. The key goes only
   when `upload.authorize` is true and the URL has the origin of `RATEL_BASE_URL`.
3. `POST /sandboxes/versions/{id}/finalize` queues the preparation and answers 202 with a `version`.
4. `GET /sandboxes/versions/{id}` answers the `version`. Its status goes `uploaded`, `preparing`,
   then `ready` or `failed`. `smoke` holds the result of the smoke check, with the container logs
   and the contract error when it failed.

Runs (`ratel run`):

- `POST /sandbox-runs` with a `start-run.request` runs the newest ready version of `name` (or
  `versionId`) and answers 202 with a `sandbox-run`.
- `GET /sandbox-runs/{id}` answers the `sandbox-run`. Its status goes `queued`, `running`, then
  `completed` (with `output`, `toolCalls`, `usage`) or `failed` (with `error` and `logs`).

The client sends no redirect: a redirect is an error, so the key never goes to another origin.

## Compatibility

A receiver of a request or a response ignores fields that it does not know. New optional
fields are additive in v1. A change to the meaning of a field needs a new major version.

## Conformance

`conformance/vectors.json` lists valid and invalid documents for each schema. An invalid
vector names the JSON pointer of its first error. `node protocol/sandbox/v1/verify.mjs` checks
them with Node built-ins only, and the CI job `protocol` runs it. The SDK and the CLI import
`validate(schema, document)` from `verify.mjs`, so they report the same paths.
