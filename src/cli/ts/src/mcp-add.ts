import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_CONNECT_URL } from "./connect.js";
import { CliError, EXIT, UsageError } from "./errors.js";
import { oneLine } from "./output.js";
import { CLI_USER_AGENT } from "./version.js";

type Env = Record<string, string | undefined>;

/** The coding agents `ratel mcp add` knows. */
export const MCP_CLIENTS = ["claude-code", "codex", "cursor", "vscode"] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

/** Claude Code's scopes: `local` is this folder for this person, `project` a committed `.mcp.json`. */
const CLAUDE_SCOPES = ["local", "project", "user"] as const;

/** The name the server gets in the client. */
const SERVER_NAME = "ratel";

export interface McpAddOptions {
  client?: string;
  scope?: string;
  /** The Ratel to add: its origin or its API root. */
  url?: string;
}

/** A command the CLI runs (a client's own `mcp add`). `code` 127: the command is not installed. */
export type RunCommand = (
  command: string,
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The real `RunCommand`: no shell, and a missing command is code 127. */
export const runCommand: RunCommand = (command, args) =>
  new Promise((resolveRun) => {
    execFile(command, args, { timeout: 60_000 }, (error, stdout, stderr) => {
      const code =
        error === null
          ? 0
          : (error as NodeJS.ErrnoException).code === "ENOENT"
            ? 127
            : typeof error.code === "number"
              ? error.code
              : 1;
      resolveRun({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

export interface McpAddIo {
  env: Env;
  cwd: string;
  run: RunCommand;
}

/** What `ratel mcp add --json` prints. */
export interface McpAddResult {
  client: McpClient;
  url: string;
  /** False when the client had the same server already. */
  added: boolean;
  /** Claude Code's scope; null for the other clients. */
  scope: string | null;
  /** The config file written, for Cursor and VS Code. */
  file: string | null;
  /** How the person signs in to the server from this client. */
  signIn: string;
}

const CLIENT_NAMES: Record<McpClient, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  vscode: "VS Code",
};

const SIGN_IN: Record<McpClient, string> = {
  "claude-code": "type /mcp, pick ratel, then Authenticate.",
  codex: "run codex mcp login ratel.",
  cursor: "open Cursor Settings › MCP and click Login next to ratel.",
  vscode: "start ratel in .vscode/mcp.json and allow the sign-in.",
};

/**
 * `ratel mcp add`: add the Ratel MCP server to a coding agent's client. The server signs the
 * person in through the client's own OAuth, so no key is written anywhere: the client keeps the
 * token. A Ratel whose MCP server takes project keys only (a self-hosted one) is refused.
 */
export async function mcpAdd(options: McpAddOptions, io: McpAddIo): Promise<McpAddResult> {
  const client = clientOf(options.client, io.env);
  if (options.scope !== undefined && client !== "claude-code")
    throw new UsageError("--scope is for Claude Code only.");
  const scope = options.scope ?? "local";
  if (client === "claude-code" && !(CLAUDE_SCOPES as readonly string[]).includes(scope))
    throw new UsageError(`--scope is one of ${CLAUDE_SCOPES.join(", ")}.`);

  const origin = originOf(options.url ?? io.env.RATEL_BASE_URL ?? envFileBaseUrl(io.cwd));
  const url = `${origin}/api/mcp`;
  await requireBrowserSignIn(origin);

  const base = { client, url, signIn: SIGN_IN[client] };
  switch (client) {
    case "claude-code":
      return { ...base, scope, file: null, added: await addToClaudeCode(url, scope, io.run) };
    case "codex":
      await runClient(io.run, "codex", ["mcp", "add", SERVER_NAME, "--url", url]);
      return { ...base, scope: null, file: null, added: true };
    case "cursor":
      return {
        ...base,
        scope: null,
        ...mergeConfig(resolve(io.cwd, ".cursor/mcp.json"), "mcpServers", { url }),
      };
    case "vscode":
      return {
        ...base,
        scope: null,
        ...mergeConfig(resolve(io.cwd, ".vscode/mcp.json"), "servers", { type: "http", url }),
      };
  }
}

/** What `ratel mcp add` prints. */
export function mcpAddReport(result: McpAddResult): string {
  const name = CLIENT_NAMES[result.client];
  const head = result.added
    ? `Added ratel (${result.url}) to ${name}.`
    : `${name} has ratel (${result.url}) already.`;
  return `${head}\nSign in: ${result.signIn}\n`;
}

function clientOf(given: string | undefined, env: Env): McpClient {
  if (given !== undefined) {
    if ((MCP_CLIENTS as readonly string[]).includes(given)) return given as McpClient;
    throw new UsageError(`--client is one of ${MCP_CLIENTS.join(", ")}.`);
  }
  if (env.CLAUDECODE === "1") return "claude-code";
  throw new UsageError(
    `Name the client with --client (${MCP_CLIENTS.join(", ")}): this terminal does not say which one runs it.`,
  );
}

/** The origin of a Ratel, from its origin or its API root. */
function originOf(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UsageError(`--url is not an address: ${oneLine(text)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new UsageError(`--url must be an http or https address: ${oneLine(text)}`);
  return url.origin;
}

/** `RATEL_BASE_URL` from the folder's `.env`, as `ratel connect` wrote it. No other line is read. */
function envFileBaseUrl(cwd: string): string {
  let text = "";
  try {
    text = readFileSync(resolve(cwd, ".env"), "utf8");
  } catch {
    return DEFAULT_CONNECT_URL;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?RATEL_BASE_URL\s*=\s*["']?([^"'\s]+)["']?\s*$/.exec(line);
    if (match?.[1]) return match[1];
  }
  return DEFAULT_CONNECT_URL;
}

/**
 * The server's OAuth metadata says a person signs in from the browser. A Ratel without it takes
 * project keys only, and this command writes no key.
 */
async function requireBrowserSignIn(origin: string): Promise<void> {
  const metadata = `${origin}/.well-known/oauth-protected-resource/api/mcp`;
  let status: number;
  try {
    const response = await fetch(metadata, {
      headers: { accept: "application/json", "user-agent": CLI_USER_AGENT },
      // A self-hosted console sends an unknown path to its sign-in page: that is no metadata.
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    throw new CliError(
      `${origin} did not answer: ${oneLine((error as Error).message)}`,
      EXIT.unavailable,
      "network_error",
    );
  }
  if (status === 200) return;
  if (status === 404 || (status >= 300 && status < 400))
    throw new CliError(
      `The MCP server of ${origin} takes project keys, not a sign-in: create a key with the MCP scope in the project's settings and add the server with it.`,
      EXIT.refused,
      "mcp_keys_only",
    );
  throw new CliError(
    `${origin} failed (${status}). Try again in a moment.`,
    EXIT.unavailable,
    "server_error",
  );
}

async function runClient(
  run: RunCommand,
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await run(command, args);
  if (result.code === 127)
    throw new CliError(
      `${command} is not installed here: install it, or pick another client with --client.`,
      EXIT.unavailable,
      "client_missing",
    );
  return result;
}

async function addToClaudeCode(url: string, scope: string, run: RunCommand): Promise<boolean> {
  const args = ["mcp", "add", "--transport", "http", "--scope", scope, SERVER_NAME, url];
  const added = await runClient(run, "claude", args);
  if (added.code === 0) return true;
  if (!/already exists/i.test(added.stderr + added.stdout))
    throw new CliError(
      `claude mcp add failed: ${oneLine(added.stderr || added.stdout)}`,
      EXIT.failed,
      "client_failed",
    );
  const existing = await runClient(run, "claude", ["mcp", "get", SERVER_NAME]);
  if (existing.stdout.includes(url)) return false;
  throw new CliError(
    `Claude Code has another server named ratel. Remove it with claude mcp remove ratel -s ${scope}, then run this again.`,
    EXIT.refused,
    "server_exists",
  );
}

/** Add the server to a JSON config file, keeping every other entry. Unreadable: left alone. */
function mergeConfig(
  file: string,
  key: "mcpServers" | "servers",
  server: Record<string, string>,
): { file: string; added: boolean } {
  let config: Record<string, unknown> = {};
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // No file yet.
  }
  if (text !== null && text.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      config = parsed as Record<string, unknown>;
    } catch {
      throw new UsageError(
        `${file} is not plain JSON, so it is left as it is. Add this server to "${key}" yourself: "ratel": ${JSON.stringify(server)}`,
      );
    }
  }
  const servers = (config[key] ?? {}) as Record<string, unknown>;
  if (JSON.stringify(servers[SERVER_NAME]) === JSON.stringify(server))
    return { file, added: false };
  config[key] = { ...servers, [SERVER_NAME]: server };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { file, added: true };
}
