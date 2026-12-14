import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserAvailable } from "./browser.js";
import { main } from "./main.js";
import { CONNECT_KEY, FakeConnect, FakeDocker } from "./test-support/fakes.js";

const CODE = "RC-7K3M9QXZ";

let server: FakeConnect;
let dir: string;
let out: string;
let err: string;
let opened: string[];
let browser: boolean;
let sleeps: number[];

beforeEach(async () => {
  server = await new FakeConnect().start();
  dir = mkdtempSync(join(tmpdir(), "ratel-connect-"));
  out = "";
  err = "";
  opened = [];
  browser = true;
  sleeps = [];
});

afterEach(async () => {
  // Every path: the key goes to .env and nowhere else.
  expect(out).not.toContain(CONNECT_KEY);
  expect(err).not.toContain(CONNECT_KEY);
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

function ratel(argv: string[], env: Record<string, string | undefined> = {}) {
  return main(argv, {
    env,
    cwd: dir,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    docker: new FakeDocker(),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    openBrowser: async (url) => {
      if (!browser) return false;
      opened.push(url);
      return true;
    },
    hostname: "dev-laptop",
  });
}

const connect = (...args: string[]) => ratel(["connect", ...args, "--url", server.url]);
const envFile = () => readFileSync(join(dir, ".env"), "utf8");

describe("ratel connect --code", () => {
  it("claims the code, writes the key to .env, sends a test trace and prints its link", async () => {
    const code = await connect("--code", CODE);

    expect(err).not.toContain("ratel: ");
    expect(code).toBe(0);
    const claim = server.calledAt("/api/v1/connect/claim")[0];
    expect(JSON.parse(claim.body.toString())).toEqual({ code: CODE, host: "dev-laptop" });
    expect(claim.headers["user-agent"]).toMatch(/^ratel-cli\//);
    expect(envFile()).toBe(`RATEL_API_KEY=${CONNECT_KEY}\nRATEL_BASE_URL=${server.url}/api/v1\n`);
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);

    const [trace] = server.calledAt("/v1/traces");
    expect(trace.headers.authorization).toBe(`Bearer ${CONNECT_KEY}`);
    expect(trace.headers["content-type"]).toBe("application/json");
    const span = JSON.parse(trace.body.toString()).resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);

    expect(out).toContain("Support agent");
    expect(out).toContain("RATEL_API_KEY and RATEL_BASE_URL");
    expect(out).toContain(`${server.url}/project/p_42/traces/${span.traceId}`);
  });

  it("takes the code as an argument too, in any case and without the dash", async () => {
    expect(await connect("rc7k3m9qxz")).toBe(0);
    const claim = server.calledAt("/api/v1/connect/claim")[0];
    expect(JSON.parse(claim.body.toString()).code).toBe(CODE);
  });

  it("replaces the old Ratel lines of .env and keeps the others", async () => {
    writeFileSync(
      join(dir, ".env"),
      "OPENAI_API_KEY=sk-1\nRATEL_API_KEY=rtl_old\n# comment\nexport RATEL_BASE_URL=http://old/api/v1\nPORT=3000",
    );
    expect(await connect("--code", CODE)).toBe(0);
    expect(envFile()).toBe(
      `OPENAI_API_KEY=sk-1\nRATEL_API_KEY=${CONNECT_KEY}\n# comment\nRATEL_BASE_URL=${server.url}/api/v1\nPORT=3000\n`,
    );
  });

  it("adds .env to .gitignore and says so", async () => {
    writeFileSync(join(dir, ".gitignore"), "node_modules");
    expect(await connect("--code", CODE)).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules\n.env\n");
    expect(out).toContain("Added .env to .gitignore");
  });

  it("creates .gitignore when there is none", async () => {
    expect(await connect("--code", CODE)).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".env\n");
  });

  it("leaves .gitignore alone when it ignores .env already", async () => {
    writeFileSync(join(dir, ".gitignore"), "dist\n/.env\n");
    expect(await connect("--code", CODE)).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("dist\n/.env\n");
    expect(out).not.toContain(".gitignore");
  });

  it("writes another env file with --env-file", async () => {
    expect(await connect("--code", CODE, "--env-file", ".env.local")).toBe(0);
    expect(readFileSync(join(dir, ".env.local"), "utf8")).toContain(CONNECT_KEY);
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".env.local\n");
  });

  it("asks the Ratel of RATEL_BASE_URL when there is no --url", async () => {
    const code = await ratel(["connect", "--code", CODE], {
      RATEL_BASE_URL: `${server.url}/api/v1`,
    });
    expect(code).toBe(0);
    expect(server.calledAt("/api/v1/connect/claim")).toHaveLength(1);
  });

  it("adds /api/v1 to a --url without a path", async () => {
    expect(await ratel(["connect", "--code", CODE, "--url", `${server.url}/`])).toBe(0);
    expect(server.calledAt("/api/v1/connect/claim")).toHaveLength(1);
  });

  it("--json prints the project, the trace link and the env file, never the key", async () => {
    expect(await connect("--code", CODE, "--json")).toBe(0);
    const result = JSON.parse(out);
    const traceId = JSON.parse(server.calledAt("/v1/traces")[0].body.toString()).resourceSpans[0]
      .scopeSpans[0].spans[0].traceId;
    expect(result).toEqual({
      project: { id: "p_42", name: "Support agent" },
      traceUrl: `${server.url}/project/p_42/traces/${traceId}`,
      envFile: join(dir, ".env"),
      addedToGitignore: true,
    });
  });

  it("still connects when the test trace fails, and says the trace did not go", async () => {
    server.traceStatus = 500;
    expect(await connect("--code", CODE, "--json")).toBe(0);
    expect(envFile()).toContain(CONNECT_KEY);
    const result = JSON.parse(out);
    expect(result.traceUrl).toBeNull();
    expect(result.traceError).toContain("500");
    expect(err).toContain("test trace");
  });

  it("refuses a malformed code before any call, exit 2", async () => {
    expect(await connect("--code", "RC-123")).toBe(2);
    expect(server.calls).toHaveLength(0);
    expect(err).toContain("RC-");
  });

  it("refuses --code and a code argument together, exit 2", async () => {
    expect(await connect(CODE, "--code", CODE)).toBe(2);
    expect(server.calls).toHaveLength(0);
  });

  it.each([
    [400, 2, "invalid_code"],
    [410, 3, "code_expired"],
    [429, 3, "rate_limited"],
    [403, 3, "refused"],
    [404, 3, "connect_unavailable"],
    [500, 4, "server_error"],
  ])("claim answers %i: exit %i, %s, no .env", async (status, exit, error) => {
    server.claim = { status, body: { error: "nope" } };
    expect(await connect("--code", CODE, "--json")).toBe(exit);
    expect(JSON.parse(out).error).toBe(error);
    expect(err).toMatch(/^ratel: /);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  it("fails without a Ratel to ask, exit 4, when the address does not answer", async () => {
    expect(await ratel(["connect", "--code", CODE, "--url", "http://127.0.0.1:1"])).toBe(4);
  });

  it("checks that .env can be written before it spends the code, exit 2", async () => {
    mkdirSync(join(dir, ".env"));
    expect(await connect("--code", CODE)).toBe(2);
    expect(server.calls).toHaveLength(0);
    expect(err).toContain(".env");
  });

  it("fails without the key when .env cannot be written after the claim, exit 1", async () => {
    server.beforeGrant = () => {
      mkdirSync(join(dir, ".env"));
    };
    expect(await connect("--code", CODE, "--json")).toBe(1);
    expect(JSON.parse(out).error).toBe("env_not_written");
    expect(err).toContain(".env");
    expect(server.calledAt("/v1/traces")).toHaveLength(0);
  });

  it("never prints the key, even when Ratel puts it in an error", async () => {
    server.claim = { status: 403, body: { error: `refused for ${CONNECT_KEY}` } };
    expect(await connect("--code", CODE)).toBe(3);
  });
});

describe("ratel connect (device flow)", () => {
  it("opens the browser, polls at the interval until approved, and writes .env", async () => {
    server.token = [
      { status: 428, body: { status: "pending" } },
      { status: 428, body: { status: "pending" } },
      { status: 200 },
    ];
    const code = await connect();

    expect(err).not.toContain("ratel: ");
    expect(code).toBe(0);
    expect(JSON.parse(server.calledAt("/api/v1/connect/device")[0].body.toString())).toEqual({
      client: "ratel-cli",
      host: "dev-laptop",
      name: basename(dir),
    });
    expect(opened).toEqual([`${server.url}/connect?code=WDJB-MJHT`]);
    expect(err).toContain("WDJB-MJHT");
    const polls = server.calledAt("/api/v1/connect/device/token");
    expect(polls).toHaveLength(3);
    expect(JSON.parse(polls[0].body.toString())).toEqual({ deviceCode: "dc_secret_device_code" });
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(envFile()).toContain(`RATEL_API_KEY=${CONNECT_KEY}`);
    expect(out).toContain("/project/p_42/traces/");
    expect(`${out}${err}`).not.toContain("dc_secret_device_code");
  });

  it("with --no-browser prints only the verification address and the user code", async () => {
    expect(await connect("--no-browser")).toBe(0);
    expect(opened).toEqual([]);
    expect(err).toContain(`${server.url}/connect`);
    expect(err).toContain("WDJB-MJHT");
    expect(err).not.toContain("connect?code=");
  });

  it("prints the address and the code when no browser can open", async () => {
    browser = false;
    expect(await connect()).toBe(0);
    expect(err).toContain(`${server.url}/connect`);
    expect(err).toContain("WDJB-MJHT");
    expect(err).not.toContain("connect?code=");
  });

  it("slows down by 5 s when Ratel answers 429", async () => {
    server.token = [{ status: 429, body: { error: "slow_down" } }, { status: 200 }];
    expect(await connect()).toBe(0);
    expect(sleeps).toEqual([5000, 10000]);
  });

  it.each([
    [403, { status: "denied", error: "denied" }, 3, "denied"],
    [410, { error: "expired" }, 3, "device_expired"],
  ])("device token answers %i: exit %i, %s", async (status, body, exit, error) => {
    server.token = [
      { status: 428, body: { status: "pending" } },
      { status, body },
    ];
    expect(await connect("--json")).toBe(exit);
    expect(JSON.parse(out).error).toBe(error);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  it("stops when the device code expires while pending, exit 3", async () => {
    server.device = {
      status: 200,
      body: {
        deviceCode: "dc_secret_device_code",
        userCode: "WDJB-MJHT",
        verificationUrl: `${server.url}/connect`,
        interval: 5,
        expiresIn: 12,
      },
    };
    server.token = [{ status: 428, body: { status: "pending" } }];
    expect(await connect("--json")).toBe(3);
    expect(JSON.parse(out).error).toBe("device_expired");
    expect(server.calledAt("/api/v1/connect/device/token").length).toBeLessThanOrEqual(4);
  });

  it("names the project after package.json, without its scope", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@acme/support-agent" }));
    expect(await connect()).toBe(0);
    const body = JSON.parse(server.calledAt("/api/v1/connect/device")[0].body.toString());
    expect(body.name).toBe("support-agent");
  });

  it("says where to continue when Ratel links the onboarding", async () => {
    server.onboardingUrl = `${server.url}/onboarding/p_42`;
    expect(await connect()).toBe(0);
    expect(out).toContain(`Continue: ${server.url}/onboarding/p_42`);
    out = "";
    expect(await connect("--json")).toBe(0);
    expect(JSON.parse(out).onboardingUrl).toBe(`${server.url}/onboarding/p_42`);
  });

  it("--json keeps stdout to one JSON document", async () => {
    expect(await connect("--json")).toBe(0);
    expect(JSON.parse(out).project.id).toBe("p_42");
  });
});

describe("browserAvailable", () => {
  it.each([
    ["darwin", {}, true],
    ["win32", {}, true],
    ["linux", { DISPLAY: ":0" }, true],
    ["linux", { WAYLAND_DISPLAY: "wayland-0" }, true],
    ["linux", {}, false],
    ["darwin", { CI: "true" }, false],
    ["darwin", { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" }, false],
    ["darwin", { SSH_TTY: "/dev/ttys001" }, false],
  ] as const)("%s %j: %s", (platform, env, expected) => {
    expect(browserAvailable(env, platform)).toBe(expected);
  });
});
