import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { setupPrompt, workflowTemplate } from "./init.js";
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

function ratel(argv: string[]) {
  return main(argv, {
    env: {},
    cwd,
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

  it("does not overwrite an existing workflow without --force", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    writeFileSync(join(cwd, WORKFLOW), "name: mine\n");

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(2);
    expect(err).toContain("--force");
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe("name: mine\n");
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
    expect(out).toContain("npx @ratel-ai/cli init --ci -f agents/support/ratel.yaml");
    expect(out).not.toContain("{{");
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("refuses a ratel.yaml outside the repository root", async () => {
    const code = await ratel(["init", "--ci", "-f", "../other/ratel.yaml"]);

    expect(code).toBe(2);
    expect(existsSync(join(cwd, WORKFLOW))).toBe(false);
  });

  it("refuses init without --ci", async () => {
    const code = await ratel(["init"]);

    expect(code).toBe(2);
    expect(err).toContain("--ci");
  });
});

describe("the workflow template", () => {
  const workflow = parse(workflowTemplate("agents/a b/ratel.yaml")) as Workflow;

  it("is valid YAML that keeps the path of ratel.yaml", () => {
    expect(workflow.env.RATEL_CONFIG).toBe("agents/a b/ratel.yaml");
  });

  it("pushes a version on a pull request and on main, from the head of the pull request", () => {
    expect(workflow.on.push.branches).toEqual(["main"]);
    expect(workflow.on).toHaveProperty("pull_request");
    const push = workflow.jobs.push;
    expect(push.if).toBeUndefined();
    expect(push.steps[0].with).toEqual({
      "fetch-depth": 0,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      ref: "${{ github.event.pull_request.head.sha || github.sha }}",
    });
    expect(push.steps[1].run).toBe('npx @ratel-ai/cli push --ci -f "$RATEL_CONFIG"');
  });

  it("runs the evals against the baseline on main only, after the push", () => {
    const evals = workflow.jobs.evals;
    expect(evals.needs).toBe("push");
    expect(evals.if).toBe("github.event_name == 'push'");
    expect(evals.steps[1].run).toBe(
      'npx @ratel-ai/cli eval run --version latest --compare-baseline -f "$RATEL_CONFIG"',
    );
  });

  it("gives RATEL_API_KEY from the secrets to each CLI step", () => {
    for (const job of Object.values(workflow.jobs)) {
      const step = job.steps.find((s) => s.run?.startsWith("npx @ratel-ai/cli"));
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      expect(step?.env).toEqual({ RATEL_API_KEY: "${{ secrets.RATEL_API_KEY }}" });
    }
  });

  it("uses only commands and flags that the CLI has", async () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps.filter((s) => s.run?.startsWith("npx @ratel-ai/cli"))) {
        const argv = (step.run ?? "")
          .replace("npx @ratel-ai/cli ", "")
          .replace('"$RATEL_CONFIG"', "ratel.yaml")
          .split(" ");
        // --help stops before any call: the exit code is 0 only when each flag parses.
        out = "";
        err = "";
        expect(await ratel([...argv, "--help"]), `${step.run}: ${err}`).toBe(0);
      }
    }
  });
});
