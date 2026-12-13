import { hostname } from "node:os";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { openBrowser } from "./browser.js";
import { connect, connectReport, DEFAULT_CONNECT_URL } from "./connect.js";
import type { Docker } from "./docker.js";
import { doctor, doctorReport } from "./doctor.js";
import { type CliError, EXIT, toCliError, UsageError } from "./errors.js";
import { evalCommand } from "./eval/command.js";
import { guide, guideExit, guideReport, liftSkill } from "./guide.js";
import { init, initReport } from "./init.js";
import { mcpAdd, mcpAddReport, type RunCommand, runCommand } from "./mcp-add.js";
import { push, pushExit, pushReport } from "./push.js";
import { failureReport, localExit, remoteExit, runLocal, runRemote, runReport } from "./run.js";

/** What the CLI reads and writes. The tests give fakes. */
export interface MainIo {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  docker: Docker;
  sleep: (ms: number) => Promise<void>;
  /** The folder of the command. Default: the folder of the process. */
  cwd?: string;
  /** Open an address in a browser (`ratel connect`); `false` when none could open. */
  openBrowser?: (url: string) => Promise<boolean>;
  /** The name of this machine, sent with `ratel connect`. Default: the host name. */
  hostname?: string;
  /** Run a client's own command (`ratel mcp add`). Default: the real one. */
  run?: RunCommand;
}

export const USAGE = `Usage:
  ratel connect [RC-XXXXXXXX | --code RC-XXXXXXXX] [--url ratel] [--env-file .env] [--no-browser]
                [--json]
  ratel mcp add [--client claude-code|codex|cursor|vscode] [--scope local|project|user] [--url ratel]
                [--json]
  ratel doctor [-f ratel.yaml] [--no-run] [--platform os/arch] [--json]
  ratel guide evals [--json]
  ratel push [-f ratel.yaml] [--image ref] [--platform os/arch] [--no-wait] [--timeout seconds]
             [--ci] [--json]
  ratel run --local [-f ratel.yaml] [--image ref] [--input json|@file] [--param name=value]...
                    [--tool name=mode]... [--fixtures @file] [--json]
  ratel run [-f ratel.yaml] [--version id] [--input json|@file] [--param name=value]...
            [--tool name=mode]... [--json]
  ratel init [folder | -f ratel.yaml] [--ci] [--force] [--print-prompt] [--json]
  ratel eval run --help
  ratel eval baseline pin <experiment-id> [--json]

Push the Docker image of an agent to Ratel, or run one input on this machine or on Ratel.
ratel.yaml holds the configuration of the agent (protocol/sandbox/v1).

Environment:
  RATEL_API_KEY   a project key of Ratel (push, run without --local)
  RATEL_BASE_URL  the API root of your Ratel, with /api/v1 (required, but for connect)

connect gets a project key from Ratel and writes RATEL_API_KEY and RATEL_BASE_URL to .env (or
--env-file), keeping its other lines, and adds the file to .gitignore. With a connect code from
Ratel it claims the code; without one it opens Ratel in the browser (or, with --no-browser, in
CI or over SSH, prints an address and a code) and waits for the approval. It then sends a test
trace and prints its link, and the link to the project's onboarding when Ratel gives one. It never
prints the key. It asks the Ratel of --url, else of RATEL_BASE_URL, else ${DEFAULT_CONNECT_URL}.

mcp add adds the Ratel MCP server to a coding agent's client (the one running it, or --client)
and says how to sign in. The client signs the person in with OAuth and keeps the token: no key is
written. For Claude Code --scope is local (default), project (a committed .mcp.json) or user. It
adds the Ratel of --url, else of RATEL_BASE_URL (from the environment or .env), else app.ratel.sh.

--ci, in a GitHub Actions job, also sends the repository, the branch, the pull request, the base
commit and the diff, so Ratel runs the evals the change touches.

init reads the agent in the folder (default: the folder of -f) and writes its ratel.yaml, its
Dockerfile and its entry. --ci also writes .github/workflows/ratel.yml (run it from the root of the
repository). It keeps each file that exists, unless --force. --print-prompt prints the setup prompt
for a coding agent and writes nothing. doctor checks them and, unless --no-run, builds the image
for --platform (as push does), starts it with the secrets of ratel.yaml unset and runs
input.example with every tool simulated: a no_fake call, a live call or a tool that is neither
declared nor called fails. It prints secret names only, never a value. guide evals prints the
steps that set up evals for an agent, as the Ratel of RATEL_BASE_URL serves them.

Exit codes: 0 ok, 1 the agent failed, 2 usage or ratel.yaml, 3 Ratel refused, 4 Docker or Ratel unavailable.
`;

