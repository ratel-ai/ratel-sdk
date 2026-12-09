import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUIDE_DOCS } from "./guide.js";
import { detectProject, planInit } from "./init.js";
import { main } from "./main.js";
import { FakeDocker } from "./test-support/fakes.js";

/** The guide that the test server of scripts/ serves, as Ratel serves its own. */
const GUIDE = readFileSync(
  new URL("../scripts/fixtures/evals-setup-guide.md", import.meta.url),
  "utf8",
);

let server: Server;
let base: string;
let requests: IncomingMessage[];
/** How the server answers GET /api/v1/evals/setup-guide. */
let answer: { status: number; type: string; body: string };
/** How the server answers GET /api/v1/evals/setup-guide?skill=ratel-lift. */
let skill: { status: number; body: string };
let out: string;
let err: string;

const SKILL =
  "---\nname: ratel-lift\ndescription: Lift an agent out of its app.\n---\n\n1. Ask first.\n";

beforeEach(async () => {
  requests = [];
  out = "";
  err = "";
  answer = { status: 200, type: "text/markdown; charset=utf-8", body: GUIDE };
  skill = { status: 200, body: SKILL };
  server = createServer((req, res) => {
    requests.push(req);
    if (req.method === "GET" && req.url === "/api/v1/evals/setup-guide?skill=ratel-lift") {
      res.writeHead(skill.status, { "content-type": "text/markdown; charset=utf-8" });
      res.end(skill.body);
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/evals/setup-guide") {
      res.writeHead(answer.status, { "content-type": answer.type });
      res.end(answer.body);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", message: "Not found." }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

afterEach(async () => {
  await new Promise((done) => server.close(done));
});

function ratel(argv: string[], env: Record<string, string> = {}) {
  return main(argv, {
    env: { RATEL_API_KEY: "rtl_test", RATEL_BASE_URL: base, ...env },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    docker: new FakeDocker(),
    sleep: async () => undefined,
  });
}

describe("ratel guide evals", () => {
  it("prints the setup guide of the server, asked with the project key", async () => {
    const code = await ratel(["guide", "evals"]);

    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toBe(GUIDE);
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toBe("Bearer rtl_test");
    expect(requests[0].headers.accept).toContain("text/markdown");
  });

  it("--json gives the text in an object", async () => {
    expect(await ratel(["guide", "evals", "--json"])).toBe(0);
    expect(JSON.parse(out)).toEqual({ guide: "evals", found: true, text: GUIDE });
  });

  it("reads RATEL_BASE_URL with a trailing slash", async () => {
    expect(await ratel(["guide", "evals"], { RATEL_BASE_URL: `${base}/` })).toBe(0);
    expect(out).toBe(GUIDE);
  });

  it("on a server without the route, says so and links the docs", async () => {
    answer = { status: 404, type: "application/json", body: '{"error":"not_found"}' };

    const code = await ratel(["guide", "evals"]);

    expect(code).toBe(3);
    expect(out).toContain("This Ratel has no evals setup guide");
    expect(out).toContain(GUIDE_DOCS.evals);
    out = "";
    await ratel(["guide", "evals", "--json"]);
    expect(JSON.parse(out)).toMatchObject({ found: false, docs: GUIDE_DOCS.evals });
  });

  it("gives the refusal of Ratel for a key without the scope", async () => {
    answer = {
      status: 403,
      type: "application/json",
      body: JSON.stringify({ error: "forbidden", message: "This key lacks the evals:read scope." }),
    };

    expect(await ratel(["guide", "evals"])).toBe(3);
    expect(err).toContain("evals:read");
    expect(out).toBe("");
  });

  it("refuses an unknown guide or none, and a missing key, before any call", async () => {
    expect(await ratel(["guide"])).toBe(2);
    expect(await ratel(["guide", "deploy"])).toBe(2);
    expect(err).toContain("evals");
    expect(await ratel(["guide", "evals"], { RATEL_API_KEY: "" })).toBe(2);
    expect(requests).toHaveLength(0);
  });

  it("stops with a usage error without RATEL_BASE_URL, before any call", async () => {
    expect(await ratel(["guide", "evals"], { RATEL_BASE_URL: "" })).toBe(2);
    expect(err).toContain("RATEL_BASE_URL is not set");
    expect(out).toBe("");
    expect(requests).toHaveLength(0);
  });

  it("is in the last step that ratel init prints", () => {
    const dir = mkdtempSync(join(tmpdir(), "ratel-guide-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a" }));
    writeFileSync(join(dir, "index.js"), "1");
    expect(planInit(detectProject(dir)).next.at(-1)).toContain("ratel guide evals");
  });
});

describe("ratel init writes the lift skill", () => {
  const SKILL_PATH = join(".claude", "skills", "ratel-lift", "SKILL.md");

  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "ratel-skill-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a" }));
    writeFileSync(join(dir, "index.js"), "1");
    return dir;
  }

  function initIn(dir: string, args: string[] = [], env: Record<string, string> = {}) {
    return main(["init", ...args, "--json"], {
      env: { RATEL_API_KEY: "rtl_test", RATEL_BASE_URL: base, ...env },
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      docker: new FakeDocker(),
      sleep: async () => undefined,
      cwd: dir,
    });
  }

  it("writes .claude/skills/ratel-lift/SKILL.md from the server's lift skill", async () => {
    const dir = repo();
    expect(await initIn(dir)).toBe(0);
    expect(readFileSync(join(dir, SKILL_PATH), "utf8")).toBe(SKILL);
    expect(JSON.parse(out).files).toContainEqual({ path: SKILL_PATH, status: "wrote" });
    const asked = requests.find((r) => r.url?.includes("skill=ratel-lift"));
    expect(asked?.headers.authorization).toBe("Bearer rtl_test");
  });

  it("keeps a skill file that exists, unless --force", async () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude", "skills", "ratel-lift"), { recursive: true });
    writeFileSync(join(dir, SKILL_PATH), "mine");
    expect(await initIn(dir)).toBe(0);
    expect(readFileSync(join(dir, SKILL_PATH), "utf8")).toBe("mine");
    expect(JSON.parse(out).files).toContainEqual(
      expect.objectContaining({ path: SKILL_PATH, status: "kept" }),
    );
    out = "";
    expect(await initIn(dir, ["--force"])).toBe(0);
    expect(readFileSync(join(dir, SKILL_PATH), "utf8")).toBe(SKILL);
  });

  it("writes the other files and says why when the skill cannot come: no key, or an older Ratel", async () => {
    const dir = repo();
    expect(await initIn(dir, [], { RATEL_API_KEY: "" })).toBe(0);
    expect(existsSync(join(dir, SKILL_PATH))).toBe(false);
    expect(existsSync(join(dir, "ratel.yaml"))).toBe(true);
    expect(JSON.parse(out).next.join("\n")).toMatch(/SKILL\.md.*RATEL_API_KEY/s);
    out = "";
    skill = { status: 404, body: "" };
    const older = repo();
    expect(await initIn(older)).toBe(0);
    expect(existsSync(join(older, SKILL_PATH))).toBe(false);
    expect(JSON.parse(out).next.join("\n")).toContain("no lift skill");
  });

  it("asks for nothing without RATEL_BASE_URL, and says that it is always needed", async () => {
    const dir = repo();
    expect(await initIn(dir, [], { RATEL_BASE_URL: "" })).toBe(0);
    expect(existsSync(join(dir, SKILL_PATH))).toBe(false);
    expect(existsSync(join(dir, "ratel.yaml"))).toBe(true);
    expect(requests).toHaveLength(0);
    const next = JSON.parse(out).next.join("\n");
    expect(next).toContain("RATEL_BASE_URL is not set");
    expect(next).toContain("Set RATEL_API_KEY and RATEL_BASE_URL");
    expect(next).not.toContain("for your own Ratel");
  });

  it("asks for nothing with --print-prompt", async () => {
    await initIn(repo(), ["--print-prompt"]);
    expect(requests).toHaveLength(0);
  });
});
