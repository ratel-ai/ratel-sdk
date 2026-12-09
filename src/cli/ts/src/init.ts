import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { stringify } from "yaml";
import { validate } from "../protocol/verify.mjs";
import { UsageError } from "./errors.js";

export interface InitOptions {
  /** The folder of the agent. Default: the folder of `file`. */
  dir?: string;
  /** The `ratel.yaml` of the agent, from `cwd` or absolute. Unused when `dir` is given. */
  file: string;
  /** Also write `.github/workflows/ratel.yml` at the root of the repository (`cwd`). */
  ci: boolean;
  force: boolean;
  /** Give the setup prompt for a coding agent, and write nothing. */
  printPrompt: boolean;
  /** The folder of the command: with `ci`, the root of the repository. */
  cwd: string;
  /**
   * The lift skill of Ratel for `.claude/skills/ratel-lift/SKILL.md` at `cwd`: its text, or why
   * it did not come (a next step says so). Left out, init writes no skill.
   */
  liftSkill?: { text: string } | { missing: string };
}

/** One file of `ratel init`: written, or kept as it is. */
export interface InitFile {
  path: string;
  status: "wrote" | "kept";
  reason?: string;
}

export type InitResult =
  | { kind: "prompt"; text: string }
  | {
      kind: "files";
      /** The agent that init read; none when `--ci` found no agent in the folder. */
      agent?: { name: string; framework: Framework; tools: string[]; entry?: string };
      files: InitFile[];
      next: string[];
    };

/**
 * `ratel init`, with or without `--ci`: read the agent in its folder, and write its `ratel.yaml`,
 * its Dockerfile and its entry (and with `ci`, the GitHub workflow at the root). A file that
 * exists is kept, unless `force`. With `printPrompt`, give the setup prompt and write nothing.
 */
export function init(options: InitOptions): InitResult {
  const cwd = resolve(options.cwd);
  const config = resolve(cwd, options.dir ? join(options.dir, "ratel.yaml") : options.file);
  if (options.printPrompt) {
    return { kind: "prompt", text: setupPrompt(posix.dirname(configFromRoot(cwd, config))) };
  }
  // Check the workflow's path before reading the agent: a refused path writes nothing.
  const fromRoot = options.ci ? configFromRoot(cwd, config) : undefined;
  if (options.ci) requireRepositoryRoot(cwd);
  const folder = dirname(config);
  const base = isInside(cwd, folder) ? cwd : folder;
  let plan: InitPlan;
  try {
    plan = planInit(detectProject(folder), {
      force: options.force,
      configName: basename(config),
      base,
    });
  } catch (error) {
    // The workflow needs no agent here: the ratel.yaml may come later, or by hand.
    if (!options.ci || !(error instanceof UsageError)) throw error;
    plan = {
      files: [],
      next: [
        `No agent found in ${relative(cwd, folder) || "."}: init wrote no ratel.yaml. Run ratel init in the folder of the agent, or write ${relative(cwd, config)} yourself.`,
        CHECK_STEP,
      ],
    };
  }
  if (fromRoot !== undefined) {
    addWorkflow(plan, cwd, fromRoot, options.force);
    plan.next.splice(
      -1,
      0,
      "The workflow reads the repository secret RATEL_API_KEY. The setup on Ratel sets it, or add it in Settings > Secrets and variables > Actions.",
    );
  }
  if (options.liftSkill) addLiftSkill(plan, cwd, options.liftSkill, options.force);
  const written = new Set(writePlan(plan));
  const { project } = plan;
  return {
    kind: "files",
    ...(project
      ? {
          agent: {
            name: project.name,
            framework: project.framework,
            tools: project.tools,
            ...(project.entry ? { entry: project.entry } : {}),
          },
        }
      : {}),
    files: plan.files.map((file) =>
      written.has(file.path)
        ? { path: file.path, status: "wrote" }
        : { path: file.path, status: "kept", reason: file.skipped },
    ),
    next: plan.next,
  };
}

/** The agent frameworks that `ratel init` knows. */
export type Framework =
  | "eve"
  | "ai-sdk"
  | "mastra"
  | "openai-agents"
  | "langgraph"
  | "node"
  | "pydantic-ai"
  | "python";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** What `ratel init` read in the folder of the agent. */
