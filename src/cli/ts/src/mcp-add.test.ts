import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "./main.js";
import { CONNECT_KEY, FakeConnect, FakeDocker } from "./test-support/fakes.js";

let server: FakeConnect;
let dir: string;
let out: string;
let err: string;
let runs: string[][];
let answers: { code: number; stdout?: string; stderr?: string }[];

beforeEach(async () => {
  server = await new FakeConnect().start();
  dir = mkdtempSync(join(tmpdir(), "ratel-mcp-"));
  out = "";
  err = "";
  runs = [];
  answers = [];
});

afterEach(async () => {
  expect(`${out}${err}`).not.toContain(CONNECT_KEY);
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
    sleep: async () => {},
    run: async (command, args) => {
      runs.push([command, ...args]);
      const answer = answers.shift() ?? { code: 0 };
      return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    },
  });
}

const mcpAdd = (...args: string[]) => ratel(["mcp", "add", "--url", server.url, ...args]);

describe("ratel mcp add", () => {
  it("adds the HTTP server to Claude Code, private to this folder, and says how to sign in", async () => {
    expect(await mcpAdd("--client", "claude-code")).toBe(0);
    expect(runs).toEqual([
      [
        "claude",
        "mcp",
        "add",
        "--transport",
        "http",
        "--scope",
        "local",
        "ratel",
        `${server.url}/api/mcp`,
      ],
    ]);
    expect(out).toContain(`Added ratel (${server.url}/api/mcp) to Claude Code.`);
    expect(out).toContain("/mcp");
    expect(out).toContain("Authenticate");
  });

  it("finds Claude Code from its environment, and takes --scope project", async () => {
    expect(
      await ratel(["mcp", "add", "--url", server.url, "--scope", "project"], { CLAUDECODE: "1" }),
    ).toBe(0);
    expect(runs[0]).toContain("project");
  });

  it("asks the Ratel of RATEL_BASE_URL in .env, and never reads the key from it", async () => {
    writeFileSync(
      join(dir, ".env"),
      `RATEL_API_KEY=${CONNECT_KEY}\nRATEL_BASE_URL=${server.url}/api/v1\n`,
    );
    expect(await ratel(["mcp", "add", "--client", "claude-code"])).toBe(0);
    expect(runs[0]?.at(-1)).toBe(`${server.url}/api/mcp`);
    expect(JSON.stringify(runs)).not.toContain(CONNECT_KEY);
  });

  it("leaves a server already there with the same address", async () => {
    answers = [
      { code: 1, stderr: "MCP server ratel already exists in local config" },
      { code: 0, stdout: `ratel:\n  Type: http\n  URL: ${server.url}/api/mcp\n` },
    ];
    expect(await mcpAdd("--client", "claude-code", "--json")).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ client: "claude-code", added: false });
  });

  it("refuses to replace a ratel server with another address", async () => {
    answers = [
      { code: 1, stderr: "MCP server ratel already exists in local config" },
      { code: 0, stdout: "ratel:\n  URL: https://elsewhere.example/api/mcp\n" },
    ];
    expect(await mcpAdd("--client", "claude-code")).toBe(3);
    expect(err).toContain("claude mcp remove ratel");
  });

  it("adds it to Codex with its own command", async () => {
    expect(await mcpAdd("--client", "codex")).toBe(0);
    expect(runs).toEqual([["codex", "mcp", "add", "ratel", "--url", `${server.url}/api/mcp`]]);
    expect(out).toContain("codex mcp login ratel");
  });

  it("merges the server into .cursor/mcp.json and keeps the other servers", async () => {
    mkdirSync(join(dir, ".cursor"));
    writeFileSync(
      join(dir, ".cursor/mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "x" } } }),
    );
    expect(await mcpAdd("--client", "cursor")).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, ".cursor/mcp.json"), "utf8"))).toEqual({
      mcpServers: { other: { command: "x" }, ratel: { url: `${server.url}/api/mcp` } },
    });
    expect(runs).toEqual([]);
  });

  it("writes .vscode/mcp.json for VS Code", async () => {
    expect(await mcpAdd("--client", "vscode")).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, ".vscode/mcp.json"), "utf8"))).toEqual({
      servers: { ratel: { type: "http", url: `${server.url}/api/mcp` } },
    });
  });

  it("does not overwrite a config file it cannot read, exit 2", async () => {
    mkdirSync(join(dir, ".vscode"));
    writeFileSync(join(dir, ".vscode/mcp.json"), "{ // a comment\n}");
    expect(await mcpAdd("--client", "vscode")).toBe(2);
    expect(readFileSync(join(dir, ".vscode/mcp.json"), "utf8")).toBe("{ // a comment\n}");
  });

  it("asks for --client when it cannot tell the client, exit 2", async () => {
    expect(await mcpAdd()).toBe(2);
    expect(err).toContain("--client");
    expect(runs).toEqual([]);
  });

  it.each([404, 307])(
    "stops where the MCP server takes project keys only (metadata %i), exit 3",
    async (status) => {
      server.mcpMetadataStatus = status;
      expect(await mcpAdd("--client", "claude-code", "--json")).toBe(3);
      expect(JSON.parse(out).error).toBe("mcp_keys_only");
      expect(runs).toEqual([]);
    },
  );

  it("says so when the client's command is missing, exit 4", async () => {
    answers = [{ code: 127, stderr: "spawn claude ENOENT" }];
    expect(await mcpAdd("--client", "claude-code")).toBe(4);
    expect(err).toContain("claude");
  });
});
