import { openAsBlob } from "node:fs";
import {
  PlatformError,
  resolveApiKey,
  resolvePlatformConfig,
  Transport,
} from "@ratel-ai/sdk/platform";
import { CliError, EXIT } from "./errors.js";
import { CLI_USER_AGENT } from "./version.js";

type Env = Record<string, string | undefined>;

/** The upload target of a new version (`create-version.response`). */
export interface UploadTarget {
  method: "PUT";
  url: string;
  headers?: Record<string, string>;
  authorize?: boolean;
}

/** A version on Ratel (`version.schema.json`). */
export interface Version {
  versionId: string;
  name: string;
  status: "uploading" | "uploaded" | "preparing" | "ready" | "failed";
  reason?: string | null;
  smoke?: {
    ok: boolean;
    output?: unknown;
    durationMs?: number;
    logs?: string;
    error?: { code: string; message: string };
  };
  url?: string;
  [key: string]: unknown;
}

/** A run on Ratel (`sandbox-run.schema.json`). */
export interface SandboxRun {
  runId: string;
  versionId: string;
  status: "queued" | "running" | "completed" | "failed";
  output?: unknown;
  toolCalls?: unknown[];
  usage?: Record<string, number>;
  error?: { code: string; message: string };
  logs?: string;
  url?: string;
  [key: string]: unknown;
}

/** The push API and the runs API of `protocol/sandbox/v1`, with the HTTP safety rules. */
export interface PlatformClient {
  createVersion(body: unknown): Promise<{ versionId: string; upload: UploadTarget }>;
  upload(target: UploadTarget, file: string): Promise<void>;
  finalize(versionId: string): Promise<Version>;
  getVersion(versionId: string): Promise<Version>;
  startRun(body: unknown): Promise<SandboxRun>;
  getRun(runId: string): Promise<SandboxRun>;
  /** The text at `path` of the API (a guide in Markdown), or `null` when Ratel has no such page. */
  text(path: string): Promise<string | null>;
}

/**
 * A client for the Ratel of `RATEL_API_KEY` and `RATEL_BASE_URL`. A redirect is an error, and
 * the key goes only to the origin of `RATEL_BASE_URL`. No key: a usage error, before any work.
 */
