import { describe, expect, it } from "vitest";
import {
  API_KEY_ENV,
  OTLP_ENDPOINT_ENV,
  OTLP_LOGS_ENDPOINT_ENV,
  resolveOtlpConfig,
  resolveOtlpLogsConfig,
} from "./config.js";

/** No ambient environment leaks into these cases unless a test opts in. */
const NO_ENV: Record<string, string | undefined> = {};
/** The address of a self-hosted Ratel: the SDK has no default one. */
const BASE = "https://ratel.self.test/api/v1";
const ADDRESS = { RATEL_BASE_URL: BASE };

describe("resolveOtlpConfig — endpoint precedence", () => {
  it("derives the traces route from RATEL_BASE_URL", () => {
    expect(resolveOtlpConfig({}, ADDRESS).url).toBe(`${BASE}/traces`);
  });

  it("throws a config error naming RATEL_BASE_URL when no endpoint and no address is set", () => {
    expect(() => resolveOtlpConfig({}, NO_ENV)).toThrow(/RATEL_BASE_URL/);
  });

  it("needs no address when an endpoint is set", () => {
    expect(
      resolveOtlpConfig({ endpoint: "https://collector.internal/v1/traces" }, NO_ENV).url,
    ).toBe("https://collector.internal/v1/traces");
  });

  it("derives the route from an explicit baseUrl, stripping trailing slashes", () => {
    expect(resolveOtlpConfig({ baseUrl: "https://eu.ratel.sh/api/v1/" }, NO_ENV).url).toBe(
      "https://eu.ratel.sh/api/v1/traces",
    );
  });

  it("lets RATEL_OTLP_ENDPOINT redirect to any OTLP backend", () => {
    const env = { [OTLP_ENDPOINT_ENV]: "https://collector.internal/v1/traces" };
    expect(resolveOtlpConfig({}, env).url).toBe("https://collector.internal/v1/traces");
  });

  it("prefers an explicit endpoint over the environment", () => {
    const env = { [OTLP_ENDPOINT_ENV]: "https://from-env/v1/traces" };
    expect(resolveOtlpConfig({ endpoint: "https://explicit/v1/traces" }, env).url).toBe(
      "https://explicit/v1/traces",
    );
  });

  it("prefers a full endpoint over a baseUrl", () => {
    const resolved = resolveOtlpConfig(
      { baseUrl: "https://eu.ratel.sh/api/v1", endpoint: "https://collector/v1/traces" },
      ADDRESS,
    );
    expect(resolved.url).toBe("https://collector/v1/traces");
  });
});

describe("resolveOtlpConfig — auth precedence", () => {
  it("sends an explicit apiKey as Bearer", () => {
    expect(resolveOtlpConfig({ apiKey: "rtl_explicit" }, ADDRESS).headers).toEqual({
      Authorization: "Bearer rtl_explicit",
    });
  });

  it("falls back to RATEL_API_KEY when no key is passed", () => {
    const env = { ...ADDRESS, [API_KEY_ENV]: "rtl_from_env" };
    expect(resolveOtlpConfig({}, env).headers).toEqual({ Authorization: "Bearer rtl_from_env" });
  });

  it("never lets ambient env clobber an Authorization header the caller set on purpose", () => {
    const env = { ...ADDRESS, [API_KEY_ENV]: "rtl_from_env" };
    const resolved = resolveOtlpConfig({ headers: { Authorization: "Bearer deliberate" } }, env);
    expect(resolved.headers.Authorization).toBe("Bearer deliberate");
  });

  it("detects a caller's Authorization header regardless of casing", () => {
    const env = { ...ADDRESS, [API_KEY_ENV]: "rtl_from_env" };
    const resolved = resolveOtlpConfig({ headers: { authorization: "Bearer deliberate" } }, env);
    expect(resolved.headers).toEqual({ authorization: "Bearer deliberate" });
  });

  it("lets code-level apiKey win over a caller's Authorization header", () => {
    const resolved = resolveOtlpConfig(
      { apiKey: "rtl_explicit", headers: { Authorization: "Bearer stale" } },
      ADDRESS,
    );
    expect(resolved.headers.Authorization).toBe("Bearer rtl_explicit");
  });

  it("carries unrelated headers through untouched", () => {
    const resolved = resolveOtlpConfig({ apiKey: "k", headers: { "x-tenant": "acme" } }, ADDRESS);
    expect(resolved.headers["x-tenant"]).toBe("acme");
  });

  it("sends no Authorization header at all when no key is resolvable", () => {
    expect(resolveOtlpConfig({}, ADDRESS).headers).toEqual({});
  });
});

