import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { declareRunTools, recordToolCall, tool } from "@ratel-ai/sdk/serve";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "./main.js";
import { FakeDocker } from "./test-support/fakes.js";

const YAML = `name: support-demo
run: { mode: http, port: 8080, timeoutSeconds: 60 }
input:
  example: { message: hi }
secrets: [ANTHROPIC_API_KEY]
tools:
  lookup_order: { mode: live }
  refund_order: { mode: simulated }
`;

const dirs: string[] = [];
let docker: FakeDocker;
let out: string;

beforeEach(() => {
  docker = new FakeDocker();
  out = "";
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ratel-doctor-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries({
    "ratel.yaml": YAML,
    Dockerfile: "FROM node:24-slim\nEXPOSE 8080\n",
    ...files,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return join(dir, "ratel.yaml");
}

function ratel(argv: string[], env: Record<string, string | undefined> = {}) {
  return main(argv, {
    env,
    stdout: (text) => {
      out += text;
    },
    stderr: () => {},
    docker,
    sleep: async () => undefined,
  });
}

function checks(): Record<string, { status: string; message: string }> {
  const result = JSON.parse(out) as { checks: { id: string; status: string; message: string }[] };
  return Object.fromEntries(result.checks.map(({ id, ...rest }) => [id, rest]));
}

describe("ratel doctor", () => {
  it("passes a sandbox that is ready, and runs input.example with every tool simulated", async () => {
    const lookup = tool("lookup_order", { execute: () => "real", fake: () => "fake" });
    const refund = tool("refund_order", { execute: () => "real", fake: () => "refunded" });
    docker.agent = async () => {
      await lookup({ id: "A" });
      await refund({ id: "A" });
      return { reply: "ok" };
    };
    const code = await ratel(["doctor", "-f", project({}), "--json"], { ANTHROPIC_API_KEY: "x" });
    expect(code).toBe(0);
    const found = checks();
    for (const id of ["config", "dockerfile", "port", "secrets", "run", "tools"]) {
      expect(found[id]?.status, id).toBe("ok");
    }
    const run = JSON.parse(out).run;
    expect(run.request.tools).toEqual({
      lookup_order: { mode: "simulated" },
      refund_order: { mode: "simulated" },
    });
    expect(run.request.input).toEqual({ message: "hi" });
  });

  it("starts the entry with the secrets of ratel.yaml unset, even when this shell has them", async () => {
    docker.agent = async () => {
      await tool("lookup_order", { execute: () => "real", fake: () => "fake" })({});
      await tool("refund_order", { execute: () => "real", fake: () => "fake" })({});
      return { reply: "ok" };
    };
    await ratel(["doctor", "-f", project({}), "--json"], { ANTHROPIC_API_KEY: "sk-ant-123456" });
    const started = docker.calls.find((c) => c[0] === "run") ?? [];
    expect(started).not.toContain("ANTHROPIC_API_KEY");
    expect(checks().run.message).toContain("secrets of ratel.yaml unset");
  });

  it("fails a call that runs live", async () => {
    docker.agent = async () => {
      recordToolCall({ name: "lookup_order", args: {}, mode: "live", result: "real" });
      await tool("refund_order", { execute: () => "real", fake: () => "fake" })({});
      return { reply: "ok" };
    };
    expect(await ratel(["doctor", "-f", project({}), "--json"])).toBe(1);
    expect(checks().tools).toMatchObject({ status: "fail" });
    expect(checks().tools.message).toContain("lookup_order ran live");
  });

  it("fails a tool of ratel.yaml that the run neither declares nor calls", async () => {
    docker.agent = async () => {
      await tool("lookup_order", { execute: () => "real", fake: () => "fake" })({});
      return { reply: "ok" };
    };
    expect(await ratel(["doctor", "-f", project({}), "--json"])).toBe(1);
    expect(checks().tools).toMatchObject({ status: "fail" });
    expect(checks().tools.message).toContain("refund_order");
  });

  it("passes a tool of ratel.yaml that the run declares and does not call", async () => {
    docker.agent = async () => {
      declareRunTools([{ name: "refund_order", description: "Refunds an order." }]);
      await tool("lookup_order", { execute: () => "real", fake: () => "fake" })({});
      return { reply: "ok" };
    };
    expect(await ratel(["doctor", "-f", project({}), "--json"])).toBe(0);
    expect(checks().tools.status).toBe("ok");
  });

  it("fails a wrong ratel.yaml with its line, and runs nothing", async () => {
    const code = await ratel([
      "doctor",
      "-f",
      project({ "ratel.yaml": "name: Bad Name\n" }),
      "--json",
    ]);
    expect(code).toBe(2);
    expect(checks().config.status).toBe("fail");
    expect(docker.calls).toEqual([]);
  });

  it("fails a missing Dockerfile", async () => {
    const file = project({});
    rmSync(join(dirname(file), "Dockerfile"));
    expect(await ratel(["doctor", "-f", file, "--json", "--no-run"])).toBe(1);
    expect(checks().dockerfile).toMatchObject({ status: "fail" });
  });

  it("warns when the Dockerfile exposes another port than run.port", async () => {
    await ratel([
      "doctor",
      "-f",
      project({ Dockerfile: "FROM x\nEXPOSE 3000\n" }),
      "--json",
      "--no-run",
    ]);
    expect(checks().port).toMatchObject({ status: "warn" });
    expect(checks().port.message).toContain("3000");
  });

  it("fails a secret whose value is in the Dockerfile, and warns a secret not set here", async () => {
    await ratel([
      "doctor",
      "-f",
      project({ Dockerfile: "FROM x\nENV ANTHROPIC_API_KEY=sk-123\n" }),
      "--json",
      "--no-run",
    ]);
    expect(checks().secrets.status).toBe("fail");
    expect(out).not.toContain("sk-123");
    out = "";
    await ratel(["doctor", "-f", project({}), "--json", "--no-run"]);
    expect(checks().secrets).toMatchObject({ status: "warn" });
    expect(checks().secrets.message).toContain("ANTHROPIC_API_KEY");
  });

  it("warns when COPY sends the whole folder and .dockerignore does not keep out .env", async () => {
    await ratel([
      "doctor",
      "-f",
      project({ Dockerfile: "FROM x\nEXPOSE 8080\nCOPY . .\n" }),
      "--json",
      "--no-run",
    ]);
    expect(checks().context).toMatchObject({ status: "warn" });
    out = "";
    await ratel([
      "doctor",
      "-f",
      project({ Dockerfile: "FROM x\nEXPOSE 8080\nCOPY . .\n", ".dockerignore": ".env*\n" }),
      "--json",
      "--no-run",
    ]);
    expect(checks().context.status).toBe("ok");
  });

  it("lists the simulated tools with no fake in ratel.fakes.json", async () => {
    await ratel([
      "doctor",
      "-f",
      project({ "ratel.fakes.json": JSON.stringify({ refund_order: null, ghost: 1 }) }),
      "--json",
      "--no-run",
    ]);
    expect(checks().fakes).toMatchObject({ status: "warn" });
    expect(checks().fakes.message).toContain("refund_order");
    expect(checks().fakes.message).toContain("ghost");
  });

  it("fails a call that fails with no_fake", async () => {
    const refund = tool("refund_order", { execute: () => "real" });
    docker.agent = async () => {
      await tool("lookup_order", { execute: () => "real", fake: () => "fake" })({});
      await refund({ id: "A" }).catch(() => {});
      return { reply: "ok" };
    };
    const code = await ratel(["doctor", "-f", project({}), "--json"], { ANTHROPIC_API_KEY: "x" });
    expect(code).toBe(1);
    expect(checks().run.status).toBe("ok");
    expect(checks().tools).toMatchObject({ status: "fail" });
    expect(checks().tools.message).toContain("refund_order: no_fake");
  });

  it("fails when the run fails, with its error", async () => {
    docker.agent = async () => {
      throw new Error("no model key");
    };
    const code = await ratel(["doctor", "-f", project({}), "--json"], { ANTHROPIC_API_KEY: "x" });
    expect(code).toBe(1);
    expect(checks().run).toMatchObject({ status: "fail" });
    expect(checks().run.message).toContain("no model key");
  });

  it("prints one line per check", async () => {
    docker.agent = async () => {
      declareRunTools([
        { name: "lookup_order", description: "Looks up an order." },
        { name: "refund_order", description: "Refunds an order." },
      ]);
      return { reply: "ok" };
    };
    const code = await ratel(["doctor", "-f", project({})], { ANTHROPIC_API_KEY: "x" });
    expect(code).toBe(0);
    expect(out).toMatch(/✓ ratel\.yaml/);
    expect(out).toMatch(/✓ run check/);
    expect(out).toContain("Ready to push");
  });
  it("builds for the platform of ratel push (linux/amd64), or the one of --platform", async () => {
    docker.agent = async () => ({ reply: "ok" });
    const build = () => docker.calls.find((c) => c[0] === "build") ?? [];
    await ratel(["doctor", "-f", project({})], { ANTHROPIC_API_KEY: "x" });
    expect(build()).toContain("--platform");
    expect(build()[build().indexOf("--platform") + 1]).toBe("linux/amd64");
    docker.calls = [];
    await ratel(["doctor", "-f", project({}), "--platform", "linux/arm64"], {
      ANTHROPIC_API_KEY: "x",
    });
    expect(build()[build().indexOf("--platform") + 1]).toBe("linux/arm64");
  });

  it("prints the reply of the run check", async () => {
    docker.agent = async () => {
      declareRunTools([
        { name: "lookup_order", description: "Looks up an order." },
        { name: "refund_order", description: "Refunds an order." },
      ]);
      return { reply: "Your order A100 is on its way" };
    };
    expect(await ratel(["doctor", "-f", project({})], { ANTHROPIC_API_KEY: "x" })).toBe(0);
    expect(out).toContain('✓ Reply: {"reply":"Your order A100 is on its way"}');
  });

  it("never prints the value of a secret, only its name: not in the reply, an error or the logs", async () => {
    const key = "sk-ant-secret-value-123";
    docker.logs = `starting with ${key}\n`;
    docker.agent = async () => ({ reply: `my key is ${key}` });
    await ratel(["doctor", "-f", project({}), "--json"], { ANTHROPIC_API_KEY: key });
    expect(out).not.toContain(key);
    expect(out).toContain("[ANTHROPIC_API_KEY]");

    out = "";
    docker.agent = async () => {
      throw new Error(`401 for ${key}`);
    };
    expect(await ratel(["doctor", "-f", project({})], { ANTHROPIC_API_KEY: key })).toBe(1);
    expect(out).not.toContain(key);
    expect(out).toContain("401 for [ANTHROPIC_API_KEY]");
  });
});