export function platformClient(env: Env): PlatformClient {
  if (!resolveApiKey({}, env)) {
    throw new CliError(
      "RATEL_API_KEY is not set. Create a project key on your Ratel and set RATEL_API_KEY and RATEL_BASE_URL.",
      EXIT.usage,
      "config",
    );
  }
  if (!env.RATEL_BASE_URL) {
    throw new CliError(
      "RATEL_BASE_URL is not set. Set it to the API root of your Ratel, with /api/v1 (for example http://localhost:3000/api/v1).",
      EXIT.usage,
      "config",
    );
  }
  const config = resolvePlatformConfig({ userAgent: CLI_USER_AGENT }, env);
  const ratelFetch = timeoutsNamed(config.timeoutMs);
  if (!config.apiKey) throw new CliError("RATEL_API_KEY is not set.", EXIT.usage, "config");
  if (!URL.canParse(config.baseUrl)) {
    throw new CliError(`RATEL_BASE_URL is not an address: ${config.baseUrl}`, EXIT.usage, "config");
  }
  const apiKey = config.apiKey;
  const transport = new Transport({
    apiKey,
    baseUrl: config.baseUrl,
    fetch: ratelFetch,
    timeoutMs: config.timeoutMs,
    userAgent: CLI_USER_AGENT,
  });
  const id = (value: string) => encodeURIComponent(value);
  return {
    createVersion: (body) => transport.json("POST", "/sandboxes/versions", { body }),
    finalize: (versionId) =>
      transport.json("POST", `/sandboxes/versions/${id(versionId)}/finalize`, { body: {} }),
    getVersion: (versionId) => transport.json("GET", `/sandboxes/versions/${id(versionId)}`),
    startRun: (body) => transport.json("POST", "/sandbox-runs", { body }),
    getRun: (runId) => transport.json("GET", `/sandbox-runs/${id(runId)}`),
    async text(path) {
      let response: Response;
      let body: string;
      try {
        response = await ratelFetch(`${config.baseUrl.replace(/\/+$/, "")}${path}`, {
          method: "GET",
          headers: { authorization: `Bearer ${apiKey}`, accept: "text/markdown, text/plain" },
          redirect: "error",
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        body = await response.text();
      } catch (error) {
        throw new CliError(
          error instanceof RequestTimeout
            ? error.message
            : `GET ${path} got no answer: ${(error as Error).message}`,
          EXIT.unavailable,
          "network_error",
        );
      }
      if (response.status === 404) return null;
      if (!response.ok) {
        let json: unknown = null;
        try {
          json = JSON.parse(body);
        } catch {
          // Not JSON: the status says enough.
        }
        throw new PlatformError(`GET ${path} answered ${response.status}`, {
          status: response.status,
          code: response.status >= 500 ? "server_error" : "invalid",
          body: json,
        });
      }
      return body;
    },
    async upload(target, file) {
      const toRatel =
        target.authorize === true && new URL(target.url).origin === new URL(config.baseUrl).origin;
      const headers = {
        ...target.headers,
        ...(toRatel ? { authorization: `Bearer ${apiKey}` } : {}),
      };
      // A presigned address has a credential in its query: messages name the path only.
      const where = `${target.method} ${new URL(target.url).pathname}`;
      let response: Response;
      try {
        // The resolved fetch names the CLI only under RATEL_BASE_URL, never to a storage host.
        response = await config.fetch(target.url, {
          method: target.method,
          headers,
          body: await openAsBlob(file),
          redirect: "error",
        });
      } catch (error) {
        throw new CliError(
          `${where} got no answer: ${(error as Error).message}`,
          EXIT.unavailable,
          "network_error",
        );
      }
      if (!response.ok) {
        let body: unknown = null;
        try {
          body = JSON.parse(await response.text());
        } catch {
          // Not JSON: the status says enough.
        }
        throw new PlatformError(`${where} answered ${response.status}`, {
          status: response.status,
          code: response.status >= 500 ? "server_error" : "invalid",
          body,
        });
      }
    },
  };
}

/** Call `read` until `done`, with a pause between calls, or fail after the timeout. */
export async function poll<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  options: {
    intervalMs: number;
    timeoutMs: number;
    sleep: (ms: number) => Promise<void>;
    what: string;
  },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new CliError(
        `${options.what} did not end in ${Math.round(options.timeoutMs / 1000)} s.`,
        EXIT.unavailable,
        "wait_timeout",
      );
    }
    await options.sleep(options.intervalMs);
  }
}

/** A request to Ratel that got no answer in time. Its message names the request and the wait. */
export class RequestTimeout extends Error {
  constructor(method: string, url: string, timeoutMs: number) {
    super(`${method} ${new URL(url).pathname} did not answer in ${Math.round(timeoutMs / 1000)} s`);
    this.name = "RequestTimeout";
  }
}

/** `error` as a {@link RequestTimeout} when it is the timeout of a request, else `error`. */
export function nameTimeout(error: unknown, method: string, url: string, timeoutMs: number) {
  return error instanceof Error && error.name === "TimeoutError"
    ? new RequestTimeout(method, url, timeoutMs)
    : error;
}

/** `fetch` that refuses redirects and names the request when it times out. */
function timeoutsNamed(timeoutMs: number): typeof fetch {
  return async (input, init) => {
    try {
      return await fetch(input, { ...init, redirect: "error" });
    } catch (error) {
      const url = input instanceof Request ? input.url : String(input);
      throw nameTimeout(error, init?.method ?? "GET", url, timeoutMs);
    }
  };
}
