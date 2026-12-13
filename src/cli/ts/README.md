# @ratel-ai/cli

The `ratel` CLI. Push the Docker image of an agent to Ratel, and run one input on this machine or
on Ratel. The image answers the run contract
[`protocol/sandbox/v1`](../../../protocol/sandbox/v1/README.md), and `ratel.yaml` holds the
configuration of the agent.

```sh
npm install -g @ratel-ai/cli
ratel run --local --input '{"message":"Where is order 42?"}'   # check the contract on this machine
ratel push                                                       # send the image to Ratel
ratel run --input '{"message":"Where is order 42?"}'            # run it on Ratel
```

This CLI is `@ratel-ai/cli` from version 0.4.0. The versions 0.2.0 and lower (and `0.3.0-rc.1`,
`0.3.0-rc.2`) are another tool, the MCP gateway CLI, with the same bin name `ratel`; they are
deprecated. To keep that tool, install `@ratel-ai/cli@0.2.0`. The CLI needs Node.js 22 or later.

You need Docker for `ratel push` and `ratel run --local`. You need a project key of Ratel for
`ratel push` and `ratel run`: `ratel connect` writes one to `.env`.

| Variable | Use |
|---|---|
| `RATEL_API_KEY` | A project key of Ratel (`ratel push`, `ratel run`) |
| `RATEL_BASE_URL` | The API root of your Ratel, with `/api/v1` (for example `http://localhost:3000/api/v1`). Required: no default (but for `ratel connect`) |
| `RATEL_HEALTH_TIMEOUT_MS` | How long `ratel run --local` waits for `GET /ratel/health`. Default 30000 |

## `ratel connect`

```
ratel connect [RC-XXXXXXXX | --code RC-XXXXXXXX] [--url ratel] [--env-file .env] [--no-browser]
              [--json]
```

Gets a project key from Ratel and writes it to `.env`, without printing it.

```sh
npx @ratel-ai/cli connect --code RC-7K3M9QXZ   # a connect code from Ratel
npx @ratel-ai/cli connect                      # approve this machine in the browser
```

1. With a connect code (`RC-` and 8 characters, from Ratel: it works once, for 15 minutes), it
   claims the code at `POST /api/v1/connect/claim`. Without one, it asks for a device code at
   `POST /api/v1/connect/device` (with the name to suggest for a new project: the `name` of
   `package.json` without its scope, else the folder), opens the approval page of Ratel in the
   browser and polls
   `POST /api/v1/connect/device/token` at the interval Ratel gives until you approve, deny, or the
   request expires. With `--no-browser`, in CI (`CI`), over SSH, or on Linux without a display, it
   prints the address of the page and the code to enter there instead.
2. It sets `RATEL_API_KEY` and `RATEL_BASE_URL` in `.env` (or `--env-file`): it replaces the
   lines of those two names and keeps every other line. A new file gets mode `600`. It checks that
   the file can be written before it claims the code.
3. It adds the file to the `.gitignore` of its folder unless git ignores it already, and says so.
4. It sends one test trace with the new key and prints its link in Ratel.
5. When Ratel gives the project's onboarding, it prints `Continue: <link>`.

The key is in no output: not stdout, stderr, `--json`, or an error. `--json` prints
`{"project": {"id", "name"}, "traceUrl", "envFile", "addedToGitignore", "onboardingUrl"?}`; `traceUrl` is `null`
(with `traceError`) when the test trace did not go, and the command still exits 0 because the key
is in `.env`.

It asks the Ratel of `--url` (its API root, or its origin), else of `RATEL_BASE_URL`, else
`https://app.ratel.sh/api/v1`.

| Exit | Error | When |
|---|---|---|
| 2 | `usage`, `invalid_code` | The code is malformed, or Ratel does not take it (400) |
| 2 | `env_not_writable` | The env file cannot be written. Nothing was claimed |
| 1 | `env_not_written` | Writing the env file failed after the claim. The code is spent |
| 3 | `code_expired` | The code was used or is older than 15 minutes (410) |
| 3 | `denied`, `device_expired` | The approval was denied, or expired |
| 3 | `refused` | Ratel will not create a key for the project now (403). The code is not spent |
| 3 | `rate_limited` | Too many requests (429) |
| 3 | `connect_unavailable` | This Ratel has no connect API (404) |
| 4 | `server_error`, `network_error` | Ratel failed or did not answer |

