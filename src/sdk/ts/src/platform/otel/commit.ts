import { COMMIT_ENV_VARS } from "@ratel-ai/telemetry";

const SHA = /^[0-9a-f]{7,40}$/;

/**
 * The running commit from the first of `COMMIT_ENV_VARS` (`RATEL_COMMIT`, `GITHUB_SHA`, the
 * hosts' own variables) that holds 7 to 40 hex characters, in lower case; `undefined` when none
 * does. {@link RatelSpanProcessor} stamps it on each span as `vcs.ref.head.revision`.
 */
export function commitFromEnv(
  env: Readonly<Record<string, string | undefined>> = typeof process === "undefined"
    ? {}
    : process.env,
): string | undefined {
  for (const name of COMMIT_ENV_VARS) {
    const value = env[name]?.trim().toLowerCase();
    if (value && SHA.test(value)) return value;
  }
  return undefined;
}
