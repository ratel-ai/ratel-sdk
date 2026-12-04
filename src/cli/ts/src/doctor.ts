import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError, type LoadedConfig, loadConfig } from "./config.js";
import { EXIT, type ExitCode, toCliError } from "./errors.js";
import { short } from "./output.js";
import type { CommandIo } from "./push.js";
import { type LocalRunResult, runLocal } from "./run.js";

/** The result of one check of `ratel doctor`. */
export interface DoctorCheck {
  id: string;
  status: "ok" | "warn" | "fail";
  /** What it checked, for a person. Never a secret value. */
  message: string;
}

/** What `ratel doctor --json` prints. */
export interface DoctorResult {
  checks: DoctorCheck[];
  /** The run of the `run` check, when it ran. */
  run?: LocalRunResult;
  exit: ExitCode;
}

export interface DoctorOptions {
  file: string;
  /**
   * Run the `run` check: build and start the image with the secrets of ratel.yaml unset, then run
   * input.example with every tool simulated.
   */
  run: boolean;
  /** The platform of the build, as `ratel push` builds it. Default: the platform of Docker. */
  platform?: string;
}

/**
 * `ratel doctor`: what Ratel would find, before a push. The checks of the files come first. The
 * `run` check (ADR 0019) builds and starts the image with the secrets of ratel.yaml unset, runs
 * `input.example` with every tool simulated, and passes when the run answers, no call fails with
 * `no_fake` or runs live, and each tool of ratel.yaml is declared by the run or called in it.
 */
export async function doctor(options: DoctorOptions, io: CommandIo): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const add = (id: string, status: DoctorCheck["status"], message: string) =>
    checks.push({ id, status, message });

  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig(options.file);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    add("config", "fail", error.message);
    return { checks, exit: EXIT.usage };
  }
  const { config, dir } = loaded;
  const tools = Object.keys(config.tools ?? {});
  add(
    "config",
    "ok",
    `ratel.yaml: ${config.name}, ${config.run?.mode ?? "http"} mode, ${tools.length} tool${tools.length === 1 ? "" : "s"}`,
  );

  const image = config.image ?? {};
  let dockerfile: string | undefined;
  if ("ref" in image) {
    add("dockerfile", "ok", `Image ${image.ref}: Ratel pulls it, nothing to build`);
  } else {
    const path = resolve(dir, image.context ?? ".", image.dockerfile ?? "Dockerfile");
    if (existsSync(path)) {
      dockerfile = readFileSync(path, "utf8");
      add("dockerfile", "ok", `Dockerfile: ${image.dockerfile ?? "Dockerfile"}`);
    } else {
      add("dockerfile", "fail", `There is no Dockerfile at ${path}: ratel init writes one`);
    }
  }

  if (dockerfile !== undefined) {
    portCheck(config, dockerfile, add);
    contextCheck(resolve(dir, "context" in image ? (image.context ?? ".") : "."), dockerfile, add);
  }
  secretsCheck(config.secrets ?? [], dockerfile, io.env, add);
  fakesCheck(dir, config, add);
  tracesCheck(dir, add);

  if (checks.some((c) => c.status === "fail")) return { checks, exit: EXIT.failed };
  if (!options.run) return { checks, exit: EXIT.ok };

  // The run check: input.example, every tool simulated, the secrets of ratel.yaml unset.
  let run: LocalRunResult;
  try {
    run = await runLocal(
      {
        file: options.file,
        params: [],
        tools: tools.map((name) => `${name}=simulated`),
        withholdSecrets: true,
        ...(options.platform ? { platform: options.platform } : {}),
      },
      io,
    );
  } catch (error) {
    const cli = toCliError(error);
    add("run", "fail", `The run check did not start: ${cli.message}`);
    return redacted({ checks, exit: cli.exit }, config.secrets ?? [], io.env);
  }
  const timeout = (config.run?.timeoutSeconds ?? 300) * 1000;
  const unset = (config.secrets ?? []).length > 0 ? ", with the secrets of ratel.yaml unset" : "";
  if (run.error) {
    add(
      "run",
      "fail",
      `The run check failed${unset}: ${run.error.code}: ${run.error.message}${run.contractError ? " (a contract error)" : ""}. The entry must answer in simulated mode without the app's secrets`,
    );
  } else if (run.durationMs > timeout) {
    add("run", "fail", `The run check took ${run.durationMs} ms, more than run.timeoutSeconds`);
  } else {
    add(
      "run",
      "ok",
      `run check: input.example answered in ${run.durationMs} ms with every tool simulated${unset}`,
    );
    add("reply", "ok", `Reply: ${short(run.response?.output ?? null)}`);
  }
  if (run.response) toolsCheck(tools, run.response, add);
  const exit = checks.some((c) => c.status === "fail") ? EXIT.failed : EXIT.ok;
  return redacted({ checks, run, exit }, config.secrets ?? [], io.env);
}

