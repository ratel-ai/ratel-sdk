import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { agentName, detectProject, planInit, writePlan } from "./init.js";
import { main } from "./main.js";
import { FakeDocker } from "./test-support/fakes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ratel-init-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");

/** An eve agent like Otto: gateway model, tools in agent/tools, a channel without the adapter. */
const OTTO = {
  "package.json": JSON.stringify({ name: "eve-agent", dependencies: { eve: "^1.0.2", ai: "^7" } }),
  "package-lock.json": "{}",
  "agent/agent.ts": 'export default defineAgent({ model: "anthropic/claude-haiku-5.5" });',
  "agent/tools/generate_image.ts": "export default defineTool({});",
  "agent/tools/research.ts": "export default defineTool({});",
  "agent/tools/view_image.test.ts": "",
  "agent/lib/fal.ts": "const key = process.env.FAL_KEY; const mode = process.env.EVE_SANDBOX;",
  "agent/channels/eve.ts": "export default eveChannel({ auth: [vercelOidc(), localDev()] });",
};

describe("ratel init", () => {
  it("reads an eve agent: its tools, its secrets and its channel", () => {
    const found = detectProject(project(OTTO));
    expect(found).toMatchObject({
      name: "eve-agent",
      framework: "eve",
      packageManager: "npm",
      tools: ["generate_image", "research"],
      secrets: ["AI_GATEWAY_API_KEY", "FAL_KEY"],
      eveChannel: "missing",
    });
  });

  it("writes a valid ratel.yaml, a Dockerfile and the fakes for an eve agent", async () => {
    const dir = project(OTTO);
    const plan = planInit(detectProject(dir));
    expect(writePlan(plan)).toEqual([
      "ratel.yaml",
      "Dockerfile",
      ".dockerignore",
      "ratel.fakes.json",
    ]);

    const { config } = await loadConfig(join(dir, "ratel.yaml"));
    expect(config).toEqual({
      name: "eve-agent",
      image: { dockerfile: "Dockerfile", context: "." },
      run: { mode: "http", port: 8080, timeoutSeconds: 300 },
      input: { example: { message: "Hello! What can you do?" } },
      secrets: ["AI_GATEWAY_API_KEY", "FAL_KEY"],
      tools: { generate_image: { mode: "simulated" }, research: { mode: "simulated" } },
    });
    const dockerfile = read(dir, "Dockerfile");
    expect(dockerfile).toContain("RUN npm ci --no-audit --no-fund");
    expect(dockerfile).toContain("RUN ./node_modules/.bin/eve build");
    expect(dockerfile).toContain('CMD ["./node_modules/.bin/ratel-eve"]');
    expect(JSON.parse(read(dir, "ratel.fakes.json"))).toEqual({
      generate_image: null,
      research: null,
    });
    expect(plan.next.join("\n")).toContain("npm install @ratel-ai/eve @ratel-ai/sdk");
    expect(plan.next.join("\n")).toContain("ratelSandbox()");
  });

  it("writes the eve channel when the agent has none", () => {
    const { "agent/channels/eve.ts": _, ...files } = OTTO;
    const dir = project(files);
    const written = writePlan(planInit(detectProject(dir)));
    expect(written).toContain(join("agent", "channels", "eve.ts"));
    expect(read(dir, "agent/channels/eve.ts")).toContain("auth: [ratelSandbox(), localDev()]");
  });

  it("copies file: dependencies before the install", () => {
    const dir = project({
      ...OTTO,
      "package.json": JSON.stringify({
        name: "otto",
        dependencies: { eve: "1", "@ratel-ai/eve": "file:vendor/ratel-ai-eve.tgz" },
      }),
    });
    writePlan(planInit(detectProject(dir)));
    const dockerfile = read(dir, "Dockerfile");
    expect(dockerfile).toContain(
      "COPY vendor/ratel-ai-eve.tgz ./vendor/ratel-ai-eve.tgz\nCOPY package.json",
    );
  });

  it("runs the ratel.serve.ts of an eve agent, and asks for no package it has", () => {
    const dir = project({
      ...OTTO,
      "package.json": JSON.stringify({
        name: "otto",
        dependencies: { eve: "1", "@ratel-ai/eve": "0.1.0", "@ratel-ai/sdk": "0.15.0" },
      }),
      "ratel.serve.ts": 'import { serveEve } from "@ratel-ai/eve";\nawait serveEve({ output });',
    });
    const plan = planInit(detectProject(dir));
    writePlan(plan);
    expect(plan.project.entry).toBe("ratel.serve.ts");
    expect(read(dir, "Dockerfile")).toContain('CMD ["node", "ratel.serve.ts"]');
    expect(plan.next.join("\n")).not.toContain("Add the adapter");
  });

  it("asks nothing of a channel that already admits the adapter", () => {
    const dir = project({
      ...OTTO,
      "agent/channels/eve.ts": "eveChannel({ auth: [ratelSandbox(), localDev()] })",
    });
    const plan = planInit(detectProject(dir));
    expect(plan.next.join("\n")).not.toContain("Add ratelSandbox()");
  });

  it("keeps the files that exist, unless --force", () => {
    const dir = project({ ...OTTO, Dockerfile: "FROM mine", "ratel.yaml": "name: mine" });
    const kept = planInit(detectProject(dir));
    expect(writePlan(kept)).toEqual([".dockerignore", "ratel.fakes.json"]);
    expect(read(dir, "Dockerfile")).toBe("FROM mine");
    const forced = planInit(detectProject(dir), { force: true });
    expect(writePlan(forced)).toContain("Dockerfile");
    expect(read(dir, "Dockerfile")).toContain("ratel-eve");
  });

  it("finds the serve() entry, the tools and the bundle of a Node agent", async () => {
    const dir = project({
      "package.json": JSON.stringify({
        name: "@ratel-ai/example-sandbox-demo-agent",
        scripts: { build: "esbuild src/agent.ts --bundle --outfile=dist/agent.cjs" },
        dependencies: { "@anthropic-ai/sdk": "^1", "@ratel-ai/sdk": "workspace:*" },
      }),
      "pnpm-lock.yaml": "",
      "src/agent.ts": 'import { serve } from "@ratel-ai/sdk/serve";\nserve(async () => 1);',
      "src/tools.ts":
        'export const a = tool<Args, unknown>("lookup_order", { execute });\nexport const b = tool(\n  "refund_order", { execute });',
    });
    const plan = planInit(detectProject(dir));
    expect(plan.project).toMatchObject({
      name: "sandbox-demo-agent",
      framework: "node",
      packageManager: "pnpm",
      entry: join("src", "agent.ts"),
      bundle: "dist/agent.cjs",
      tools: ["lookup_order", "refund_order"],
      secrets: ["ANTHROPIC_API_KEY"],
    });
    expect(writePlan(plan)).toEqual(["ratel.yaml", "Dockerfile", ".dockerignore"]);
    expect(read(dir, "Dockerfile")).toContain("COPY dist/agent.cjs ./agent.cjs");
    expect(read(dir, "Dockerfile")).toContain('CMD ["node", "agent.cjs"]');
    expect(plan.next.join("\n")).toContain("pnpm run build");
    await expect(loadConfig(join(dir, "ratel.yaml"))).resolves.toBeTruthy();
  });

  it("writes a serve() entry with sandboxTools for an AI SDK agent", () => {
    const dir = project({
      "package.json": JSON.stringify({
        name: "Shop Bot",
        dependencies: { ai: "^7", "@ai-sdk/openai": "^2" },
        devDependencies: { tsx: "^4" },
      }),
      "src/agent.ts": "export const tools = {};",
    });
    const plan = planInit(detectProject(dir));
    expect(plan.project).toMatchObject({
      name: "shop-bot",
      framework: "ai-sdk",
      secrets: ["OPENAI_API_KEY"],
    });
    expect(writePlan(plan)).toEqual([
      "ratel.yaml",
      "ratel.serve.ts",
      "Dockerfile",
      ".dockerignore",
    ]);
    expect(read(dir, "ratel.serve.ts")).toContain("sandboxTools(tools");
    expect(read(dir, "Dockerfile")).toContain('CMD ["./node_modules/.bin/tsx", "ratel.serve.ts"]');
    expect(plan.next.join("\n")).toContain("npm install @ratel-ai/sdk @ratel-ai/vercel-ai-sdk");
  });

  it("writes an entry with the adapter of Mastra, OpenAI Agents and LangGraph", () => {
    const cases = [
      ["@mastra/core", "@ratel-ai/mastra/serve", "agent.generate(", "@ratel-ai/mastra"],
      ["@openai/agents", "@ratel-ai/openai-agents/serve", "run(agent,", "@ratel-ai/openai-agents"],
      [
        "@langchain/langgraph",
        "@ratel-ai/langgraph/serve",
        "createReactAgent(",
        "@ratel-ai/langgraph",
      ],
    ] as const;
    for (const [dep, adapter, call, pkg] of cases) {
      const dir = project({
        "package.json": JSON.stringify({ name: "a", dependencies: { [dep]: "1" } }),
      });
      const plan = planInit(detectProject(dir));
      writePlan(plan);
      const entry = read(dir, "ratel.serve.ts");
      expect(entry, dep).toContain(`import { sandboxTools } from "${adapter}";`);
      expect(entry, dep).toContain(call);
      expect(plan.next.join("\n"), dep).toContain(`npm install @ratel-ai/sdk ${pkg}`);
    }
  });

  it("names the framework of a Mastra, OpenAI Agents or LangGraph agent", () => {
    const of = (dep: string) =>
      detectProject(
        project({ "package.json": JSON.stringify({ dependencies: { [dep]: "1", ai: "1" } }) }),
      ).framework;
    expect(of("@mastra/core")).toBe("mastra");
    expect(of("@openai/agents")).toBe("openai-agents");
    expect(of("@langchain/langgraph")).toBe("langgraph");
  });

  it("writes a command-mode ratel.yaml for a Python agent", async () => {
    const dir = project({
      "agent.py": 'import os\nkey = os.environ["SEARCH_API_KEY"]',
      "requirements.txt": "pydantic-ai>=1.0\nanthropic\n",
    });
    const plan = planInit(detectProject(dir));
    expect(plan.project).toMatchObject({
      framework: "pydantic-ai",
      script: "agent.py",
      secrets: ["ANTHROPIC_API_KEY", "SEARCH_API_KEY"],
    });
    expect(writePlan(plan)).toEqual(["ratel.yaml", "Dockerfile"]);
    const { config } = await loadConfig(join(dir, "ratel.yaml"));
    expect(config.run).toEqual({
      mode: "command",
      command: ["python", "agent.py"],
      timeoutSeconds: 120,
    });
    expect(read(dir, "Dockerfile")).toContain("RUN pip install --no-cache-dir -r requirements.txt");
  });

  it("reads a Python agent whose package.json only holds the CLI", () => {
    const dir = project({
      "package.json": JSON.stringify({ devDependencies: { "@ratel-ai/cli": "workspace:*" } }),
      "agent.py": "import json",
    });
    expect(detectProject(dir)).toMatchObject({ framework: "python", script: "agent.py" });
  });

  it("says when it finds no secret names", () => {
    const dir = project({ "package.json": JSON.stringify({ name: "a" }), "index.js": "1" });
    expect(planInit(detectProject(dir)).next.join("\n")).toContain("No secret names found");
  });

  it("refuses a folder with no project", () => {
    expect(() => detectProject(project({ "notes.md": "hi" }))).toThrow(/ratel init reads one/);
  });

  it("makes a valid agent name", () => {
    expect(agentName("@acme/My_Agent!")).toBe("my-agent");
    expect(agentName("---")).toBe("agent");
  });

  it("runs from the CLI and prints what it wrote and what to do next", async () => {
    const dir = project(OTTO);
    let out = "";
    const code = await main(["init", dir], {
      env: {},
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
      docker: new FakeDocker(),
      sleep: async () => {},
    });
    expect(code).toBe(0);
    expect(out).toContain('eve agent "eve-agent", tools: generate_image, research');
    expect(out).toContain("wrote  ratel.yaml");
    expect(out).toContain("Next:");
    // The next steps end with the check before a push, and the two edits that need a person.
    expect(out).toContain("ratel doctor");
    expect(out).toContain("input.example a real request");
    expect(out).toContain("live only the tools that are safe to run for real");
    expect(out).not.toContain("ratel run --local");
  });
});