export interface Project {
  dir: string;
  name: string;
  framework: Framework;
  /** Node projects. */
  packageManager?: PackageManager;
  /** The file that already answers the run contract (`serve(` of `@ratel-ai/sdk/serve`). */
  entry?: string;
  /** The file that a `build` script bundles to (`--outfile=`): the image runs it. */
  bundle?: string;
  /** The tools found in the code. */
  tools: string[];
  /** The names of the secrets found in `.env.example` and in the code. Never values. */
  secrets: string[];
  /** Whether the project has a TypeScript runner (`tsx`) in its dependencies. */
  tsx: boolean;
  /** Node projects: the names of the dependencies. */
  dependencies?: string[];
  /** Node projects: the local paths of `file:` dependencies, copied before the install. */
  localDeps?: string[];
  /** eve: whether the eve channel already admits the Ratel adapter. */
  eveChannel?: "ready" | "missing" | "absent";
  /** Python: the requirements file. */
  requirements?: string;
  /** Python: the script of a command-mode agent. */
  script?: string;
}

/** One file of the plan. */
export interface PlannedFile {
  /** The path that init prints: from the folder of the command, or else from the agent's. */
  path: string;
  /** The absolute path of the file. */
  target: string;
  content: string;
  /** Why the file is not written: it exists, and `--force` was not given. */
  skipped?: string;
}

/** The plan of `ratel init`: the files and what the developer does next. */
export interface InitPlan {
  /** None when `--ci` found no agent: the plan holds the workflow only. */
  project?: Project;
  files: PlannedFile[];
  next: string[];
}

const FRAMEWORK_LABEL: Record<Framework, string> = {
  eve: "eve",
  "ai-sdk": "Vercel AI SDK",
  mastra: "Mastra",
  "openai-agents": "OpenAI Agents",
  langgraph: "LangGraph",
  node: "Node.js",
  "pydantic-ai": "pydantic-ai",
  python: "Python",
};

const NODE_EXTENSIONS = [".ts", ".mts", ".js", ".mjs", ".cjs"];

/** Read the folder of an agent. */
export function detectProject(dir: string): Project {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new UsageError(`${dir} is not a folder`);
  }
  const pkg = readJson(join(root, "package.json"));
  const requirements = ["requirements.txt", "pyproject.toml"].find((f) =>
    existsSync(join(root, f)),
  );
  const python = sourceFiles(root, [".py"]);
  // A package.json can sit next to a Python agent (for the ratel CLI): the code decides.
  if (pkg && (python.length === 0 || sourceFiles(root, NODE_EXTENSIONS).length > 0)) {
    return detectNode(root, pkg);
  }
  if (requirements || python.length > 0) {
    const text = [requirements, ...python]
      .filter((f): f is string => !!f)
      .map((f) => read(join(root, f)))
      .join("\n");
    const script = ["agent.py", "main.py", "app.py"].find((f) => existsSync(join(root, f)));
    return {
      dir: root,
      name: agentName(basename(root)),
      framework: /pydantic[-_]ai/.test(text) ? "pydantic-ai" : "python",
      tools: [],
      secrets: unique([
        ...secretsOf(root, python),
        ...Object.entries(PYTHON_PROVIDER_KEYS)
          .filter(
            ([dep]) =>
              new RegExp(`^\\s*${dep}\\b`, "m").test(text) ||
              new RegExp(`["']${dep}[\\[>=<~"']`).test(text),
          )
          .map(([, key]) => key),
      ]).sort(),
      tsx: false,
      ...(requirements ? { requirements } : {}),
      ...(script ? { script } : {}),
    };
  }
  throw new UsageError(
    `${dir} has no package.json, requirements.txt, pyproject.toml or .py file: ratel init reads one`,
  );
}