## `ratel mcp add`

```text
ratel mcp add [--client claude-code|codex|cursor|vscode] [--scope local|project|user] [--url ratel]
              [--json]
```

Adds the Ratel MCP server (`<ratel>/api/mcp`) to a coding agent's client and prints how to sign in.
The client signs the person in with OAuth and keeps the token: the command writes no key.

| Client | What it does |
|---|---|
| `claude-code` | `claude mcp add --transport http --scope <scope> ratel <url>`. `--scope` is `local` (default: this folder, for you), `project` (a committed `.mcp.json`) or `user` |
| `codex` | `codex mcp add ratel --url <url>` |
| `cursor` | Adds `ratel` to `mcpServers` in `.cursor/mcp.json`, keeping the other servers |
| `vscode` | Adds `ratel` to `servers` in `.vscode/mcp.json`, keeping the other servers |

Without `--client` it adds the server to the client that runs it, when that one says so in the
environment (Claude Code sets `CLAUDECODE=1`). A server already there with the same address is left
as it is. It adds the Ratel of `--url`, else of `RATEL_BASE_URL` (from the environment, else from
`.env`), else `https://app.ratel.sh`. It reads only `RATEL_BASE_URL` from `.env`.

`--json` prints `{"client", "url", "added", "scope", "file", "signIn"}`.

| Exit | Error | When |
|---|---|---|
| 2 | `usage` | No client given or found, a wrong `--scope`, or a config file that is not plain JSON |
| 3 | `mcp_keys_only` | The MCP server of this Ratel takes project keys, not a sign-in (a self-hosted Ratel) |
| 3 | `server_exists` | Claude Code has another server named `ratel` |
| 1 | `client_failed` | The client's own command failed |
| 4 | `client_missing` | The client's command is not installed |
| 4 | `server_error`, `network_error` | Ratel failed or did not answer |

## `ratel.yaml`

```yaml
name: support-agent
image: { dockerfile: Dockerfile, context: . }   # or { ref: ghcr.io/acme/agent:1.2 }
run: { mode: http, port: 8080, timeoutSeconds: 120 }   # or { mode: command, command: [python, agent.py] }
input:
  example: { message: Where is order 42? }
params:
  model: { type: enum, options: [claude-sonnet-5-5, claude-haiku-5-5], default: claude-sonnet-5-5 }
  tone: { type: string, default: friendly }
secrets: [ANTHROPIC_API_KEY]
tools:
  lookup_order: { mode: live }
  refund_order: { mode: simulated }
network:
  allow: [api.anthropic.com]
```

The CLI checks the file against the schema before it starts Docker. A wrong field stops the
command with its place and its JSON path, for example
`ratel.yaml:5:3: /params/model/options is required`.

## `ratel push`

```
ratel push [-f ratel.yaml] [--image ref] [--platform os/arch] [--no-wait] [--timeout seconds]
           [--ci] [--json]
```

1. Reads and checks `ratel.yaml`, then checks Docker and `RATEL_API_KEY`.
2. Builds the image with `docker build` (`--platform linux/amd64` by default), or takes `--image` or
   `image.ref`.
3. Saves the image with `docker save` and gzip, and reads the git commit of the folder.
4. Creates a version on Ratel with the parsed `ratel.yaml`, uploads the tarball and finalizes it.
5. Waits until the version is `ready` or `failed` (default 900 s; `--no-wait` does not wait).

It prints the version, the image, the commit, the status, the smoke result and a link. When the
smoke check fails, it prints the contract error and the container logs.

| Flag | Use |
|---|---|
| `-f`, `--file` | The `ratel.yaml` (default `./ratel.yaml`) |
| `--image` | Push this image of the local Docker: no build |
| `--platform` | The platform of the build (default `linux/amd64`) |
| `--no-wait` | Do not wait for the smoke check |
| `--timeout` | The longest wait for the smoke check, in seconds (default 900) |
| `--ci` | In a GitHub Actions job: also send the repository, the branch, the pull request, the base commit and the diff (below) |
| `--json` | Print one JSON document: the version, `image`, `git`, `bundle`, `smoke` and `url` |

