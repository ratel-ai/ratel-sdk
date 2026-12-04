import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadConfig } from "./config.js";
import {
  agentName,
  detectProject,
  planInit,
  setupPrompt,
  workflowTemplate,
  writePlan,
} from "./init.js";
import { main } from "./main.js";
import { FakeDocker } from "./test-support/fakes.js";

const WORKFLOW = join(".github", "workflows", "ratel.yml");

let cwd: string;
let out: string;
let err: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "ratel-init-"));
  out = "";
  err = "";
});

function ratel(argv: string[], at: string = cwd) {
  return main(argv, {
    env: {},
    cwd: at,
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

interface Workflow {
  on: { push: { branches: string[] }; pull_request: unknown };
  env: { RATEL_CONFIG: string };
  jobs: Record<
    string,
    {
      if?: string;
      needs?: string;
      steps: {
        uses?: string;
        with?: Record<string, unknown>;
        run?: string;
        env?: Record<string, string>;
      }[];
    }
  >;
}

describe("ratel init --ci", () => {
  it("writes .github/workflows/ratel.yml from the template", async () => {
    const code = await ratel(["init", "--ci"]);

    expect(err).toBe("");
    expect(code).toBe(0);
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe(workflowTemplate("ratel.yaml"));
    expect(out).toContain(WORKFLOW);
  });

  it("puts the path of -f, from the root, in RATEL_CONFIG", async () => {
    const code = await ratel(["init", "--ci", "-f", "agents/support/ratel.yaml"]);

    expect(code).toBe(0);
    const workflow = parse(readFileSync(join(cwd, WORKFLOW), "utf8")) as Workflow;
    expect(workflow.env.RATEL_CONFIG).toBe("agents/support/ratel.yaml");
  });

  it("keeps an existing workflow without --force", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    writeFileSync(join(cwd, WORKFLOW), "name: mine\n");

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(0);
    expect(out).toContain(`kept   ${WORKFLOW}: it exists (--force overwrites it)`);
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe("name: mine\n");
  });

  it("does not write through a ratel.yml symlink without --force, also a dangling one", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), "ratel-outside-")), "planted.yml");
    symlinkSync(outside, join(cwd, WORKFLOW));

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(0);
    expect(out).toContain(`kept   ${WORKFLOW}`);
    expect(existsSync(outside)).toBe(false);
  });

  it("with --force, replaces a ratel.yml symlink with the file and writes nothing at its target", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), "ratel-outside-")), "planted.yml");
    symlinkSync(outside, join(cwd, WORKFLOW));

    const code = await ratel(["init", "--ci", "--force"]);

    expect(code).toBe(0);
    expect(existsSync(outside)).toBe(false);
    expect(lstatSync(join(cwd, WORKFLOW)).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe(workflowTemplate("ratel.yaml"));
  });

  it("does not add ratel.yml next to an existing ratel.yaml workflow without --force", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    writeFileSync(join(cwd, ".github", "workflows", "ratel.yaml"), "name: mine\n");

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(0);
    expect(out).toContain(".github/workflows/ratel.yaml exists");
    expect(out).toContain("--force");
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("overwrites an existing workflow with --force", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    writeFileSync(join(cwd, WORKFLOW), "name: mine\n");

    const code = await ratel(["init", "--ci", "--force"]);

    expect(code).toBe(0);
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe(workflowTemplate("ratel.yaml"));
  });

  it("--print-prompt prints the setup prompt with the agent folder and writes nothing", async () => {
    const code = await ratel(["init", "--ci", "--print-prompt", "-f", "agents/support/ratel.yaml"]);

    expect(code).toBe(0);
    expect(out).toBe(setupPrompt("agents/support"));
    expect(out).toContain('npx @ratel-ai/cli init --ci -f "agents/support/ratel.yaml"');
    expect(out).not.toContain("{{");
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("refuses a ratel.yaml outside the repository root", async () => {
    const code = await ratel(["init", "--ci", "-f", "../other/ratel.yaml"]);

    expect(code).toBe(2);
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("refuses a run from a subfolder of a git repository: GitHub reads only the root's workflows", async () => {
    execFileSync("git", ["init", "-q"], { cwd });
    const sub = join(cwd, "agents");
    mkdirSync(sub);
    const code = await ratel(["init", "--ci"], sub);

    expect(code).toBe(2);
    expect(err).toContain("root");
    expect(existsSync(join(sub, WORKFLOW))).toBe(false);
    expect(await ratel(["init", "--ci", "-f", "agents/ratel.yaml"])).toBe(0);
  });

  it("takes an absolute -f inside the root, also when the folder is reached through a symlink", async () => {
    const real = realpathSync(cwd);
    const link = join(mkdtempSync(join(tmpdir(), "ratel-link-")), "repo");
    symlinkSync(real, link);
    const code = await ratel(["init", "--ci", "-f", join(real, "agents/a/ratel.yaml")], link);

    expect(err).toBe("");
    expect(code).toBe(0);
    const workflow = parse(readFileSync(join(real, WORKFLOW), "utf8")) as Workflow;
    expect(workflow.env.RATEL_CONFIG).toBe("agents/a/ratel.yaml");
  });

  it("takes a folder whose name starts with two dots", async () => {
    expect(await ratel(["init", "--ci", "-f", "..agents/ratel.yaml"])).toBe(0);
  });

  it("refuses a path that GitHub or a shell would read as code", async () => {
    for (const file of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression is the test
      "${{ github.token }}/ratel.yaml",
      "a$(id)/ratel.yaml",
      'a"b/ratel.yaml',
      "a\nb/ratel.yaml",
    ]) {
      err = "";
      expect(await ratel(["init", "--ci", "-f", file]), file).toBe(2);
      expect(await ratel(["init", "--ci", "--print-prompt", "-f", file]), file).toBe(2);
    }
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("puts a folder with $& in the prompt as it is", () => {
    expect(setupPrompt("a$&b")).toContain("a$&b/ratel.yaml");
  });

  it("writes the workflow only, and says so, when the folder holds no agent", async () => {
    const code = await ratel(["init", "--ci", "--json"]);

    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result.agent).toBeUndefined();
    expect(result.files).toEqual([{ path: WORKFLOW, status: "wrote" }]);
    expect(result.next[0]).toContain("No agent found");
    expect(result.next.at(-1)).toContain("ratel doctor");
  });

  it("without --ci, refuses a folder with no agent and writes nothing", async () => {
    const code = await ratel(["init"]);

    expect(code).toBe(2);
    expect(err).toContain("ratel init reads one");
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });
});

describe("the workflow template", () => {
  const workflow = parse(workflowTemplate("agents/a b/ratel.yaml")) as Workflow & {
    permissions: Record<string, string>;
    concurrency?: unknown;
  };

  it("is valid YAML that keeps the path of ratel.yaml", () => {
    expect(workflow.env.RATEL_CONFIG).toBe("agents/a b/ratel.yaml");
  });

  it("pushes a version on a pull request and on main, from the head of the pull request", () => {
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.on).toHaveProperty("pull_request");
    const push = workflow.jobs.push;
    // GitHub gives no secrets to a fork's or Dependabot's pull request: the job skips them.
    expect(push.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(push.if).toContain("dependabot[bot]");
    expect(push.steps[0].with).toEqual({
      "fetch-depth": 0,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      ref: "${{ github.event.pull_request.head.sha || github.sha }}",
    });
    expect(push.steps[1].run).toContain('npx @ratel-ai/cli push --ci --json -f "$RATEL_CONFIG"');
    expect((push as { outputs?: Record<string, string> }).outputs).toEqual({
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      version: "${{ steps.push.outputs.version }}",
    });
  });

  it("reads the code only, and cancels no run: each commit of main gets its evals", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    // A concurrency group keeps one pending run and cancels the others.
    expect(workflow.concurrency).toBeUndefined();
  });

  it("runs the evals of the version this commit pushed, against the baseline, on main only", () => {
    const evals = workflow.jobs.evals;
    expect(evals.needs).toBe("push");
    expect(evals.if).toBe("github.event_name == 'push'");
    expect(evals.steps[1].run).toBe(
      'npx @ratel-ai/cli eval run --version "$RATEL_VERSION" --compare-baseline -f "$RATEL_CONFIG"',
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
    expect(evals.steps[1].env?.RATEL_VERSION).toBe("${{ needs.push.outputs.version }}");
  });

  it("gives RATEL_API_KEY from the secrets to each CLI step", () => {
    for (const job of Object.values(workflow.jobs)) {
      const step = job.steps.find((s) => s.run?.includes("npx @ratel-ai/cli"));
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      expect(step?.env?.RATEL_API_KEY).toBe("${{ secrets.RATEL_API_KEY }}");
    }
  });

  it("uses only commands and flags that the CLI has", async () => {
    for (const job of Object.values(workflow.jobs)) {
      const lines = job.steps.flatMap((s) => (s.run ?? "").split("\n"));
      for (const line of lines.filter((l) => l.trim().startsWith("npx @ratel-ai/cli"))) {
        const argv = line
          .trim()
          .replace(/ >.*$/, "")
          .replace("npx @ratel-ai/cli ", "")
          .replace('"$RATEL_CONFIG"', "ratel.yaml")
          .replace('"$RATEL_VERSION"', "v1")
          .split(" ");
        const step = { run: line };
        // --help stops before any call: the exit code is 0 only when each flag parses.
        out = "";
        err = "";
        expect(await ratel([...argv, "--help"]), `${step.run}: ${err}`).toBe(0);
      }
    }
  });
});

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
    expect(plan.project?.entry).toBe("ratel.serve.ts");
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

  it("writes a serve(agent, { fakes }) entry for an AI SDK agent", () => {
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
    expect(read(dir, "ratel.serve.ts")).toContain(
      'import { fake, serve } from "@ratel-ai/vercel-ai-sdk";',
    );
    expect(read(dir, "ratel.serve.ts")).toContain("serve(agent, {");
    expect(read(dir, "Dockerfile")).toContain('CMD ["./node_modules/.bin/tsx", "ratel.serve.ts"]');
    expect(plan.next.join("\n")).toContain("npm install @ratel-ai/sdk @ratel-ai/vercel-ai-sdk");
  });

  it("writes an entry with the adapter of Mastra, OpenAI Agents and LangGraph", () => {
    const cases = [
      ["@mastra/core", "{ fake, serve }", "serve(agent, {", "@ratel-ai/mastra"],
      ["@openai/agents", "{ fake, serve }", "serve(agent, {", "@ratel-ai/openai-agents"],
      [
        "@langchain/langgraph",
        "{ fake, serve, withRatel }",
        "serve(createReactAgent({ llm, tools }), {",
        "@ratel-ai/langgraph",
      ],
    ] as const;
    for (const [dep, names, call, pkg] of cases) {
      const dir = project({
        "package.json": JSON.stringify({ name: "a", dependencies: { [dep]: "1" } }),
      });
      const plan = planInit(detectProject(dir));
      writePlan(plan);
      const entry = read(dir, "ratel.serve.ts");
      expect(entry, dep).toContain(`import ${names} from "${pkg}";`);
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
  it("plain and --ci write the same agent files through one init; --ci adds the workflow", async () => {
    const plain = project(OTTO);
    const ci = project(OTTO);
    mkdirSync(join(ci, "agents"));
    const agent = join(ci, "agents", "otto");
    // The same agent, in a subfolder of the repository root.
    for (const path of Object.keys(OTTO)) {
      mkdirSync(dirname(join(agent, path)), { recursive: true });
      writeFileSync(join(agent, path), read(plain, path));
    }

    expect(await ratel(["init", "--json"], plain)).toBe(0);
    const first = JSON.parse(out);
    out = "";
    expect(await ratel(["init", "--ci", "--json", "-f", "agents/otto/ratel.yaml"], ci)).toBe(0);
    const second = JSON.parse(out);

    expect(first.agent).toEqual(second.agent);
    const agentFiles = first.files.map((f: { path: string }) => f.path);
    expect(agentFiles).toEqual(["ratel.yaml", "Dockerfile", ".dockerignore", "ratel.fakes.json"]);
    expect(second.files.map((f: { path: string }) => f.path)).toEqual([
      ...agentFiles.map((p: string) => join("agents", "otto", p)),
      WORKFLOW,
    ]);
    for (const path of agentFiles) expect(read(agent, path), path).toBe(read(plain, path));
    expect(existsSync(join(plain, WORKFLOW))).toBe(false);
    expect(readFileSync(join(ci, WORKFLOW), "utf8")).toBe(
      workflowTemplate("agents/otto/ratel.yaml"),
    );
    expect(second.next.at(-1)).toContain("ratel doctor");
    expect(second.next.join("\n")).toContain("The workflow reads the repository secret");
    expect(first.next.join("\n")).not.toContain("The workflow reads the repository secret");
  });

  it("--ci keeps the agent files and the workflow that exist, and --force replaces them", async () => {
    const dir = project({ ...OTTO, "ratel.yaml": "name: mine\n", [WORKFLOW]: "name: mine\n" });

    expect(await ratel(["init", "--ci", "--json"], dir)).toBe(0);
    const kept = JSON.parse(out).files.filter((f: { status: string }) => f.status === "kept");
    expect(kept.map((f: { path: string }) => f.path)).toEqual(["ratel.yaml", WORKFLOW]);
    expect(read(dir, "ratel.yaml")).toBe("name: mine\n");
    expect(read(dir, WORKFLOW)).toBe("name: mine\n");

    out = "";
    expect(await ratel(["init", "--ci", "--force"], dir)).toBe(0);
    expect(read(dir, "ratel.yaml")).toContain("name: eve-agent");
    expect(read(dir, WORKFLOW)).toBe(workflowTemplate("ratel.yaml"));
  });

  it("refuses a folder and -f together", async () => {
    expect(await ratel(["init", "agents/a", "-f", "agents/b/ratel.yaml"])).toBe(2);
    expect(err).toContain("not both");
  });

  it("ends the next steps with ratel doctor, for each framework", async () => {
    const agents: Record<string, string>[] = [
      OTTO,
      { "package.json": JSON.stringify({ name: "a", dependencies: { ai: "1" } }) },
      { "package.json": JSON.stringify({ name: "a", dependencies: { "@mastra/core": "1" } }) },
      { "agent.py": "import json" },
    ];
    for (const files of agents) {
      const next = planInit(detectProject(project(files))).next;
      expect(next.at(-1)).toMatch(/^Check it: ratel doctor/);
    }
  });
});
