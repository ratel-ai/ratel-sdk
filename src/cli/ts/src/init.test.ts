import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  it("does not overwrite an existing workflow without --force", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    writeFileSync(join(cwd, WORKFLOW), "name: mine\n");

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(2);
    expect(err).toContain("--force");
    expect(readFileSync(join(cwd, WORKFLOW), "utf8")).toBe("name: mine\n");
  });

  it("does not write through a ratel.yml symlink without --force, also a dangling one", async () => {
    mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
    const outside = join(mkdtempSync(join(tmpdir(), "ratel-outside-")), "planted.yml");
    symlinkSync(outside, join(cwd, WORKFLOW));

    const code = await ratel(["init", "--ci"]);

    expect(code).toBe(2);
    expect(err).toContain("--force");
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

    expect(code).toBe(2);
    expect(err).toContain("ratel.yaml");
    expect(err).toContain("--force");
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

  it("refuses init without --ci", async () => {
    const code = await ratel(["init"]);

    expect(code).toBe(2);
    expect(err).toContain("--ci");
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