describe("resolveOtlpConfig — resolved shape", () => {
  it("resolves a traces route, headers and the User-Agent, and nothing else", () => {
    // Traces are the entire destination: Platform reads content capture as span
    // events on the same signal, so there is no second route to resolve.
    expect(Object.keys(resolveOtlpConfig({ apiKey: "k" }, ADDRESS)).sort()).toEqual([
      "headers",
      "url",
      "userAgent",
    ]);
  });
});

describe("resolveOtlpLogsConfig — endpoint precedence", () => {
  it("derives the logs route from RATEL_BASE_URL", () => {
    expect(resolveOtlpLogsConfig({}, ADDRESS).url).toBe(`${BASE}/logs`);
  });

  it("throws a config error naming RATEL_BASE_URL when no endpoint and no address is set", () => {
    expect(() => resolveOtlpLogsConfig({}, NO_ENV)).toThrow(/RATEL_BASE_URL/);
  });

  it("strips trailing slashes from an explicit baseUrl", () => {
    expect(resolveOtlpLogsConfig({ baseUrl: "https://eu.ratel.sh/api/v1/" }, NO_ENV).url).toBe(
      "https://eu.ratel.sh/api/v1/logs",
    );
  });

  it("uses the logs-specific environment endpoint", () => {
    const env = { [OTLP_LOGS_ENDPOINT_ENV]: "https://collector.internal/v1/logs" };
    expect(resolveOtlpLogsConfig({}, env).url).toBe("https://collector.internal/v1/logs");
  });

  it("prefers an explicit endpoint over environment and baseUrl", () => {
    const env = { [OTLP_LOGS_ENDPOINT_ENV]: "https://from-env/v1/logs" };
    expect(
      resolveOtlpLogsConfig(
        { baseUrl: "https://eu.ratel.sh/api/v1", endpoint: "https://explicit/v1/logs" },
        env,
      ).url,
    ).toBe("https://explicit/v1/logs");
  });
});

describe("resolveOtlpLogsConfig — auth parity", () => {
  it("preserves the trace resolver's header precedence", () => {
    const env = { ...ADDRESS, [API_KEY_ENV]: "rtl_from_env" };
    expect(
      resolveOtlpLogsConfig(
        {
          apiKey: "rtl_explicit",
          headers: { Authorization: "Bearer stale", "x-tenant": "acme" },
        },
        env,
      ).headers,
    ).toEqual({ Authorization: "Bearer rtl_explicit", "x-tenant": "acme" });
    expect(
      resolveOtlpLogsConfig({ headers: { authorization: "Bearer deliberate" } }, env).headers,
    ).toEqual({ authorization: "Bearer deliberate" });
  });
});

describe("OTLP resolvers — RATEL_BASE_URL", () => {
  const env = { RATEL_BASE_URL: "https://env.ratel.test/api/v1/" };

  it("derives the traces route from RATEL_BASE_URL", () => {
    expect(resolveOtlpConfig({}, env).url).toBe("https://env.ratel.test/api/v1/traces");
  });

  it("derives the logs route from RATEL_BASE_URL", () => {
    expect(resolveOtlpLogsConfig({}, env).url).toBe("https://env.ratel.test/api/v1/logs");
  });

  it("keeps an explicit baseUrl over RATEL_BASE_URL", () => {
    expect(resolveOtlpConfig({ baseUrl: "https://opt.test/api/v1" }, env).url).toBe(
      "https://opt.test/api/v1/traces",
    );
  });

  it("keeps RATEL_OTLP_ENDPOINT over RATEL_BASE_URL", () => {
    const both = { ...env, [OTLP_ENDPOINT_ENV]: "https://collector.internal/v1/traces" };
    expect(resolveOtlpConfig({}, both).url).toBe("https://collector.internal/v1/traces");
  });
});