### `ratel push --ci` in GitHub Actions

Run `ratel push --ci` on each push and pull request, and each commit becomes a version on Ratel.
Ratel reads the diff to run the evals that the change touches. `ratel init --ci` (below) writes the
workflow: [`templates/ratel.yml`](templates/ratel.yml).

`--ci` reads the job's environment (`GITHUB_ACTIONS`, `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`,
`GITHUB_REPOSITORY_ID`, `GITHUB_REPOSITORY`, `GITHUB_HEAD_REF`, `GITHUB_REF_NAME`) and adds these
to `git`:

| Field | A pull request | A push |
|---|---|---|
| `repository` | `{ id, fullName }` | the same |
| `branch` | its head branch | the pushed branch |
| `pullRequest` | its number | `null` |
| `baseCommit` | its base | the branch's previous head (`null` for a new branch) |
| `title`, `author` | its title and author | the commit's first line, the pusher |
| `diff` | `git diff <baseCommit>...<commit>` | the same |

- **Too large:** a diff over 512 KiB, as it is in the JSON body, is left out, with `diffTruncated: true`.
- **Tags:** a push of a tag is a usage error: `--ci` pushes branches.
- **No base:** with no base, or a base git does not have (a shallow clone), there is no diff, and
  Ratel runs every eval.
- **Merge commits:** a pull request's job must check out the pull request's head, not the merge
  commit GitHub checks out by default (`ref:` above). `--ci` stops with a usage error otherwise.
  A push's job must check out the pushed commit (`github.sha`), for the same reason.
- **Forks:** GitHub gives no secrets to a fork's workflow, so a fork's pull request cannot push. The workflow of `ratel init --ci` skips it.
- **Outside Actions:** `--ci` anywhere else is a usage error, and nothing is built.

## `ratel init`

```
ratel init [folder | -f ratel.yaml] [--ci] [--force] [--print-prompt] [--json]
```

It reads the folder of an agent (default: the folder of `-f`, so `.`) and writes what is missing to
run it on Ratel:

| Agent                                         | Files                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| eve                                           | `ratel.yaml`, a Dockerfile that runs `ratel-eve`, `ratel.fakes.json`, the eve channel if there is none |
| Node.js with `serve()` of `@ratel-ai/sdk/serve` | `ratel.yaml`, a Dockerfile that runs the entry (or its `--outfile` bundle) |
| Vercel AI SDK, Mastra, OpenAI Agents, LangGraph | `ratel.yaml`, a Dockerfile, and `ratel.serve.ts` to fill in: `serve(agent, { fakes })` of the framework's adapter |
| Python, pydantic-ai                           | a command-mode `ratel.yaml`, a Dockerfile, and `agent.py` if there is none |

