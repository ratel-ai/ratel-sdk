# Changelog

All notable changes to `@ratel-ai/cli` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- `ratel push` always sends the checked-out local branch as `git.branch`. The `RATEL_PUSH_LOCAL_BRANCH` switch is removed.

### Added

- `RATEL_PUSH_LOCAL_BRANCH=1` (opt-in, off by default): `ratel push` sends the checked-out local branch as `git.branch`, so Ratel can name the version by its branch. It sends no branch on a detached HEAD, and nothing of git outside a git checkout. With `--ci`, the branch of the job wins, as before. Ratel servers that do not read the branch ignore it. A later release removes the switch and always sends the branch.

## [0.6.0] - 2026-12-14

### Added

- `ratel connect` sends the name to suggest for a new project (the `name` of `package.json`, else the folder), and prints `Continue: <link>` (`onboardingUrl` in `--json`) when Ratel gives the project's onboarding.

## [0.5.0] - 2026-12-11

### Added

- `ratel connect [RC-XXXXXXXX | --code RC-XXXXXXXX] [--url ratel] [--env-file .env] [--no-browser] [--json]`: get a project key from Ratel and write `RATEL_API_KEY` and `RATEL_BASE_URL` to `.env`, keeping its other lines, and add the file to `.gitignore`. With a connect code it claims the code; without one it runs the device flow (it opens the approval page in the browser, or prints the address and the code with `--no-browser`, in CI or over SSH). It then sends a test trace and prints its link. The key is never printed, in text, `--json` or errors.

### Fixed

- A request to Ratel that gets no answer in time names the request and the wait (`GET /api/v1/sandboxes/versions/… did not answer in 30 s`), in place of `The operation was aborted due to timeout`. The same for `ratel connect`, `ratel guide` and `ratel init`.

## [0.4.0] - 2026-12-04

This is the first release of the `ratel` CLI from `ratel-ai/ratel-sdk`. It is a breaking release: it replaces the tool that had this package name before.

### Breaking changes

- **From 0.4.0, `@ratel-ai/cli` is the Ratel sandbox and evals CLI** (`ratel init`, `ratel doctor`, `ratel push`, `ratel run`, `ratel eval`, `ratel guide`). The earlier versions (0.2.0 and lower, 0.3.0-rc.1 and 0.3.0-rc.2) were the MCP gateway CLI from the repository `ratel-ai/ratel`, and they are deprecated on npm. The commands of that tool are not in this package, and the bin name `ratel` is the same. If you use the MCP gateway CLI, pin `@ratel-ai/cli@0.2.0`. There is no 0.3.0.
- **Node.js 22 or later is necessary** (`engines.node` is `>=22.0.0`).
- `RATEL_BASE_URL` is required. `ratel push`, `ratel run` and `ratel eval run` no longer fall back to `https://app.ratel.sh/api/v1`: with no `RATEL_BASE_URL` they stop with a usage error that names it, before any work.

### Added

- `ratel init [folder | -f ratel.yaml] [--ci] [--force] [--print-prompt] [--json]`: read the agent in the folder and write `ratel.yaml`, a Dockerfile and the eval entry: `ratel-eve` and `ratel.fakes.json` for eve, `ratel.serve.ts` with `serve(agent, { fakes })` of the framework's adapter for the Vercel AI SDK, Mastra, OpenAI Agents and LangGraph, and a command-mode setup for Python. Every tool it finds starts `simulated`, and it lists secret names only, never values. Files that exist are kept unless `--force`.
- `ratel init` writes `.claude/skills/ratel-lift/SKILL.md` from the lift skill of the Ratel of `RATEL_BASE_URL` (`GET /evals/setup-guide?skill=ratel-lift`), with the same keep and `--force` rules as its other files. Without `RATEL_API_KEY` or `RATEL_BASE_URL` it asks Ratel nothing; then, or from a Ratel without the skill, it says why in the next steps.
- `ratel doctor [-f ratel.yaml] [--no-run] [--platform os/arch] [--json]`: checks a sandbox before a push. Its `run` check starts the image with the secrets of `ratel.yaml` unset, runs `input.example` with every tool simulated, and fails on a failed run, a `no_fake` call, a `live` call, or a tool of `ratel.yaml` that the run neither declares nor calls.
- `ratel guide evals [--json]`: print the evals setup guide of the Ratel of `RATEL_BASE_URL` (`GET /api/v1/evals/setup-guide`, the same text as the MCP tool `evals_setup_guide`). Without `RATEL_API_KEY` or `RATEL_BASE_URL` it stops with a usage error before any call. A server without the route exits 3 with a link to the docs.
- Each request to Ratel (`push`, `run`, `eval`) sends `User-Agent: ratel-cli/<version> node/<major>`. An upload to a storage host does not carry it.
- `ratel init --ci`: also write `.github/workflows/ratel.yml` from `templates/ratel.yml` (a `push` job with `ratel push --ci` on each pull request and push to main, which skips fork and Dependabot pull requests, and an `evals` job with `ratel eval run --compare-baseline` on main, on the version that the commit pushed), or print `templates/setup-prompt.md` for a coding agent. It does not replace an existing workflow without `--force`. The templates ship in the package.
- `ratel push`: validate `ratel.yaml`, build (or take) the Docker image of an agent, upload it to Ratel as a gzip tarball with the parsed `ratel.yaml`, and wait for the smoke check of the version.
- `ratel run --local`: start the image with local Docker and send one request per the run contract `protocol/sandbox/v1` (HTTP mode or command mode). A contract error prints the container logs and the exact error.
- `ratel run`: run the newest ready version of the agent on Ratel and print the output.
- `ratel eval run` and `ratel eval baseline pin`, with the exit codes and the `--json` document of the earlier `@ratel-ai/sandbox` CLI. New: `--version` (an image version), `--param name=value` checked against `ratel.yaml`, `--label` and `--name`. The address is `RATEL_BASE_URL` (the API root). `--timeout` ends the wait with exit 4 and `wait_timeout`.
- `ratel eval run` starts one run for each eval (`POST /evals/runs`), or one run of each `--eval` (one name: `POST /evals/{eval}/runs`), and waits for each. The exit codes do not change: with more runs, the exit code is the highest of the runs (a refused eval is 3). `--json` of one run is the document of one run, as before (with the additive `note` and the new fields of the experiment). With more runs it is `{ "v": 1, "runs": [{ eval, evalId, experimentId, url, note?, exitCode, score, counts, delta, variants, comparison? } or { eval, evalId, error, message, exitCode }], "exitCode" }`.
- `ratel eval run --dataset <name|id>`: the cases of a dataset in place of the cases of each eval, for this run only.
- `ratel eval run --param name=a,b`: a value with commas is a list, sent as `matrix`. Each combination is a variant of the run. More than 12 combinations exit with 3 before any call. The text prints the score of the run and one line for each variant.
- `ratel eval run --compare-baseline` compares each run with the baseline of its eval, and checks the baseline of each eval (`GET /evals/baseline?eval=<evalId>`) before it starts a run.
- `ratel eval run --version <id>` of one sandbox does not apply to an eval of another sandbox: that eval runs on its own sandbox (Ratel decides), and the command prints the `note` of Ratel. It is not a refusal.
