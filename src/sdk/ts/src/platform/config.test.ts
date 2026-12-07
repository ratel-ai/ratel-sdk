import { describe, expect, it } from "vitest";
import {
  API_KEY_ENV,
  BASE_URL_ENV,
  DEFAULT_TIMEOUT_MS,
  platformSwitchOn,
  resolvePlatformConfig,
} from "./config.js";
import { PlatformError } from "./errors.js";
import * as platform from "./index.js";

const BASE = { RATEL_BASE_URL: "http://ratel.test/api/v1" };

describe("resolvePlatformConfig", () => {
  it("exports the resolver and the env names from @ratel-ai/sdk/platform", () => {
    expect(platform.resolvePlatformConfig).toBe(resolvePlatformConfig);
    expect(API_KEY_ENV).toBe("RATEL_API_KEY");
    expect(BASE_URL_ENV).toBe("RATEL_BASE_URL");
  });

  describe("apiKey", () => {
    it("uses the explicit option over the env", () => {
      const resolved = resolvePlatformConfig(
        { apiKey: "rtl_opt" },
        { ...BASE, RATEL_API_KEY: "rtl_env" },
      );
      expect(resolved.apiKey).toBe("rtl_opt");
    });

    it("falls back to RATEL_API_KEY", () => {
      expect(resolvePlatformConfig({}, { ...BASE, RATEL_API_KEY: "rtl_env" }).apiKey).toBe(
        "rtl_env",
      );
    });

    it("is undefined with no option and no env", () => {
      expect(resolvePlatformConfig({}, BASE).apiKey).toBeUndefined();
    });

    it("treats an empty env value as unset", () => {
      expect(resolvePlatformConfig({}, { ...BASE, RATEL_API_KEY: "" }).apiKey).toBeUndefined();
    });
  });

  describe("baseUrl", () => {
    it("uses the explicit option over the env", () => {
      const resolved = resolvePlatformConfig(
        { baseUrl: "http://opt.test/api/v1" },
        { RATEL_BASE_URL: "http://env.test/api/v1" },
      );
      expect(resolved.baseUrl).toBe("http://opt.test/api/v1");
    });

    it("falls back to RATEL_BASE_URL", () => {
      const resolved = resolvePlatformConfig({}, { RATEL_BASE_URL: "http://env.test/api/v1" });
      expect(resolved.baseUrl).toBe("http://env.test/api/v1");
    });

    it("uses the explicit option when RATEL_BASE_URL is not set", () => {
      expect(resolvePlatformConfig({ baseUrl: "http://opt.test/api/v1" }, {}).baseUrl).toBe(
        "http://opt.test/api/v1",
      );
    });

    it("throws a config error that names RATEL_BASE_URL when neither is set", () => {
      for (const env of [{}, { RATEL_BASE_URL: "" }]) {
        let thrown: unknown;
        try {
          resolvePlatformConfig({}, env);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(PlatformError);
        expect((thrown as PlatformError).code).toBe("config");
        expect((thrown as PlatformError).message).toContain("RATEL_BASE_URL");
        expect((thrown as PlatformError).message).toContain("baseUrl");
      }
    });

    it("never falls back to a hosted Ratel", () => {
      expect(platform).not.toHaveProperty("DEFAULT_BASE_URL");
      expect(() => resolvePlatformConfig({}, {})).toThrow(/RATEL_BASE_URL/);
    });

    it("removes trailing slashes", () => {
      expect(resolvePlatformConfig({ baseUrl: "http://opt.test/api/v1//" }, {}).baseUrl).toBe(
        "http://opt.test/api/v1",
      );
      expect(resolvePlatformConfig({}, { RATEL_BASE_URL: "http://env.test/" }).baseUrl).toBe(
        "http://env.test",
      );
    });
  });

  it("sends requests through the given fetch, and passes timeoutMs through, with defaults", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response();
    }) as typeof fetch;
    const resolved = resolvePlatformConfig({ fetch: fetchImpl, timeoutMs: 5 }, BASE);
    await resolved.fetch("https://elsewhere.test/x");
    expect(calls).toEqual(["https://elsewhere.test/x"]);
    expect(resolved.timeoutMs).toBe(5);

    const defaults = resolvePlatformConfig({}, BASE);
    expect(defaults.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
  });

  it("reads process.env by default", () => {
    const previous = process.env.RATEL_BASE_URL;
    process.env.RATEL_BASE_URL = "http://process.test/api/v1";
    try {
      expect(resolvePlatformConfig().baseUrl).toBe("http://process.test/api/v1");
    } finally {
      if (previous === undefined) delete process.env.RATEL_BASE_URL;
      else process.env.RATEL_BASE_URL = previous;
    }
  });
});

describe("platformSwitchOn", () => {
  it.each([
    ["events", "RATEL_PLATFORM_EVENTS", "RATEL_CLOUD_EVENTS"],
    ["intentGraph", "RATEL_PLATFORM_INTENT_GRAPH", "RATEL_CLOUD_INTENT_GRAPH"],
  ] as const)("reads %s from %s, then the deprecated %s", (feature, current, deprecated) => {
    expect(platformSwitchOn(feature, {})).toBe(true);
    expect(platformSwitchOn(feature, { [current]: "off" })).toBe(false);
    expect(platformSwitchOn(feature, { [current]: " OFF " })).toBe(false);
    expect(platformSwitchOn(feature, { [deprecated]: "off" })).toBe(false);
    expect(platformSwitchOn(feature, { [current]: "on", [deprecated]: "off" })).toBe(true);
    expect(platformSwitchOn(feature, { [current]: "off", [deprecated]: "on" })).toBe(false);
    expect(platformSwitchOn(feature, { [current]: "", [deprecated]: "off" })).toBe(false);
  });
});