function detectNode(root: string, pkg: Record<string, unknown>): Project {
  const deps = {
    ...(pkg.dependencies as Record<string, string> | undefined),
    ...(pkg.devDependencies as Record<string, string> | undefined),
  };
  const has = (name: string) => Object.hasOwn(deps, name);
  const framework: Framework = has("eve")
    ? "eve"
    : has("@mastra/core")
      ? "mastra"
      : has("@openai/agents")
        ? "openai-agents"
        : has("@langchain/langgraph")
          ? "langgraph"
          : has("ai")
            ? "ai-sdk"
            : "node";
  const files = sourceFiles(root, NODE_EXTENSIONS);
  const implied = Object.entries(PROVIDER_KEYS)
    .filter(([dep]) => has(dep))
    .map(([, key]) => key);
  const project: Project = {
    dir: root,
    name: agentName(typeof pkg.name === "string" ? pkg.name : basename(root)),
    framework,
    packageManager: packageManager(root),
    dependencies: Object.keys(deps).sort(),
    localDeps: unique(
      Object.values(deps)
        .filter((spec) => spec.startsWith("file:"))
        .map((spec) => spec.slice(5).replace(/^\.\//, ""))
        .filter((path) => !path.startsWith("/") && !path.split("/").includes("..")),
    ),
    tools: [],
    secrets: unique([...secretsOf(root, files), ...implied]).sort(),
    tsx: has("tsx"),
  };
  if (framework === "eve") {
    project.tools = eveTools(root);
    const channel = ["ts", "mts", "js"]
      .map((ext) => join(root, "agent", "channels", `eve.${ext}`))
      .find((f) => existsSync(f));
    // An optional entry of the adapter (serve of @ratel-ai/eve, with options); else the image runs ratel-eve.
    const entry = ["ratel.serve.ts", "ratel.serve.mjs", "ratel.serve.js"].find((f) =>
      existsSync(join(root, f)),
    );
    if (entry) project.entry = entry;
    project.eveChannel = !channel
      ? "absent"
      : /ratelSandbox\s*\(/.test(read(channel))
        ? "ready"
        : "missing";
    // eve agents name gateway models ("anthropic/claude-…"): the gateway key reaches them.
    const agent = ["ts", "mts", "js"]
      .map((e) => join(root, "agent", `agent.${e}`))
      .find(existsSync);
    if (agent && /model:\s*["'`][a-z0-9-]+\/[^"'`]+["'`]/.test(read(agent))) {
      project.secrets = unique([...project.secrets, "AI_GATEWAY_API_KEY"]).sort();
    }
  }
  for (const file of files) {
    const text = read(join(root, file));
    if (!project.entry && /@ratel-ai\/sdk\/serve/.test(text) && /\bserve\s*\(/.test(text)) {
      project.entry = file;
    }
    for (const match of text.matchAll(
      /\btool(?:<[^>()]*>)?\(\s*["'`]([A-Za-z0-9_.-]{1,128})["'`]/g,
    )) {
      project.tools = unique([...project.tools, match[1]]);
    }
  }
  const build = (pkg.scripts as Record<string, string> | undefined)?.build ?? "";
  const outfile = /--outfile[= ]([^\s"']+)/.exec(build)?.[1];
  if (outfile) project.bundle = outfile.replace(/^\.\//, "");
  return project;
}

export interface PlanOptions {
  /** Overwrite the files that exist. */
  force?: boolean;
  /** The name of the configuration file. Default: `ratel.yaml`. */
  configName?: string;
  /** The folder that the printed paths start from. Default: the folder of the agent. */
  base?: string;
}

const CHECK_STEP =
  "Check it: ratel doctor (it runs input.example with every tool simulated, as the smoke check of Ratel does). Then send it with ratel push, and set up its evals: ratel guide evals prints the steps.";

/** The files of `ratel init`, and what to do next. */
export function planInit(project: Project, options: PlanOptions = {}): InitPlan {
  const files: PlannedFile[] = [];
  const next: string[] = [];
  const base = options.base ?? project.dir;
  const add = (path: string, content: string) => {
    const target = join(project.dir, path);
    const exists = there(target);
    const shown = relative(base, target);
    files.push(
      exists && !options.force
        ? { path: shown, target, content, skipped: "it exists (--force overwrites it)" }
        : { path: shown, target, content },
    );
    return !exists || options.force;
  };
  const isPython = project.framework === "python" || project.framework === "pydantic-ai";
  const command = isPython ? ["python", project.script ?? "agent.py"] : undefined;
  add(options.configName ?? "ratel.yaml", ratelYaml(project, command));

  if (isPython) {
    add("Dockerfile", pythonDockerfile(project));
    if (!project.script) {
      add("agent.py", PYTHON_AGENT);
      next.push("Fill in agent.py: it reads one run on stdin and writes the answer on stdout.");
    }
  } else if (project.framework === "eve") {
    add("Dockerfile", eveDockerfile(project));
    add(".dockerignore", ["node_modules", ".eve", ".output", ".git", ".env*", ""].join("\n"));
    const missing = ["@ratel-ai/eve", "@ratel-ai/sdk"].filter(
      (name) => !project.dependencies?.includes(name),
    );
    if (missing.length > 0)
      next.push(`Add the adapter: ${installCommand(project, missing.join(" "))}`);
    if (project.eveChannel === "absent") {
      add(join("agent", "channels", "eve.ts"), EVE_CHANNEL);
    } else if (project.eveChannel === "missing") {
      next.push(
        "Add ratelSandbox() first in the auth of agent/channels/eve.ts: " +
          'import { ratelSandbox } from "@ratel-ai/eve/auth"; ' +
          "eveChannel({ auth: [ratelSandbox(), ...] })",
      );
    }
    if (project.tools.length > 0) {
      add(
        "ratel.fakes.json",
        `${JSON.stringify(Object.fromEntries(project.tools.map((t) => [t, null])), null, 2)}\n`,
      );
      next.push(
        "Replace each null in ratel.fakes.json with what the tool returns, in the same shape: " +
          "a simulated tool with no fake (null) fails with no_fake.",
      );
    }
  } else {
    let entry = project.entry;
    if (!entry) {
      entry = "ratel.serve.ts";
      add(entry, nodeEntry(project));
      next.push(`Call your agent in ${entry}: it answers each Ratel run.`);
      const missing = sdkPackages(project).filter((name) => !project.dependencies?.includes(name));
      if (missing.length > 0)
        next.push(`Add the SDK: ${installCommand(project, missing.join(" "))}`);
    }
    add("Dockerfile", nodeDockerfile(project, entry));
    add(".dockerignore", ["node_modules", ".git", ".env*", ""].join("\n"));
    if (project.bundle) next.push(`Build the bundle before each push: ${run(project, "build")}`);
  }
  if (project.secrets.length > 0) {
    next.push(`Set the secrets on Ratel (never in ratel.yaml): ${project.secrets.join(", ")}`);
  } else {
    next.push(
      "No secret names found. If the agent needs keys (a model key, API keys), list their names under secrets in ratel.yaml.",
    );
  }
  next.push(
    "In ratel.yaml, make input.example a real request of this agent, and set live only the tools that are safe to run for real (read-only ones).",
  );
  next.push(CHECK_STEP);
  return { project, files, next };
}

/** The workflow of `--ci` at the root `cwd`, for the configuration `config` (from the root). */
function addWorkflow(plan: InitPlan, cwd: string, config: string, force: boolean): void {
  const target = join(cwd, WORKFLOW_PATH);
  const content = workflowTemplate(config);
  const shown = WORKFLOW_PATH.split(posix.sep).join(sep);
  if (!force && there(target)) {
    plan.files.push({ path: shown, target, content, skipped: "it exists (--force overwrites it)" });
  } else if (!force && there(join(cwd, SIBLING_PATH))) {
    plan.files.push({
      path: shown,
      target,
      content,
      skipped: `${SIBLING_PATH} exists: a second workflow would push each commit twice (--force writes it anyway)`,
    });
  } else {
    plan.files.push({ path: shown, target, content });
  }
}

/** Where `ratel init` writes the lift skill, from the root `cwd`. */
export const LIFT_SKILL_PATH = posix.join(".claude", "skills", "ratel-lift", "SKILL.md");

/** The lift skill at the root `cwd`, kept when it exists unless `force`; or why it did not come. */
function addLiftSkill(
  plan: InitPlan,
  cwd: string,
  skill: { text: string } | { missing: string },
  force: boolean,
): void {
  const shown = LIFT_SKILL_PATH.split(posix.sep).join(sep);
  if ("missing" in skill) {
    plan.next.splice(
      -1,
      0,
      `init did not write the lift skill ${shown}: ${skill.missing.replace(/\.+$/, "")}. Set RATEL_API_KEY and RATEL_BASE_URL (the API root of your Ratel, with /api/v1) and run ratel init again; it keeps the files that exist.`,
    );
    return;
  }
  const target = join(cwd, LIFT_SKILL_PATH);
  plan.files.push(
    !force && there(target)
      ? { path: shown, target, content: skill.text, skipped: "it exists (--force overwrites it)" }
      : { path: shown, target, content: skill.text },
  );
}

/** Whether `path` is there: a symlink, also a dangling one, counts, so no write goes through it. */
function there(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Write the files of the plan. It returns the paths it wrote. */
export function writePlan(plan: InitPlan): string[] {
  const written: string[] = [];
  for (const file of plan.files) {
    if (file.skipped) continue;
    mkdirSync(dirname(file.target), { recursive: true });
    // --force replaces a symlink with the file, and writes nothing at its target.
    if (lstatSync(file.target, { throwIfNoEntry: false })?.isSymbolicLink())
      unlinkSync(file.target);
    writeFileSync(file.target, file.content);
    written.push(file.path);
  }
  return written;
}

/** What `ratel init` prints. */
export function initReport(result: InitResult): string {
  if (result.kind === "prompt") return result.text;
  const { agent } = result;
  const lines = agent
    ? [
        `${FRAMEWORK_LABEL[agent.framework]} agent "${agent.name}"` +
          (agent.tools.length ? `, tools: ${agent.tools.join(", ")}` : "") +
          (agent.entry ? `, entry: ${agent.entry}` : ""),
      ]
    : ["No agent found"];
  for (const file of result.files) {
    lines.push(
      file.status === "kept" ? `  kept   ${file.path}: ${file.reason}` : `  wrote  ${file.path}`,
    );
  }
  if (result.files.every((f) => f.status === "kept")) lines.push("  nothing to write");
  lines.push("", "Next:", ...result.next.map((step) => `  - ${step}`));
  return `${lines.join("\n")}\n`;
}

function ratelYaml(project: Project, command: string[] | undefined): string {
  const doc: Record<string, unknown> = {
    name: project.name,
    image: { dockerfile: "Dockerfile", context: "." },
    run: command
      ? { mode: "command", command, timeoutSeconds: 120 }
      : { mode: "http", port: 8080, timeoutSeconds: 300 },
    input: { example: { message: "Hello! What can you do?" } },
  };
  if (project.secrets.length > 0) doc.secrets = project.secrets;
  if (project.tools.length > 0) {
    doc.tools = Object.fromEntries(project.tools.map((tool) => [tool, { mode: "simulated" }]));
  }
  const [problem] = validate("ratel-yaml", doc);
  if (problem)
    throw new Error(`ratel init made an invalid ratel.yaml: ${problem.path} ${problem.message}`);
  const head = [
    `# The configuration of ${project.name} on Ratel, written by ratel init. The Dockerfile holds`,
    "# its environment. Reference: protocol/sandbox/v1 of ratel-sdk.",
    "#",
    "# tools: each run sets the mode of each tool. simulated answers from a fake and recorded from",
    "# the saved results of a trace; neither runs the tool. Set live only for tools that are safe",
    "# to run for real (read-only ones). The smoke check of each version runs input.example with",
    "# every tool simulated.",
    "# secrets: the names only. Set the values on Ratel, in the Secrets of the sandbox.",
    "# network.allow: list the domains that the container may reach, e.g. [api.anthropic.com].",
    "",
  ];
  return `${head.join("\n")}${stringify(doc, { lineWidth: 100 })}`;
}

function eveDockerfile(project: Project): string {
  return [
    "# The image of an eve agent on Ratel, written by ratel init.",
    `# ${project.entry ?? "ratel-eve"} (@ratel-ai/eve) starts \`eve start\` and answers Ratel runs on $PORT.`,
    "FROM node:24-slim",
    "WORKDIR /app",
    ...installLines(project),
    "COPY . .",
    "RUN ./node_modules/.bin/eve build",
    "RUN chown -R node:node /app",
    "USER node",
    "ENV NODE_ENV=production",
    "EXPOSE 8080",
    project.entry ? `CMD ["node", "${project.entry}"]` : 'CMD ["./node_modules/.bin/ratel-eve"]',
    "",
  ].join("\n");
}

function nodeDockerfile(project: Project, entry: string): string {
  if (project.bundle && project.entry) {
    return [
      "# The image of the agent on Ratel, written by ratel init.",
      `# It runs one bundled file: \`${run(project, "build")}\` writes ${project.bundle} first.`,
      "FROM node:24-slim",
      "WORKDIR /app",
      "ENV NODE_ENV=production",
      `COPY ${project.bundle} ./agent${extname(project.bundle) || ".js"}`,
      "USER node",
      "EXPOSE 8080",
      `CMD ["node", "agent${extname(project.bundle) || ".js"}"]`,
      "",
    ].join("\n");
  }
  const typescript = /\.m?ts$/.test(entry);
  const cmd =
    typescript && project.tsx ? `["./node_modules/.bin/tsx", "${entry}"]` : `["node", "${entry}"]`;
  return [
    "# The image of the agent on Ratel, written by ratel init. It answers Ratel runs on $PORT.",
    "FROM node:24-slim",
    "WORKDIR /app",
    ...installLines(project),
    "COPY . .",
    "USER node",
    "ENV NODE_ENV=production",
    "EXPOSE 8080",
    ...(typescript && !project.tsx
      ? ["# Node 24 runs TypeScript that only needs its types stripped. Add tsx for the rest."]
      : []),
    `CMD ${cmd}`,
    "",
  ].join("\n");
}

function pythonDockerfile(project: Project): string {
  const install =
    project.requirements === "requirements.txt"
      ? ["COPY requirements.txt .", "RUN pip install --no-cache-dir -r requirements.txt"]
      : project.requirements === "pyproject.toml"
        ? ["COPY pyproject.toml .", "COPY . .", "RUN pip install --no-cache-dir ."]
        : [];
  return [
    "# The image of the agent on Ratel, written by ratel init. ratel.yaml sets the command:",
    "# Ratel writes the run on stdin and reads the answer on stdout.",
    "FROM python:3.13-slim",
    "WORKDIR /app",
    ...install,
    "COPY . .",
    "USER nobody",
    `CMD ["python", "${project.script ?? "agent.py"}"]`,
    "",
  ].join("\n");
}

function installLines(project: Project): string[] {
  const local = (project.localDeps ?? []).map((path) => `COPY ${path} ./${path}`);
  return [...local, ...managerLines(project)];
}

function managerLines(project: Project): string[] {
  const lock = (file: string) => existsSync(join(project.dir, file));
  switch (project.packageManager) {
    case "pnpm":
      return [
        "COPY package.json pnpm-lock.yaml ./",
        "RUN corepack enable && pnpm install --frozen-lockfile",
      ];
    case "yarn":
      return ["COPY package.json yarn.lock ./", "RUN corepack enable && yarn install --immutable"];
    case "bun":
      return [
        `COPY package.json ${lock("bun.lock") ? "bun.lock" : "bun.lockb"} ./`,
        "RUN npm install -g bun && bun install --frozen-lockfile",
      ];
    default:
      return lock("package-lock.json")
        ? ["COPY package.json package-lock.json ./", "RUN npm ci --no-audit --no-fund"]
        : ["COPY package.json ./", "RUN npm install --no-audit --no-fund"];
  }
}

/** The adapter package of each framework that has one. */
const ADAPTER_PACKAGE: Partial<Record<Framework, string>> = {
  "ai-sdk": "@ratel-ai/vercel-ai-sdk",
  mastra: "@ratel-ai/mastra",
  "openai-agents": "@ratel-ai/openai-agents",
  langgraph: "@ratel-ai/langgraph",
};

function sdkPackages(project: Project): string[] {
  const adapter = ADAPTER_PACKAGE[project.framework];
  return adapter ? ["@ratel-ai/sdk", adapter] : ["@ratel-ai/sdk"];
}

const ENTRY_HEAD =
  "// The entry of the agent on Ratel, written by ratel init. It answers each Ratel run.";
const FAKES_NOTE =
  "// Each run sets the mode of each tool: simulated answers from its fake, and never runs it.";

function nodeEntry(project: Project): string {
  if (project.framework === "mastra") {
    return `${ENTRY_HEAD}
import { fake, serve } from "@ratel-ai/mastra";

// TODO: import your Mastra Agent and the tools to fake.
// import { agent, refundOrder } from "./src/agent.ts";

${FAKES_NOTE}
serve(agent, {
  fakes: [
    // fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" })),
  ],
});
`;
  }
  if (project.framework === "openai-agents") {
    return `${ENTRY_HEAD}
import { fake, serve } from "@ratel-ai/openai-agents";

// TODO: import your Agent and the tools to fake.
// import { agent, refundOrder } from "./src/agent.ts";

${FAKES_NOTE}
serve(agent, {
  fakes: [
    // fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" })),
  ],
});
`;
  }
  if (project.framework === "langgraph") {
    return `${ENTRY_HEAD}
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { fake, serve, withRatel } from "@ratel-ai/langgraph";

// TODO: import your chat model and your tools (LangChain tools), or build your own graph with
// the tools of withRatel in its ToolNode and bindTools.
// import { llm, lookupOrder, refundOrder } from "./src/agent.ts";

${FAKES_NOTE}
const tools = withRatel([lookupOrder, refundOrder], { agent: "${project.name}" });

serve(createReactAgent({ llm, tools }), {
  fakes: [
    // fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" })),
  ],
});
`;
  }
  if (project.framework === "ai-sdk") {
    return `${ENTRY_HEAD}
import { fake, serve } from "@ratel-ai/vercel-ai-sdk";

// TODO: import your ToolLoopAgent and the tools to fake. An agent that calls generateText
// itself is served as a function: serve(({ messages }) => generateText({ ... }), { fakes }).
// import { agent, refundOrder } from "./src/agent.ts";

${FAKES_NOTE}
serve(agent, {
  fakes: [
    // fake(refundOrder, ({ order_id }) => ({ order_id, status: "refunded" })),
  ],
});
`;
  }
  return `// The entry of the agent on Ratel, written by ratel init. It answers each Ratel run.
import { serve, tool } from "@ratel-ai/sdk/serve";

// Wrap each tool with a side effect, so a run can simulate it:
// const refundOrder = tool("refund_order", { execute: refund, fake: ({ order_id }) => ({ order_id, status: "refunded" }) });

serve(async ({ input, params }) => {
  // TODO: call your ${FRAMEWORK_LABEL[project.framework]} agent with the input, and return its output (any JSON).
  return { reply: \`You said: \${JSON.stringify(input)}\` };
});
`;
}

const EVE_CHANNEL = `import { ratelSandbox } from "@ratel-ai/eve/auth";
import { localDev } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

// ratelSandbox() admits the Ratel adapter of the image and lets it stub tools. Elsewhere it admits
// nobody, and the next authenticators decide.
export default eveChannel({ auth: [ratelSandbox(), localDev()] });
`;

const PYTHON_AGENT = `"""The agent on Ratel, written by ratel init: it reads one run on stdin, writes the answer on stdout.

The contract is protocol/sandbox/v1: the request is {"v": 1, "runId", "input", "params", "tools",
"fixtures"}, the answer is {"output": ...}. Logs go to stderr.
"""

import json
import sys


def main() -> None:
    request = json.load(sys.stdin)
    # TODO: call your agent with request["input"].
    json.dump({"output": {"reply": f"You said: {json.dumps(request['input'])}"}}, sys.stdout)


if __name__ == "__main__":
    main()
`;

function packageManager(root: string): PackageManager {
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))) return "bun";
  return "npm";
}

function installCommand(project: Project, packages: string): string {
  const verb = { npm: "npm install", pnpm: "pnpm add", yarn: "yarn add", bun: "bun add" };
  return `${verb[project.packageManager ?? "npm"]} ${packages}`;
}

function run(project: Project, script: string): string {
  return `${project.packageManager ?? "npm"} run ${script}`;
}

function eveTools(root: string): string[] {
  const dir = join(root, "agent", "tools");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.(m?ts|m?js)$/.test(f) && !/\.(test|spec|d)\./.test(f))
    .map((f) => f.replace(/\.[^.]+$/, ""))
    .filter((name) => /^[A-Za-z0-9_.-]{1,128}$/.test(name))
    .sort();
}

/** The key that the client of a model provider reads from the environment by itself. */
const PROVIDER_KEYS: Record<string, string> = {
  "@anthropic-ai/sdk": "ANTHROPIC_API_KEY",
  "@ai-sdk/anthropic": "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "@ai-sdk/openai": "OPENAI_API_KEY",
  "@openai/agents": "OPENAI_API_KEY",
  "@ai-sdk/google": "GOOGLE_GENERATIVE_AI_API_KEY",
  "@ai-sdk/mistral": "MISTRAL_API_KEY",
  "@ai-sdk/gateway": "AI_GATEWAY_API_KEY",
  "@langchain/anthropic": "ANTHROPIC_API_KEY",
  "@langchain/openai": "OPENAI_API_KEY",
};

const PYTHON_PROVIDER_KEYS: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};

const SECRET_NAME = /^(?!RATEL_|AWS_|BOAT_)[A-Z_][A-Z0-9_]{0,127}$/;

/** Names from `.env.example` and secret-looking `process.env`/`os.environ` reads. Never values. */
function secretsOf(root: string, files: string[]): string[] {
  const names: string[] = [];
  for (const example of [".env.example", ".env.sample", ".env.template"]) {
    const path = join(root, example);
    if (!existsSync(path)) continue;
    for (const line of read(path).split("\n")) {
      const name = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line)?.[1];
      if (name) names.push(name);
    }
  }
  const secretLike = /(KEY|TOKEN|SECRET|PASSWORD)$/;
  for (const file of files) {
    const text = read(join(root, file));
    const reads = text.matchAll(
      /(?:process\.env\.|process\.env\[["'`]|os\.environ(?:\.get)?\(?\[?["']|getenv\(["'])([A-Z_][A-Z0-9_]*)/g,
    );
    for (const [, name] of reads) if (secretLike.test(name)) names.push(name);
  }
  return unique(names.filter((name) => SECRET_NAME.test(name))).sort();
}

/** The source files of the agent, relative to its folder (no dependencies, builds or tests). */
function sourceFiles(root: string, extensions: string[]): string[] {
  const skip = new Set([
    "node_modules",
    "dist",
    "build",
    ".git",
    ".eve",
    ".output",
    ".venv",
    "venv",
    "test",
    "tests",
    "__pycache__",
  ]);
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || found.length > 500) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") && entry.name !== ".") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path, depth + 1);
      } else if (
        extensions.includes(extname(entry.name)) &&
        !/\.(test|spec|d)\.[^.]+$/.test(entry.name) &&
        !/^ratel\.serve\./.test(entry.name)
      ) {
        found.push(relative(root, path));
      }
    }
  };
  walk(root, 0);
  return found.sort();
}