const OPTIONS = {
  file: { type: "string", short: "f", default: "ratel.yaml" },
  image: { type: "string" },
  platform: { type: "string", default: "linux/amd64" },
  "no-wait": { type: "boolean" },
  ci: { type: "boolean" },
  timeout: { type: "string" },
  json: { type: "boolean" },
  local: { type: "boolean" },
  input: { type: "string" },
  param: { type: "string", multiple: true, default: [] as string[] },
  tool: { type: "string", multiple: true, default: [] as string[] },
  fixtures: { type: "string" },
  version: { type: "string" },
  force: { type: "boolean" },
  "print-prompt": { type: "boolean" },
  "no-run": { type: "boolean" },
  code: { type: "string" },
  url: { type: "string" },
  "env-file": { type: "string", default: ".env" },
  "no-browser": { type: "boolean" },
  client: { type: "string" },
  scope: { type: "string" },
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsOptionsConfig;

type Values = ReturnType<
  typeof parseArgs<{ args: string[]; options: typeof OPTIONS; allowPositionals: true }>
>["values"];

/** Run the CLI. It returns the exit code. */
export async function main(argv: string[], io: MainIo): Promise<number> {
  // `ratel eval` keeps the flags and the exit codes of its own contract (see the README).
  if (argv[0] === "eval") return evalCommand(argv.slice(1), io);
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }));
  } catch (error) {
    return usage(io, (error as Error).message);
  }
  if (values.help || positionals.length === 0) {
    io.stdout(USAGE);
    return values.help ? EXIT.ok : EXIT.usage;
  }
  const [command, ...rest] = positionals;
  const takes =
    command === "init" || command === "guide" || command === "connect" || command === "mcp" ? 1 : 0;
  if (rest.length > takes) return usage(io, `Unexpected argument: ${rest[takes]}`);
  if (command === "init" && rest.length === 1 && argv.some(isFileFlag)) {
    return usage(io, "Give the folder of the agent or -f, not both.");
  }
  const commandIo = {
    env: io.env,
    docker: io.docker,
    sleep: io.sleep,
    progress: (text: string) => io.stderr(text),
  };

  try {
    if (command === "connect") {
      if (rest.length === 1 && values.code !== undefined)
        throw new UsageError("Give the connect code once: as an argument or with --code.");
      const cwd = io.cwd ?? process.cwd();
      const code = rest[0] ?? values.code;
      const result = await connect(
        {
          ...(code === undefined ? {} : { code }),
          ...(values.url === undefined ? {} : { url: values.url }),
          envFile: values["env-file"],
          browser: values["no-browser"] !== true,
        },
        {
          env: io.env,
          cwd,
          hostname: io.hostname ?? hostname(),
          sleep: io.sleep,
          progress: (text) => io.stderr(text),
          openBrowser: io.openBrowser ?? ((url) => openBrowser(url, io.env)),
        },
      );
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : connectReport(result, cwd));
      return EXIT.ok;
    }
    if (command === "mcp") {
      if (rest[0] !== "add") throw new UsageError("The mcp command is ratel mcp add.");
      const result = await mcpAdd(
        {
          ...(values.client === undefined ? {} : { client: values.client }),
          ...(values.scope === undefined ? {} : { scope: values.scope }),
          ...(values.url === undefined ? {} : { url: values.url }),
        },
        { env: io.env, cwd: io.cwd ?? process.cwd(), run: io.run ?? runCommand },
      );
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : mcpAddReport(result));
      return EXIT.ok;
    }
    if (command === "init") {
      const result = init({
        ...(rest[0] === undefined ? {} : { dir: rest[0] }),
        ci: values.ci === true,
        file: values.file,
        force: values.force === true,
        printPrompt: values["print-prompt"] === true,
        cwd: io.cwd ?? process.cwd(),
        ...(values["print-prompt"] === true ? {} : { liftSkill: await liftSkill(io.env) }),
      });
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : initReport(result));
      return EXIT.ok;
    }
    if (command === "doctor") {
      const result = await doctor(
        { file: values.file, run: !values["no-run"], platform: values.platform },
        commandIo,
      );
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : doctorReport(result));
      return result.exit;
    }
    if (command === "guide") {
      const result = await guide(rest[0], io.env);
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : guideReport(result));
      return guideExit(result);
    }
    if (command === "push") {
      const timeout = values.timeout === undefined ? 900 : Number(values.timeout);
      if (!Number.isFinite(timeout) || timeout <= 0)
        throw new UsageError("--timeout must be a number of seconds");
      const result = await push(
        {
          file: values.file,
          image: values.image,
          platform: values.platform,
          wait: !values["no-wait"],
          timeoutMs: timeout * 1000,
          ci: values.ci === true,
        },
        commandIo,
      );
      io.stdout(values.json ? `${JSON.stringify(result)}\n` : pushReport(result));
      return pushExit(result);
    }
    if (command === "run") {
      const options = {
        file: values.file,
        image: values.image,
        input: values.input,
        params: values.param,
        tools: values.tool,
        fixtures: values.fixtures,
        version: values.version,
      };
      if (values.local) {
        const result = await runLocal(options, commandIo);
        if (values.json) io.stdout(`${JSON.stringify(result)}\n`);
        else if (result.response) io.stdout(runReport(result.response));
        if (result.error) io.stderr(failureReport(result.error, result.contractError, result.logs));
        return localExit(result);
      }
      const run = await runRemote(options, commandIo);
      if (values.json) io.stdout(`${JSON.stringify(run)}\n`);
      else if (run.status === "completed")
        io.stdout(`${runReport(run)}${run.url ? `${run.url}\n` : ""}`);
      if (run.status === "failed" && run.error)
        io.stderr(failureReport(run.error, false, run.logs));
      return remoteExit(run);
    }
    return usage(io, `Unknown command: ${command}`);
  } catch (error) {
    return fail(io, toCliError(error), values.json === true);
  }
}

function fail(io: MainIo, error: CliError, json: boolean): number {
  if (json)
    io.stdout(
      `${JSON.stringify({ error: error.code, message: error.message, ...error.details })}\n`,
    );
  io.stderr(`ratel: ${error.message}\n`);
  return error.exit;
}

function usage(io: MainIo, problem: string): number {
  io.stderr(`ratel: ${problem}\n\n${USAGE}`);
  return EXIT.usage;
}

function isFileFlag(arg: string): boolean {
  return arg === "-f" || arg === "--file" || arg.startsWith("--file=") || /^-f./.test(arg);
}
