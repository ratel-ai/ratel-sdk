# Changelog

All notable changes to `@ratel-ai/cli` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this package adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Breaking changes

- `RATEL_BASE_URL` is required. `ratel push`, `ratel run` and `ratel eval run` no longer fall back to `https://app.ratel.sh/api/v1`: with no `RATEL_BASE_URL` they stop with a usage error that names it, before any work.

### Added

- `ratel doctor [-f ratel.yaml] [--no-run] [--platform os/arch] [--json]`: checks a sandbox before a push. Its `run` check starts the image with the secrets of `ratel.yaml` unset, runs `input.example` with every tool simulated, and fails on a failed run, a `no_fake` call, a `live` call, or a tool of `ratel.yaml` that the run neither declares nor calls.
- `ratel init` writes `.claude/skills/ratel-lift/SKILL.md` from the lift skill of the Ratel of `RATEL_BASE_URL` (`GET /evals/setup-guide?skill=ratel-lift`), with the same keep and `--force` rules as its other files. Without `RATEL_API_KEY` or `RATEL_BASE_URL` it asks Ratel nothing; then, or from a Ratel without the skill, it says why in the next steps.
- Each request to Ratel (`push`, `run`, `eval`) sends `User-Agent: ratel-cli/<version> node/<major>`. An upload to a storage host does not carry it.
- `ratel init --ci [-f ratel.yaml] [--force] [--print-prompt]`: write `.github/workflows/ratel.yml` from `templates/ratel.yml` (a `push` job with `ratel push --ci` on each pull request and push to main, which skips fork and Dependabot pull requests, and an `evals` job with `ratel eval run --compare-baseline` on main, on the version that the commit pushed), or print `templates/setup-prompt.md` for a coding agent. It does not replace an existing workflow without `--force`. The templates ship in the package.
- `ratel push`: validate `ratel.yaml`, build (or take) the Docker image of an agent, upload it to Ratel as a gzip tarball with the parsed `ratel.yaml`, and wait for the smoke check of the version.
- `ratel run --local`: start the image with local Docker and send one request per the run contract `protocol/sandbox/v1` (HTTP mode or command mode). A contract error prints the container logs and the exact error.
- `ratel run`: run the newest ready version of the agent on Ratel and print the output.
- `ratel eval run` and `ratel eval baseline pin`, with the exit codes and the `--json` document of the earlier `@ratel-ai/sandbox` CLI. New: `--version` (an image version), `--param name=value` checked against `ratel.yaml`, `--label` and `--name`. The address is `RATEL_BASE_URL` (the API root). `--timeout` ends the wait with exit 4 and `wait_timeout`.
- `ratel eval run` starts one run for each eval (`POST /evals/runs`), or one run of each `--eval` (one name: `POST /evals/{eval}/runs`), and waits for each. The exit codes do not change: with more runs, the exit code is the highest of the runs (a refused eval is 3). `--json` of one run is the document of one run, as before (with the additive `note` and the new fields of the experiment). With more runs it is `{ "v": 1, "runs": [{ eval, evalId, experimentId, url, note?, exitCode, score, counts, delta, variants, comparison? } or { eval, evalId, error, message, exitCode }], "exitCode" }`.
- `ratel eval run --dataset <name|id>`: the cases of a dataset in place of the cases of each eval, for this run only.
- `ratel eval run --param name=a,b`: a value with commas is a list, sent as `matrix`. Each combination is a variant of the run. More than 12 combinations exit with 3 before any call. The text prints the score of the run and one line for each variant.
- `ratel eval run --compare-baseline` compares each run with the baseline of its eval, and checks the baseline of each eval (`GET /evals/baseline?eval=<evalId>`) before it starts a run.

### Fixed

- `ratel eval run --version <id>` of one sandbox no longer applies to an eval of another sandbox: that eval runs on its own sandbox (Ratel decides), and the command prints the `note` of Ratel. It is not a refusal.