/** A valid agent name: lowercase letters, digits and hyphens. */
export function agentName(raw: string): string {
  const name = raw
    .replace(/^@[^/]+\//, "")
    .replace(/^example-/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return name || "agent";
}

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(read(path)) as Record<string, unknown>;
  } catch {
    throw new UsageError(`${path} is not JSON`);
  }
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/** The place of the workflow, from the root of the repository. */
export const WORKFLOW_PATH = posix.join(".github", "workflows", "ratel.yml");
/** The same workflow with the other extension: GitHub runs both. */
const SIBLING_PATH = posix.join(".github", "workflows", "ratel.yaml");

/** The templates ship in the package, next to `dist` and `src`. */
const TEMPLATES = new URL("../templates/", import.meta.url);
const CONFIG_LINE = /^( {2}RATEL_CONFIG: ).*$/m;
const AGENT_FOLDER = /\{\{agent_folder\}\}/g;
/**
 * The characters of a path that the workflow and the prompt may hold. GitHub reads `${{` in a
 * workflow as an expression, and a shell reads `$`, quotes and new lines: refuse them.
 */
const SAFE_PATH = /^[A-Za-z0-9._/ -]+$/;

/** The workflow of the template, with `config` (from the root) as the `ratel.yaml` of the agent. */
export function workflowTemplate(config: string): string {
  const scalar = stringify(config).trimEnd();
  return template("ratel.yml").replace(CONFIG_LINE, (_, key: string) => `${key}${scalar}`);
}

/** The setup prompt of the template, for the agent in `folder` (from the root). */
export function setupPrompt(folder: string): string {
  return template("setup-prompt.md").replace(AGENT_FOLDER, () => folder);
}

function template(name: string): string {
  return readFileSync(new URL(name, TEMPLATES), "utf8");
}

/**
 * The path of `file` from `cwd`, with `/`. A file outside `cwd`, or a path with characters that
 * GitHub or a shell would read, is a usage error. Symlinks resolve first: `/var` and
 * `/private/var` are the same folder.
 */
function configFromRoot(cwd: string, file: string): string {
  const root = realpathSync(cwd);
  const path = relative(root, realPath(isAbsolute(file) ? file : join(cwd, file)));
  const outside = path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
  if (path === "" || outside) {
    throw new UsageError(
      `-f ${relative(cwd, file) || file}: the ratel.yaml must be in this repository (run from its root).`,
    );
  }
  const posixPath = path.split(sep).join(posix.sep);
  if (!SAFE_PATH.test(posixPath)) {
    throw new UsageError(
      `-f ${relative(cwd, file) || file}: use only letters, digits, spaces and . _ / - in the path of ratel.yaml.`,
    );
  }
  return posixPath;
}

/** The real path of `path`: of its nearest folder that exists, with the rest added. */
function realPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
}

/**
 * GitHub runs only the workflows at the root of the repository. In a git repository, `cwd` must
 * be its root. Outside git (or without git) there is nothing to check.
 */
function requireRepositoryRoot(cwd: string): void {
  let top: string;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return;
  }
  if (realpathSync(top) !== realpathSync(cwd)) {
    throw new UsageError(
      `Run ratel init --ci from the root of the repository (${top}): GitHub reads only its .github/workflows.`,
    );
  }
}
