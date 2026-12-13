import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { CliError, EXIT, UsageError } from "./errors.js";
import { oneLine } from "./output.js";
import { nameTimeout, RequestTimeout } from "./platform.js";
import { CLI_USER_AGENT, CLI_VERSION } from "./version.js";

type Env = Record<string, string | undefined>;

/** Where `ratel connect` asks when neither `--url` nor `RATEL_BASE_URL` names a Ratel. */
export const DEFAULT_CONNECT_URL = "https://app.ratel.sh/api/v1";

/** The names that `ratel connect` sets in the env file. */
const ENV_NAMES = ["RATEL_API_KEY", "RATEL_BASE_URL"] as const;

export interface ConnectOptions {
  /** A connect code (`RC-` and 8 characters). Without one: the device flow. */
  code?: string;
  /** The Ratel to ask: its API root, or its origin. */
  url?: string;
  /** The env file to write, relative to `cwd`. */
  envFile: string;
  /** Open the browser in the device flow. */
  browser: boolean;
}

export interface ConnectIo {
  env: Env;
  cwd: string;
  hostname: string;
  sleep: (ms: number) => Promise<void>;
  /** Text for the person at the terminal (stderr). */
  progress: (text: string) => void;
  /** Open `url` in a browser; `false` when none could open. */
  openBrowser: (url: string) => Promise<boolean>;
}

/** What `ratel connect --json` prints. It never holds the key. */
export interface ConnectResult {
  project: { id: string; name: string };
  /** The link to the test trace, or `null` when it did not go. */
  traceUrl: string | null;
  /** Why the test trace did not go. */
  traceError?: string;
  /** The absolute path of the env file. */
  envFile: string;
  /** Whether connect added the env file to `.gitignore`. */
  addedToGitignore: boolean;
  /** The project's onboarding in Ratel, when Ratel gives it: where to continue. */
  onboardingUrl?: string;
}

/** The 200 answer of a claim and of an approved device. */
interface Grant {
  apiKey: string;
  baseUrl: string;
  tracesUrl: string;
  project: { id: string; name: string };
  traceUrlTemplate: string;
  onboardingUrl?: string;
}

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  verificationUrlComplete?: string;
  interval: number;
  expiresIn: number;
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

/**
 * `ratel connect`: get a project key from Ratel with a connect code (or, without one, by
 * approving this machine in the browser), write it to the env file, and send a test trace.
 * The key goes to the env file only: no output, error or result holds it.
 */
export async function connect(options: ConnectOptions, io: ConnectIo): Promise<ConnectResult> {
  const code = options.code === undefined ? undefined : connectCode(options.code);
  const api = apiRoot(options.url ?? io.env.RATEL_BASE_URL ?? DEFAULT_CONNECT_URL);
  const envFile = resolve(io.cwd, options.envFile);
  const shown = display(io.cwd, envFile);
  checkWritable(envFile, shown);

  const grant = code
    ? await claim(api, code, io.hostname)
    : await deviceFlow(api, options.browser, io);
  const key = grant.apiKey;
  try {
    writeEnv(envFile, shown, { RATEL_API_KEY: key, RATEL_BASE_URL: grant.baseUrl });
    const addedToGitignore = await ignore(envFile, io.progress);
    const trace = await sendTestTrace(grant);
    if ("error" in trace) {
      io.progress(
        `ratel: the test trace did not go (${trace.error}). The key is in ${shown}: run your agent to send traces.\n`,
      );
    }
    return {
      project: { id: grant.project.id, name: grant.project.name },
      traceUrl: "url" in trace ? trace.url : null,
      ...("error" in trace ? { traceError: trace.error } : {}),
      envFile,
      addedToGitignore,
      ...(grant.onboardingUrl ? { onboardingUrl: grant.onboardingUrl } : {}),
    };
  } catch (error) {
    throw scrub(error, key);
  }
}

