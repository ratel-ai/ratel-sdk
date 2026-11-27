import { timingSafeEqual } from "node:crypto";

/** The environment variable that carries the token of the adapter, set by {@link serveEve}. */
export const TOKEN_ENV = "RATEL_EVE_TOKEN";

/** What {@link ratelSandbox} admits: an eve `EveAuthResult` that may stub tools. */
export interface RatelSandboxCaller {
  attributes: Record<string, never>;
  authenticator: "ratel-sandbox";
  principalId: "ratel-run";
  principalType: "service";
  allowToolStubs: true;
}

/**
 * The eve channel authenticator of a Ratel sandbox. Add it first to the `auth` of
 * `agent/channels/eve.ts`:
 *
 * ```ts
 * export default eveChannel({ auth: [ratelSandbox(), vercelOidc(), localDev()] });
 * ```
 *
 * It admits only the Ratel adapter of the same container ({@link serveEve} starts eve with a
 * random token), and lets it stub tools, so the `simulated` and `recorded` modes of a run never
 * run a tool live. Without the token (`eve dev`, a Vercel deployment) it admits nobody, and the
 * next authenticators decide.
 */
export function ratelSandbox(): (request: Request) => Promise<RatelSandboxCaller | null> {
  return async (request) => {
    const token = process.env[TOKEN_ENV];
    if (!token) return null;
    const given = request.headers.get("authorization") ?? "";
    if (!same(given, `Bearer ${token}`)) return null;
    return {
      attributes: {},
      authenticator: "ratel-sandbox",
      principalId: "ratel-run",
      principalType: "service",
      allowToolStubs: true,
    };
  };
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
