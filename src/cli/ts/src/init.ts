import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { stringify } from "yaml";
import { CliError, EXIT, UsageError } from "./errors.js";

export interface InitOptions {
  /** Only the CI setup exists today: `ratel init` needs `--ci`. */
  ci: boolean;
  /** The `ratel.yaml` of the agent, from `cwd` or absolute. */
  file: string;
  force: boolean;
  printPrompt: boolean;
  /** The root of the repository. */
  cwd: string;
}

export type InitResult = { kind: "workflow"; path: string } | { kind: "prompt"; text: string };

/** The place of the workflow, from the root of the repository. */
export const WORKFLOW_PATH = posix.join(".github", "workflows", "ratel.yml");

/** The templates ship in the package, next to `dist` and `src`. */
const TEMPLATES = new URL("../templates/", import.meta.url);
const CONFIG_LINE = /^( {2}RATEL_CONFIG: ).*$/m;
const AGENT_FOLDER = /\{\{agent_folder\}\}/g;

/**
 * `ratel init --ci`: write `.github/workflows/ratel.yml` (never over a file, unless `force`), or,
 * with `printPrompt`, give the setup prompt for a coding agent and write nothing.
 */
export function init(options: InitOptions): InitResult {
  if (!options.ci)
    throw new UsageError("ratel init needs --ci: it sets up the GitHub Actions workflow.");
  const config = configFromRoot(options.cwd, options.file);
  if (options.printPrompt) {
    const folder = posix.dirname(config);
    return { kind: "prompt", text: setupPrompt(folder) };
  }
  const target = join(options.cwd, WORKFLOW_PATH);
  if (existsSync(target) && !options.force) {
    throw new CliError(
      `${WORKFLOW_PATH} exists. Add --force to replace it.`,
      EXIT.usage,
      "workflow_exists",
      { path: WORKFLOW_PATH },
    );
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, workflowTemplate(config));
  return { kind: "workflow", path: WORKFLOW_PATH };
}

/** The workflow of the template, with `config` (from the root) as the `ratel.yaml` of the agent. */
export function workflowTemplate(config: string): string {
  const scalar = stringify(config).trimEnd();
  return template("ratel.yml").replace(CONFIG_LINE, (_, key: string) => `${key}${scalar}`);
}

/** The setup prompt of the template, for the agent in `folder` (from the root). */
export function setupPrompt(folder: string): string {
  return template("setup-prompt.md").replace(AGENT_FOLDER, folder);
}

export function initReport(result: InitResult): string {
  if (result.kind === "prompt") return result.text;
  return `Wrote ${result.path}.\nAdd the secret RATEL_API_KEY to the repository: Settings > Secrets and variables > Actions.\n`;
}

function template(name: string): string {
  return readFileSync(new URL(name, TEMPLATES), "utf8");
}

/** The path of `file` from `cwd`, with `/`. A file outside `cwd` is a usage error. */
function configFromRoot(cwd: string, file: string): string {
  const path = relative(cwd, isAbsolute(file) ? file : join(cwd, file));
  if (path === "" || path.startsWith("..") || isAbsolute(path)) {
    throw new UsageError(
      `-f ${file}: the ratel.yaml must be in this repository (run from its root).`,
    );
  }
  return path.split(sep).join(posix.sep);
}