/** What `ratel connect` prints. */
export function connectReport(result: ConnectResult, cwd: string): string {
  const file = display(cwd, result.envFile);
  const lines = [
    `Connected to the project ${oneLine(result.project.name)} (${oneLine(result.project.id)}).`,
    `Wrote RATEL_API_KEY and RATEL_BASE_URL to ${file}.`,
  ];
  if (result.addedToGitignore) lines.push(`Added ${basename(result.envFile)} to .gitignore.`);
  lines.push(
    result.traceUrl
      ? `Sent a test trace: ${result.traceUrl}`
      : "The test trace did not go: run your agent to send traces.",
  );
  if (result.onboardingUrl) lines.push(`Continue: ${result.onboardingUrl}`);
  return `${lines.join("\n")}\n`;
}

/** `RC-` and 8 characters, in any case and with or without the dash. */
function connectCode(text: string): string {
  const match = /^RC-?([0-9A-Z]{8})$/.exec(text.trim().toUpperCase());
  if (!match) {
    throw new UsageError(
      "A connect code is RC- and 8 letters or digits (for example RC-7K3M9QXZ). Copy it again from Ratel.",
    );
  }
  return `RC-${match[1]}`;
}

/** The API root of a Ratel: an origin alone gets `/api/v1`. */
function apiRoot(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UsageError(`--url is not an address: ${oneLine(text)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new UsageError(`--url must be an http or https address: ${oneLine(text)}`);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path === "" ? "/api/v1" : path}`;
}

function display(cwd: string, file: string): string {
  const path = relative(cwd, file);
  return path && !path.startsWith("..") && !isAbsolute(path) ? path : file;
}

/** Fail before the code is spent when the env file cannot be written. */
function checkWritable(file: string, shown: string): void {
  try {
    if (!statSync(file).isFile()) throw Object.assign(new Error(), { code: "not a file" });
    accessSync(file, constants.W_OK);
  } catch (error) {
    let reason = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (reason === "ENOENT") {
      try {
        accessSync(dirname(file), constants.W_OK);
        return;
      } catch (dirError) {
        reason = (dirError as NodeJS.ErrnoException).code ?? "unknown";
      }
    }
    throw new CliError(
      `Cannot write ${shown} (${reason}). Nothing was claimed: fix it, or pick another file with --env-file, and run ratel connect again.`,
      EXIT.usage,
      "env_not_writable",
    );
  }
}

/** Set the Ratel lines of the env file, keep every other line. */
function writeEnv(file: string, shown: string, values: Record<(typeof ENV_NAMES)[number], string>) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw envNotWritten(shown, error);
  }
  const lines = text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const done = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    const ours = ENV_NAMES.find((n) => n === name);
    if (!ours) {
      kept.push(line);
    } else if (!done.has(ours)) {
      kept.push(`${ours}=${values[ours]}`);
      done.add(ours);
    }
  }
  for (const name of ENV_NAMES) if (!done.has(name)) kept.push(`${name}=${values[name]}`);
  try {
    writeFileSync(file, `${kept.join("\n")}\n`, { mode: 0o600 });
  } catch (error) {
    throw envNotWritten(shown, error);
  }
}

function envNotWritten(shown: string, error: unknown): CliError {
  const reason = (error as NodeJS.ErrnoException).code ?? "unknown";
  return new CliError(
    `Could not write ${shown} (${reason}). The connect code is spent and the key was not kept: fix the file, create a new code in Ratel and run ratel connect again.`,
    EXIT.failed,
    "env_not_written",
  );
}

