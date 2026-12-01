/**
 * The `User-Agent` that names this client to a Ratel API: `ratel-<client>/<version>`,
 * then the runtime (ADR 0014 of ratel-ai/ratel). The server records it to know which
 * client versions are in use. It goes only to the Ratel base URL, never to another host
 * (a presigned storage address, a model provider).
 *
 * This module imports nothing from the rest of the Platform code.
 */
import { createRequire } from "node:module";

/**
 * The version of `@ratel-ai/sdk`, read from its `package.json`. `src/platform/` and
 * `dist/platform/` both sit two folders under the package root, so the same path works
 * in tests and in the published package, and a release cannot forget to update it.
 * A bundle that moved this file has no `package.json` there: the version is then
 * `unknown`, the server counts the client as unknown, and the import never fails.
 */
export const SDK_VERSION: string = readVersion();

/** `ratel-sdk-ts/<version> node/<major>`. */
export function sdkUserAgent(): string {
  return clientUserAgent("sdk-ts", SDK_VERSION);
}

/** `ratel-<client>/<version>`, then `node/<major>` when the runtime is Node. */
function clientUserAgent(client: string, version: string): string {
  const node = globalThis.process?.versions?.node;
  const runtime = node ? ` node/${node.split(".")[0]}` : "";
  return `ratel-${client}/${version}${runtime}`;
}

/**
 * Wrap `fetchImpl` so that each request under `baseUrl` (same origin, and the base
 * path or below it) carries `userAgent`. A request to any other address goes through
 * as it is. A `User-Agent` that the caller set wins.
 */
export function withUserAgent(
  fetchImpl: typeof fetch,
  baseUrl: string,
  userAgent: string,
): typeof fetch {
  const base = parseUrl(baseUrl);
  const basePath = base?.pathname.replace(/\/+$/, "") ?? "";
  return (input, init) => {
    const target = parseUrl(requestUrl(input));
    const underBase =
      base !== null &&
      target !== null &&
      target.origin === base.origin &&
      (target.pathname === basePath || target.pathname.startsWith(`${basePath}/`));
    if (!underBase) return fetchImpl(input, init);
    return fetchImpl(input, { ...init, headers: addUserAgent(input, init?.headers, userAgent) });
  };
}

function readVersion(): string {
  try {
    const manifest = createRequire(import.meta.url)("../../package.json") as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function parseUrl(url: string): URL | null {
  return URL.canParse(url) ? new URL(url) : null;
}

/** Keep the shape of a plain header object, so callers and fakes still read it as one. */
function addUserAgent(
  input: RequestInfo | URL,
  headers: HeadersInit | undefined,
  userAgent: string,
): HeadersInit {
  if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) {
    const merged = new Headers(
      headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    if (!merged.has("user-agent")) merged.set("user-agent", userAgent);
    return merged;
  }
  const hasOwn = Object.keys(headers).some((name) => name.toLowerCase() === "user-agent");
  return hasOwn ? headers : { ...headers, "user-agent": userAgent };
}