/**
 * The result with each value of a declared secret replaced by its name: the reply, an error or
 * the logs of the container may hold one, and doctor prints only names.
 */
function redacted(
  result: DoctorResult,
  secrets: string[],
  env: Record<string, string | undefined>,
): DoctorResult {
  const values = secrets
    .map((name) => [name, env[name]] as const)
    // A value this short would match ordinary text: no real key is.
    .filter((pair): pair is readonly [string, string] => (pair[1]?.length ?? 0) >= 6)
    .sort((a, b) => b[1].length - a[1].length);
  if (values.length === 0) return result;
  let text = JSON.stringify(result);
  for (const [name, value] of values) {
    const encoded = JSON.stringify(value).slice(1, -1);
    text = text.split(encoded).join(`[${name}]`);
  }
  return JSON.parse(text) as DoctorResult;
}

type Add = (id: string, status: DoctorCheck["status"], message: string) => void;

/**
 * The tools of the run check: a call that fails with `no_fake` or runs live fails, and so does a
 * tool of ratel.yaml that the run neither lists in `declaredTools` nor calls (a misspelled name,
 * or a tool the entry never wraps).
 */
function toolsCheck(tools: string[], response: NonNullable<LocalRunResult["response"]>, add: Add) {
  const calls = (response.toolCalls ?? []) as {
    name?: string;
    mode?: string;
    error?: { code?: string };
  }[];
  const declared = ((response as { declaredTools?: { name?: string }[] }).declaredTools ?? []).map(
    (tool) => tool.name,
  );
  const seen = new Set([...declared, ...calls.map((call) => call.name)]);
  const noFake = unique(
    calls.filter((c) => c.error?.code === "no_fake").map((c) => `${c.name}: no_fake`),
  );
  const live = unique(calls.filter((c) => c.mode === "live").map((c) => `${c.name} ran live`));
  const missing = tools.filter((name) => !seen.has(name));
  const otherErrors = unique(
    calls
      .filter((c) => c.error && c.error.code !== "no_fake")
      .map((c) => `${c.name}: ${c.error?.code}`),
  );
  const problems = [
    ...(noFake.length ? [`${noFake.join(", ")} (a simulated tool needs a fake)`] : []),
    ...(live.length ? [`${live.join(", ")} (every tool must be simulated)`] : []),
    ...(missing.length
      ? [
          `not declared by the run nor called: ${missing.join(", ")} (check the name in ratel.yaml, and that the eval entry wraps it)`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    add("tools", "fail", `Tools: ${problems.join("; ")}`);
  } else if (otherErrors.length > 0) {
    add("tools", "warn", `Tool calls failed in the run check: ${otherErrors.join(", ")}`);
  } else {
    add(
      "tools",
      "ok",
      `Tools: ${tools.length} of ratel.yaml declared or called; ${calls.length} call${calls.length === 1 ? "" : "s"}, none failed`,
    );
  }
}

function portCheck(config: LoadedConfig["config"], dockerfile: string, add: Add) {
  if ((config.run?.mode ?? "http") !== "http") {
    add("port", "ok", "Command mode: no port");
    return;
  }
  const port = config.run?.port ?? 8080;
  const exposed = [...dockerfile.matchAll(/^\s*EXPOSE\s+(.+)$/gim)].flatMap((m) =>
    m[1].split(/\s+/).map((p) => Number.parseInt(p, 10)),
  );
  if (exposed.length === 0) add("port", "ok", `Port ${port} (the Dockerfile exposes none)`);
  else if (exposed.includes(port)) add("port", "ok", `Port ${port}, exposed by the Dockerfile`);
  else {
    add(
      "port",
      "warn",
      `run.port is ${port}, the Dockerfile exposes ${exposed.join(", ")}. The agent must listen on $PORT (${port})`,
    );
  }
}

function contextCheck(context: string, dockerfile: string, add: Add) {
  if (!/^\s*(COPY|ADD)\s+(--\S+\s+)*\.\s/im.test(dockerfile)) {
    add("context", "ok", "The Dockerfile copies chosen files only");
    return;
  }
  const ignore = existsSync(join(context, ".dockerignore"))
    ? readFileSync(join(context, ".dockerignore"), "utf8")
    : "";
  if (/^\s*\.env(\*|\b)/m.test(ignore))
    add("context", "ok", ".dockerignore keeps .env files out of the image");
  else {
    add(
      "context",
      "warn",
      "The Dockerfile copies the whole folder and .dockerignore does not keep out .env: add .env* to it",
    );
  }
}

function secretsCheck(
  secrets: string[],
  dockerfile: string | undefined,
  env: Record<string, string | undefined>,
  add: Add,
) {
  const baked = secrets.filter((name) =>
    new RegExp(`^\\s*(ENV|ARG)\\s+${name}(\\s*=|\\s+\\S)`, "m").test(dockerfile ?? ""),
  );
  if (baked.length > 0) {
    add(
      "secrets",
      "fail",
      `The Dockerfile sets ${baked.join(", ")}: a secret value must never be in the image. Set it on Ratel`,
    );
    return;
  }
  const missing = secrets.filter((name) => !env[name]);
  if (secrets.length === 0) add("secrets", "ok", "No secrets declared");
  else if (missing.length > 0) {
    add(
      "secrets",
      "warn",
      `Not set on this machine, so ratel run --local gets no value: ${missing.join(", ")}. On Ratel, set them in the Secrets of the sandbox`,
    );
  } else add("secrets", "ok", `Secrets: ${secrets.join(", ")} (names only; set them on Ratel too)`);
}

function fakesCheck(dir: string, config: LoadedConfig["config"], add: Add) {
  const path = join(dir, "ratel.fakes.json");
  if (!existsSync(path)) return;
  let fakes: Record<string, unknown>;
  try {
    fakes = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    add("fakes", "fail", `ratel.fakes.json is not JSON: ${(error as Error).message}`);
    return;
  }
  const declared = config.tools ?? {};
  // The run check simulates every tool, whatever its mode in ratel.yaml.
  const noFake = Object.keys(declared).filter(
    (name) => fakes[name] === undefined || fakes[name] === null,
  );
  const unknown = Object.keys(fakes).filter((name) => !Object.hasOwn(declared, name));
  const problems = [
    ...(noFake.length
      ? [`no fake, so the run check (every tool simulated) gets no_fake: ${noFake.join(", ")}`]
      : []),
    ...(unknown.length
      ? [`fakes of tools that ratel.yaml does not list: ${unknown.join(", ")}`]
      : []),
  ];
  add(
    "fakes",
    problems.length ? "warn" : "ok",
    problems.length
      ? `ratel.fakes.json: ${problems.join("; ")}`
      : "ratel.fakes.json has a fake for each tool",
  );
}

/** Whether the agent sends traces: Ratel links a run to the turn of its trace. */
function tracesCheck(dir: string, add: Add) {
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return;
  let deps: string[] = [];
  try {
    const json = JSON.parse(readFileSync(pkg, "utf8"));
    deps = Object.keys({ ...json.dependencies, ...json.devDependencies });
  } catch {
    return;
  }
  const tracer = deps.find(
    (d) =>
      d === "@ratel-ai/telemetry" ||
      d === "eve" ||
      d.startsWith("@opentelemetry/") ||
      d === "@vercel/otel",
  );
  add(
    "traces",
    tracer ? "ok" : "warn",
    tracer
      ? `Traces: the agent has a tracer (${tracer}). Each run gives it RATEL_BASE_URL and its traceparent`
      : "No tracing found: the runs will have no trace. Add @ratel-ai/telemetry or an OpenTelemetry exporter",
  );
}

/** What `ratel doctor` prints. */
export function doctorReport(result: DoctorResult): string {
  const mark = { ok: "✓", warn: "!", fail: "✗" } as const;
  const lines = result.checks.map((c) => `${mark[c.status]} ${c.message}`);
  const fails = result.checks.filter((c) => c.status === "fail").length;
  const warns = result.checks.filter((c) => c.status === "warn").length;
  lines.push(
    "",
    fails > 0
      ? `${fails} problem${fails === 1 ? "" : "s"} to fix before a push.`
      : warns > 0
        ? `Ready to push, with ${warns} warning${warns === 1 ? "" : "s"}.`
        : "Ready to push.",
  );
  return `${lines.join("\n")}\n`;
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