/** Add the env file to the `.gitignore` of its folder unless git ignores it already. */
async function ignore(file: string, progress: (text: string) => void): Promise<boolean> {
  const dir = dirname(file);
  const name = basename(file);
  const gitignore = resolve(dir, ".gitignore");
  let text = "";
  try {
    text = readFileSync(gitignore, "utf8");
  } catch {
    // No .gitignore yet.
  }
  const listed = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === name || line === `/${name}`);
  if (listed || (await gitIgnores(dir, name))) return false;
  try {
    writeFileSync(gitignore, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${name}\n`);
    return true;
  } catch (error) {
    progress(
      `ratel: could not add ${name} to .gitignore (${(error as NodeJS.ErrnoException).code ?? "unknown"}). Add it yourself: it holds a key.\n`,
    );
    return false;
  }
}

async function gitIgnores(dir: string, name: string): Promise<boolean> {
  try {
    await promisify(execFile)("git", ["check-ignore", "-q", "--", name], { cwd: dir });
    return true;
  } catch {
    return false;
  }
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const where = `POST ${new URL(url).pathname}`;
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": CLI_USER_AGENT,
        ...headers,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    text = await response.text();
  } catch (error) {
    const named = nameTimeout(error, "POST", url, 30_000);
    throw new CliError(
      named instanceof RequestTimeout
        ? named.message
        : `${where} got no answer: ${oneLine((error as Error).message)}`,
      EXIT.unavailable,
      "network_error",
    );
  }
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON: the status says enough.
  }
  const answer: Answer = {
    status: response.status,
    body: json !== null && typeof json === "object" ? (json as Record<string, unknown>) : {},
    headers: response.headers,
  };
  return answer;
}

/** An error for a refusal of the connect API. It never repeats text from Ratel. */
function refusal(answer: Answer, code: "claim" | "device" | "token"): CliError {
  const { status } = answer;
  if (status === 404)
    return new CliError(
      "This Ratel does not offer ratel connect (an older version, or the feature is off). Create a project key in Ratel and set RATEL_API_KEY and RATEL_BASE_URL.",
      EXIT.refused,
      "connect_unavailable",
    );
  if (status === 429)
    return new CliError(
      "Ratel is limiting connect requests. Wait a minute and run the command again.",
      EXIT.refused,
      "rate_limited",
    );
  if (status === 400 && code === "claim")
    return new CliError(
      "Ratel does not take this connect code. Copy the RC- code again from Ratel.",
      EXIT.usage,
      "invalid_code",
    );
  if (status === 410)
    return code === "claim"
      ? new CliError(
          "This connect code was used or has expired: a code works once, for 15 minutes. Create a new one in Ratel.",
          EXIT.refused,
          "code_expired",
        )
      : new CliError(
          "The approval request expired. Run ratel connect again.",
          EXIT.refused,
          "device_expired",
        );
  if (status === 403 && code === "token" && answer.body.status === "denied")
    return new CliError("The connection was denied in Ratel.", EXIT.refused, "denied");
  if (status === 403)
    return new CliError(
      "Ratel will not create a key for this project now: the organization may not create keys, or the project holds as many as it may. The code is not spent.",
      EXIT.refused,
      "refused",
    );
  if (status >= 500)
    return new CliError(
      `Ratel failed (${status}). Try again in a moment.`,
      EXIT.unavailable,
      "server_error",
    );
  return new CliError(`Ratel refused the request (${status}).`, EXIT.refused, "refused");
}

async function claim(api: string, code: string, host: string): Promise<Grant> {
  const answer = await post(`${api}/connect/claim`, { code, host });
  if (answer.status !== 200) throw refusal(answer, "claim");
  return grantOf(answer.body);
}

async function deviceFlow(api: string, browser: boolean, io: ConnectIo): Promise<Grant> {
  const started = await post(`${api}/connect/device`, {
    client: "ratel-cli",
    host: io.hostname,
    name: projectName(io.cwd),
  });
  if (started.status !== 200) throw refusal(started, "device");
  const device = deviceOf(started.body);

  const opened =
    browser && (await io.openBrowser(device.verificationUrlComplete ?? device.verificationUrl));
  io.progress(
    opened
      ? `Opened Ratel in your browser. Check that it shows the code ${device.userCode}, then approve.\n`
      : `To connect this machine, open ${device.verificationUrl}\nand enter the code ${device.userCode}\n`,
  );
  io.progress("Waiting for the approval...\n");

  let interval = device.interval * 1000;
  let waited = 0;
  for (;;) {
    if (waited + interval > device.expiresIn * 1000)
      throw refusal({ status: 410, body: {}, headers: new Headers() }, "token");
    await io.sleep(interval);
    waited += interval;
    const answer = await post(`${api}/connect/device/token`, { deviceCode: device.deviceCode });
    if (answer.status === 200) return grantOf(answer.body);
    if (answer.status === 428) continue;
    if (answer.status === 429) {
      const retry = Number(answer.headers.get("retry-after"));
      interval = Math.max(interval + 5000, Number.isFinite(retry) ? retry * 1000 : 0);
      continue;
    }
    throw refusal(answer, "token");
  }
}

/** The name to suggest for a new project: the `name` of package.json without its scope, else the folder. */
function projectName(cwd: string): string {
  try {
    const name = (
      JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as { name?: unknown }
    ).name;
    if (typeof name === "string" && name.trim()) return name.trim().replace(/^@[^/]+\//, "");
  } catch {
    // No package.json, or not one with a name.
  }
  return basename(resolve(cwd));
}

function deviceOf(body: Record<string, unknown>): DeviceStart {
  const { deviceCode, userCode, verificationUrl, verificationUrlComplete, interval, expiresIn } =
    body;
  if (
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    !isHttp(verificationUrl) ||
    (verificationUrlComplete !== undefined && !isHttp(verificationUrlComplete))
  )
    throw badAnswer("device");
  return {
    deviceCode,
    userCode: oneLine(userCode),
    verificationUrl: verificationUrl as string,
    ...(verificationUrlComplete
      ? { verificationUrlComplete: verificationUrlComplete as string }
      : {}),
    interval: typeof interval === "number" && interval > 0 ? interval : 5,
    expiresIn: typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 900,
  };
}

function grantOf(body: Record<string, unknown>): Grant {
  const { apiKey, baseUrl, tracesUrl, project, traceUrlTemplate, onboardingUrl } = body;
  const p = project as { id?: unknown; name?: unknown } | undefined;
  if (
    typeof apiKey !== "string" ||
    apiKey === "" ||
    /\s/.test(apiKey) ||
    !isHttp(baseUrl) ||
    !isHttp(tracesUrl) ||
    typeof traceUrlTemplate !== "string" ||
    typeof p?.id !== "string" ||
    typeof p?.name !== "string"
  )
    throw badAnswer("claim");
  return {
    apiKey,
    baseUrl: baseUrl as string,
    tracesUrl: tracesUrl as string,
    project: { id: p.id, name: p.name },
    traceUrlTemplate,
    ...(isHttp(onboardingUrl) ? { onboardingUrl: onboardingUrl as string } : {}),
  };
}

function badAnswer(what: string): CliError {
  return new CliError(
    `Ratel answered the ${what} request with a body this CLI does not know. Update @ratel-ai/cli.`,
    EXIT.unavailable,
    "bad_answer",
  );
}

function isHttp(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === "http:" || protocol === "https:";
}

/** One OTLP/HTTP JSON span with the new key, and the link to its trace. */
async function sendTestTrace(grant: Grant): Promise<{ url: string } | { error: string }> {
  const traceId = randomBytes(16).toString("hex");
  const now = BigInt(Date.now()) * 1_000_000n;
  const body = {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "ratel-cli" } }],
        },
        scopeSpans: [
          {
            scope: { name: "@ratel-ai/cli", version: CLI_VERSION },
            spans: [
              {
                traceId,
                spanId: randomBytes(8).toString("hex"),
                name: "ratel connect test trace",
                kind: 1,
                startTimeUnixNano: String(now - 1_000_000n),
                endTimeUnixNano: String(now),
                attributes: [{ key: "ratel.connect.test", value: { boolValue: true } }],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };
  try {
    const answer = await post(grant.tracesUrl, body, { authorization: `Bearer ${grant.apiKey}` });
    if (answer.status < 200 || answer.status >= 300)
      return { error: `POST ${new URL(grant.tracesUrl).pathname} answered ${answer.status}` };
  } catch (error) {
    return { error: (error as Error).message.replaceAll(grant.apiKey, "[key]") };
  }
  return { url: grant.traceUrlTemplate.replaceAll("{traceId}", traceId) };
}

/** The error with the key taken out of its message. */
function scrub(error: unknown, key: string): unknown {
  if (error instanceof CliError) {
    if (!error.message.includes(key)) return error;
    return new CliError(error.message.replaceAll(key, "[key]"), error.exit, error.code);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CliError(message.replaceAll(key, "[key]"), EXIT.failed, "failed");
}
