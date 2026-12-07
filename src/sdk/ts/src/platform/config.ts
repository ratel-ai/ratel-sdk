/**
 * The one place that resolves where Ratel Platform is and how to authenticate.
 *
 * Every Platform feature (the management client, `attach()`, the publishers, the Tool
 * Picker, intent graph sync and the OTLP resolvers) reads `apiKey` and `baseUrl`
 * through {@link resolvePlatformConfig}, so one env variable moves all of them.
 *
 * There is no default address: the SDK never sends to a hosted Ratel unless `baseUrl`
 * or `RATEL_BASE_URL` names it.
 *
 * This module imports only `errors.ts` and `user-agent.ts` (leaves) from the rest of the Platform code,
 * so any module can import it without an import cycle.
 */

import { PlatformError } from "./errors.js";
import { sdkUserAgent, withUserAgent } from "./user-agent.js";

export const DEFAULT_TIMEOUT_MS = 30_000;

/** Env variable that holds the project API key used when `apiKey` is omitted. */
export const API_KEY_ENV = "RATEL_API_KEY";

/** Env variable that holds the API root used when `baseUrl` is omitted. */
export const BASE_URL_ENV = "RATEL_BASE_URL";

/** A platform feature that an env switch can turn off. */
export type PlatformSwitch = "events" | "intentGraph";

/**
 * The env switch of each feature. The first name wins when it is set. The second
 * is the deprecated name that the SDK still reads.
 */
const SWITCH_ENV: Record<PlatformSwitch, readonly [string, string]> = {
  events: ["RATEL_PLATFORM_EVENTS", "RATEL_CLOUD_EVENTS"],
  intentGraph: ["RATEL_PLATFORM_INTENT_GRAPH", "RATEL_CLOUD_INTENT_GRAPH"],
};

/** The settings that every Ratel Platform feature shares. */
export interface PlatformConfig {
  /** Project API key (`rtl_…`), sent as `Authorization: Bearer <key>`. Defaults to `RATEL_API_KEY`. */
  apiKey?: string;
  /**
   * API root of your Ratel, including the `/api/v1` prefix (for example
   * `http://localhost:3000/api/v1`). Defaults to `RATEL_BASE_URL`. There is no other
   * default: with neither set, `resolvePlatformConfig` throws a `PlatformError`
   * with code `config`.
   */
  baseUrl?: string;
  /** Injectable for testing. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Per-request timeout in ms. Each feature has its own default (30 s for most requests). */
  timeoutMs?: number;
  /**
   * The `User-Agent` sent to `baseUrl`, `ratel-<client>/<version> <runtime>`. Defaults to
   * `ratel-sdk-ts/<version> node/<major>`. The CLI names itself here.
   */
  userAgent?: string;
}

/** A {@link PlatformConfig} with each default applied. `apiKey` stays undefined when no key is set. */
export interface ResolvedPlatformConfig {
  apiKey: string | undefined;
  /** Never ends with a slash. */
  baseUrl: string;
  /** Sends `userAgent` to each address under `baseUrl`, and nothing more to any other host. */
  fetch: typeof fetch;
  timeoutMs: number;
  userAgent: string;
}

type Env = Record<string, string | undefined>;

/**
 * Resolve {@link PlatformConfig} into concrete settings.
 *
 * Precedence for each value: the explicit option, then the env variable
 * (`RATEL_API_KEY`, `RATEL_BASE_URL`), then the default. `baseUrl` has no default:
 * with no option and no `RATEL_BASE_URL` it throws a {@link PlatformError} with code
 * `config` and sends nothing. An empty env value counts as unset. Pure and
 * env-injectable.
 */
export function resolvePlatformConfig(
  options: PlatformConfig = {},
  env: Env = process.env,
): ResolvedPlatformConfig {
  const chosen = options.baseUrl ?? nonEmpty(env[BASE_URL_ENV]);
  if (chosen === undefined) throw missingBaseUrlError();
  const baseUrl = trimTrailingSlashes(chosen);
  const userAgent = options.userAgent ?? sdkUserAgent();
  return {
    apiKey: resolveApiKey(options, env),
    baseUrl,
    fetch: withUserAgent(options.fetch ?? globalThis.fetch, baseUrl, userAgent),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    userAgent,
  };
}

/**
 * The API key of `options`, then `RATEL_API_KEY`, or undefined. Unlike
 * {@link resolvePlatformConfig}, it needs no address.
 */
export function resolveApiKey(
  options: Pick<PlatformConfig, "apiKey"> = {},
  env: Env = process.env,
): string | undefined {
  return options.apiKey ?? nonEmpty(env[API_KEY_ENV]);
}

function missingBaseUrlError(): PlatformError {
  return new PlatformError(
    `No Ratel address: pass baseUrl or set ${BASE_URL_ENV} to the API root of your Ratel, with /api/v1 (for example http://localhost:3000/api/v1)`,
    { status: null, code: "config" },
  );
}

/**
 * Whether the env leaves a platform feature on. `off` (any case, any spaces) turns
 * it off. The `RATEL_PLATFORM_*` name wins when it is set. Else the deprecated
 * `RATEL_CLOUD_*` name applies.
 */
export function platformSwitchOn(feature: PlatformSwitch, env: Env = process.env): boolean {
  const [current, deprecated] = SWITCH_ENV[feature];
  const value = nonEmpty(env[current]) ?? env[deprecated];
  return value?.trim().toLowerCase() !== "off";
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === "" ? undefined : value;
}

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}