It finds the tools (the files of eve's `agent/tools`, and `tool("name", ...)` calls), and they start
`simulated`. It finds the names of the secrets in `.env.example`, in `process.env` and `os.environ`
reads, and from the model SDKs in the dependencies. It never reads a value. It keeps each file that
exists (a symlink counts) unless you pass `--force`, and it prints what to do next, ending with
`ratel doctor`, `ratel push` and `ratel guide evals`. The adapters are listed in [`src/adapters`](../../adapters/README.md).

With `RATEL_API_KEY` and `RATEL_BASE_URL` set, it also writes `.claude/skills/ratel-lift/SKILL.md`
in the folder where it runs: the lift skill of the Ratel of `RATEL_BASE_URL`, the recipe a coding
agent follows to lift the agent out of its app. Without either variable it asks Ratel nothing.
Then, or from a Ratel that has no lift skill, it writes the other files and says why in the next
steps.

### `--ci`: the GitHub workflow

`ratel init --ci` writes the same files, and `.github/workflows/ratel.yml` too. Run it from the
root of the repository. The workflow comes from [`templates/ratel.yml`](templates/ratel.yml), with
the path of `-f` (or of the folder's `ratel.yaml`) in `RATEL_CONFIG`. The workflow has two jobs:

| Job | When | Command |
|---|---|---|
| `push` | Each pull request and each push to `main` | `ratel push --ci --json -f "$RATEL_CONFIG"` |
| `evals` | Each push to `main`, after `push` | `ratel eval run --version <the pushed version> --compare-baseline -f "$RATEL_CONFIG"` |

Both jobs read the secret `RATEL_API_KEY` of the repository. The workflow reads the code only
(`permissions: contents: read`) and runs one workflow of a branch at a time, so the evals of a
commit on `main` run on the version that this commit pushed. A pull request from a fork or from
Dependabot gets no secrets, so the `push` job skips it. The `evals` job is a CI check: a
regression from the baseline fails it. It is separate from the before/after that Ratel runs on a
pull request.

- **An existing file:** the command keeps `.github/workflows/ratel.yml` (also a symlink), and does
  not write it next to an existing `.github/workflows/ratel.yaml`. Add `--force`.
- **Outside the root:** in a git repository, run it from the root: GitHub reads only the root's
  `.github/workflows`. A `-f` outside the folder of the command is a usage error.
- **Paths:** the path of `ratel.yaml` may hold letters, digits, spaces and `. _ / -` only. GitHub
  would read `${{` as an expression, and a shell would read `$` and quotes.
- **`--print-prompt`:** prints [`templates/setup-prompt.md`](templates/setup-prompt.md) with the
  folder of `-f`, and writes nothing. Give the text to a coding agent: it writes `ratel.yaml` and
  the Dockerfile, exposes the agent with `serve()`, adds the workflow and checks it with
  `ratel run --local`.
- **No agent in the folder:** `--ci` still writes the workflow, and says that it wrote no
  `ratel.yaml`. Without `--ci`, a folder with no agent is a usage error.

## `ratel doctor`

```bash
ratel doctor [-f ratel.yaml] [--no-run] [--platform os/arch] [--json]
```

It finds before a push what Ratel would find after it. First it checks the
files:

| Check      | What it looks at                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------- |
| ratel.yaml | the schema, with the line of a wrong field (exit 2)                                            |
| Dockerfile | that it exists, or the `image.ref`                                                             |
| port       | that `EXPOSE` matches `run.port`                                                               |
| context    | that `COPY . .` does not send `.env` files (`.dockerignore`)                                   |
| secrets    | that no secret is set by `ENV`/`ARG` in the Dockerfile, and which names this machine lacks. It never prints a value |
| fakes      | which tools have no fake in `ratel.fakes.json` (the run check simulates every tool)            |
| traces     | that the agent has a tracer, so runs link to a trace                                           |

Then, unless `--no-run`, it runs the `run` check. It builds and starts the image with the secrets
of `ratel.yaml` unset (even when this shell has them), and runs `input.example` with every tool
simulated. It builds for `--platform`, by default `linux/amd64` like `ratel push`, so it checks
the image that a push sends. It prints the reply. The check fails when:

- the run fails, or takes longer than `run.timeoutSeconds`;
- a tool call fails with `no_fake`, or runs `live`;
- a tool of `ratel.yaml` is neither in the run's `declaredTools` nor called in the run (a
  misspelled name, or a tool the eval entry never wraps).

In the reply, an error or the logs (`--json`), the value of a declared secret shows as its name,
e.g. `[ANTHROPIC_API_KEY]`. It exits 0 when nothing fails (warnings allowed), 1 on a failure, 2
on a wrong `ratel.yaml` and 4 without Docker.

## `ratel guide evals`

```
ratel guide evals [--json]
```

It prints the steps that set up evals for an agent (a dataset from its traces, scorers, a run, a
baseline), as the Ratel of `RATEL_BASE_URL` serves them at `GET /api/v1/evals/setup-guide`: the
same text as its MCP tool `evals_setup_guide`. It needs `RATEL_API_KEY`, a project key with the
`evals:read` scope, and `RATEL_BASE_URL`: without either it stops with a usage error (exit 2)
before any call. A Ratel without the guide (an older version, or evals off for the project)
answers 404: the command says so, prints a link to these docs and exits 3. `ratel init` points at
it in its last step.

## `ratel run --local`

```
ratel run --local [-f ratel.yaml] [--image ref] [--input json|@file] [--param name=value]...
                  [--tool name=mode]... [--fixtures @file] [--json]
```

Builds the image for this machine and sends one request per the contract.

- HTTP mode: starts the container with `$PORT`, waits for `GET /ratel/health`, sends
  `POST /ratel/run`, then removes the container.
- Command mode: starts the container with `run.command`, writes the request on stdin and reads stdout.
  The image needs no Ratel SDK.

The declared secrets go from this shell into the container (`-e NAME`: the value never shows in the
arguments). It prints the output and each tool call with its mode. A failed run, or a contract error
(no health, a body that is not JSON, no `output`, a timeout), prints the exact error and the
container logs.

| Flag | Use |
|---|---|
| `--input` | The input: JSON, else text, or `@file`. Default `input.example` |
| `--param name=value` | A declared parameter. The type of `ratel.yaml` applies. Repeat for more |
| `--tool name=mode` | The mode of a tool: `simulated`, `recorded` or `live`. Repeat for more |
| `--fixtures @file` | A JSON array of `{tool, args, result}` for the tools in mode `recorded` |
| `--json` | Print one JSON document: `mode`, `image`, `request`, `response`, `error`, `logs`, `durationMs` |

## `ratel run`

```
ratel run [-f ratel.yaml] [--version id] [--input json|@file] [--param name=value]... [--tool name=mode]... [--json]
```

Runs the newest ready version of the agent of `ratel.yaml` on Ratel (or `--version`), waits for the
end and prints the output and a link. `--json` prints the run as one JSON document.

## `ratel eval`

```
ratel eval run [--eval name|id]... [--version id|latest] [--dataset name|id] [--trials n]
               [-f ratel.yaml] [--param name=value[,value]...]... [--label label] [--name name]
               [--timeout seconds] [--json] [--no-wait] [--compare-baseline]
ratel eval baseline pin <experiment-id> [--json]
```

A run belongs to one eval. `ratel eval run` starts one run for each eval of the project
(`POST /evals/runs` of [`protocol/evals/v1`](../../../protocol/evals/v1/README.md)), waits for the
end of each and prints the counts of each case, the score of each run and a link. `--eval <name>`
runs only that eval (`POST /evals/{eval}/runs`): give it again for more evals (`evals` of
`POST /evals/runs`). An `--eval` is a name or an id.

- `--version` is the image version (default `latest`: the newest ready version of the sandbox that
  `ratel.yaml` names). A version of another sandbox does not apply to an eval of another sandbox:
  that eval runs on the newest ready version of its own sandbox, and the command prints the `note`
  of Ratel on the error output (`ratel: <eval>: <note>`). It is not a refusal.
- `--dataset` runs the cases of a dataset (its name or its id) in place of the cases of each eval,
  for this run only.
- `--trials` is the trials of each case. Without it, each eval has its own trials.
- `--param` takes a parameter that `ratel.yaml` declares (`./ratel.yaml` or `-f`), and the defaults
  of `ratel.yaml` apply. A value with commas is a list: `--param model=a,b --param depth=1,2` sends
  `matrix: { model: ["a", "b"], depth: [1, 2] }`, and each combination is a variant of the run (here
  4). Each item is typed as a single value is (number, boolean, enum option or string). A run has at
  most 12 combinations: the command refuses more with exit 3 before it calls Ratel. A value without
  commas stays in `params`.
- `--label` runs only the cases with the label, and `--name` names the run.

The line of a run has its score (from 0 to 1 as a percent with one decimal: only a rate of 1 shows
100%), its passed trials of all trials, and its delta against the baseline of its eval in percentage
points, or the reason why it has no delta. With a matrix, one line follows for each variant:

```
eval Refunds: 75% score, 9/12 pass, +8.3 points
  variant 0 (model=a, depth=1): 100% score, 3/3 pass
```

An older Ratel sends no `run`: then the line comes from `evals` of the experiment:
`eval Refunds (v2): 66.7% score, 2/3 pass, +33.3 points`.

`--json` prints one JSON document on the standard output. Its shape depends on the number of runs:

- **One run** (one `--eval`, or a project with one eval): the document of one run, as before. It is
  the experiment, its `params` (and `matrix`), `evals` (each `{ name, score, counts, scorers, delta }`)
  and, with `--compare-baseline`, the `comparison` (verdict, rule and changed cases). The new fields
  of the experiment (`evalId`, `datasetId`, `variants`, `run`, `runDelta`, `runDeltaRefusal`) and the
  `note` of the run are in it when Ratel sends them.
- **More runs**: `{ "v": 1, "runs": [...], "exitCode": n }`, with `params` and `matrix`. Each item of
  `runs` is one eval: `{ eval, evalId, experimentId, url, note?, exitCode, score, counts, delta,
  variants, comparison? }`; a refused eval is `{ eval, evalId, error, message, exitCode: 3 }`; a run
  whose wait or comparison failed has `error` and `message` with its `exitCode`.

With `--no-wait` the command prints the experiment id of each run (one a line) and exits with 0, or
with 3 when Ratel refused an eval.

`--compare-baseline` compares each run with the pinned baseline of its eval, and the verdict gives
the exit code of that run. Before it starts a run, it reads the evals (`GET /evals`) and the baseline
of each eval to run (`GET /evals/baseline?eval=<evalId>`): an eval with no baseline refuses the
command (exit 3) and starts no run. Pin a baseline with `ratel eval baseline pin <experiment-id>`.

`--timeout` is the longest wait for the end of the runs, in whole seconds. The default is
`trials × run.timeoutSeconds + 600`: `trials` is `--trials` (20, the most trials of a case, when not given) and
`run.timeoutSeconds` comes from `ratel.yaml` (300 when not given or with no `ratel.yaml`). Give a
larger `--timeout` for many cases. At the deadline the command exits with 4, and `--json` prints
`{"error": "wait_timeout", "message", "experimentId"}` (in the item of the run, with more runs). The
run can still end on Ratel.

The exit codes of `ratel eval` are a contract of CI gates, and they did not change:

| Code | `ratel eval run` | With `--compare-baseline` |
|---|---|---|
| 0 | Each case passes | `improved` or `unchanged` |
| 1 | A case fails | `regressed` |
| 2 | A case is invalid and none fails | `inconclusive` |
| 3 | Ratel refused the call, or a wrong flag or `ratel.yaml` | the same |
| 4 | Ratel did not answer, its answer is not readable, or the run did not end in `--timeout` | the same |

With more runs, the exit code is the highest code of the runs. A refused eval is 3. One run has the
exit code of one run.

## Try it with the test server

`scripts/test-server.mjs` is a local server of the push, runs and evals API and of the evals setup guide (not Ratel, not
published). It checks each body against the protocol schemas and does real work on this machine:
`docker load` of the uploaded tarball, the smoke check, the runs and the eval trials, each with
`ratel run --local`. It has one eval, `cases`: the cases of the `cases.json` that it gets.

```sh
node src/cli/ts/scripts/test-server.mjs 4580 examples/sandbox-command-agent/cases.json
export RATEL_BASE_URL=http://127.0.0.1:4580/api/v1 RATEL_API_KEY=rtl_test
cd examples/sandbox-command-agent
ratel push && ratel run --input '{"text":"hi"}'
ratel eval run --name baseline && ratel eval baseline pin e_1
ratel eval run --param style=shout --compare-baseline     # regressed: exit 1
ratel eval run --param style=plain,shout --trials 1        # 2 variants of one run
```

## Exit codes of `push` and `run`

| Code | Meaning |
|---|---|
| 0 | The command did what it should |
| 1 | The agent failed: a failed build, a failed smoke check, a failed run or a contract error |
| 2 | A wrong flag or a wrong `ratel.yaml`. Nothing was sent |
| 3 | Ratel refused the call (for example a limit). `--json` prints its refusal |
| 4 | Docker or Ratel is not available: Docker is not installed or not running, or Ratel does not answer |

With `--json`, an error prints one JSON document `{"error": code, "message", ...}` on stdout.
