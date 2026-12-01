import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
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

/**
 * `ratel init --ci`: write `.github/workflows/ratel.yml` (never over a file, unless `force`), or,
 * with `printPrompt`, give the setup prompt for a coding agent and write nothing.
 */
export function init(options: InitOptions): InitResult {
  if (!options.ci)
    throw new UsageError("ratel init needs --ci: it sets up the GitHub Actions workflow.");
  const config = configFromRoot(options.cwd, options.file);
  if (!options.printPrompt) requireRepositoryRoot(options.cwd);
  if (options.printPrompt) {
    const folder = posix.dirname(config);
    return { kind: "prompt", text: setupPrompt(folder) };
  }
  const target = join(options.cwd, WORKFLOW_PATH);
  const sibling = join(options.cwd, SIBLING_PATH);
  // lstat: a symlink (also a dangling one) counts as there, so no write goes through it.
  const link = lstatSync(target, { throwIfNoEntry: false });
  if (!options.force) {
    if (link) {
      throw new CliError(
        `${WORKFLOW_PATH} exists. Add --force to replace it.`,
        EXIT.usage,
        "workflow_exists",
        { path: WORKFLOW_PATH },
      );
    }
    if (lstatSync(sibling, { throwIfNoEntry: false })) {
      throw new CliError(
        `${SIBLING_PATH} exists: a second workflow would push each commit twice. Add --force to write ${WORKFLOW_PATH} anyway.`,
        EXIT.usage,
        "workflow_exists",
        { path: SIBLING_PATH },
      );
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  if (link?.isSymbolicLink()) unlinkSync(target);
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
  return template("setup-prompt.md").replace(AGENT_FOLDER, () => folder);
}

export function initReport(result: InitResult): string {
  if (result.kind === "prompt") return result.text;
  return `Wrote ${result.path}.\nThe workflow reads the repository secret RATEL_API_KEY. The setup on Ratel sets it, or add it in Settings > Secrets and variables > Actions.\n`;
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
      `-f ${file}: the ratel.yaml must be in this repository (run from its root).`,
    );
  }
  const posixPath = path.split(sep).join(posix.sep);
  if (!SAFE_PATH.test(posixPath)) {
    throw new UsageError(
      `-f ${file}: use only letters, digits, spaces and . _ / - in the path of ratel.yaml.`,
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
