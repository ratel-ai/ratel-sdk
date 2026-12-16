import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** What `ratel push` reads from the folder of `ratel.yaml` (protocol/sandbox/v1, create-version.request). */
export interface LocalGit {
  commit: string;
  /** Whether the folder has changes that are not committed. */
  dirty: boolean;
  /** The checked-out local branch. Left out on a detached HEAD or when git cannot name it. */
  branch?: string;
}

const run = promisify(execFile);

/** Git refuses a ref name over 255 bytes on most file systems; Ratel drops a longer branch. */
const MAX_BRANCH_CHARS = 255;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what it finds
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * The commit of the folder, whether it has changes and, with `branch`, its local branch. Not a git
 * folder: undefined.
 */
export async function readGit(
  dir: string,
  options: { branch: boolean },
): Promise<LocalGit | undefined> {
  try {
    const { stdout: commit } = await run("git", ["rev-parse", "HEAD"], { cwd: dir });
    const { stdout: changes } = await run("git", ["status", "--porcelain", "--", "."], {
      cwd: dir,
    });
    const branch = options.branch ? await readBranch(dir) : undefined;
    return {
      commit: commit.trim(),
      dirty: changes.trim().length > 0,
      ...(branch ? { branch } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The short name of the checked-out branch. A detached HEAD, or any failure: undefined. */
async function readBranch(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: dir,
    });
    const name = stdout.trim();
    if (!name || name === "HEAD" || name.length > MAX_BRANCH_CHARS || CONTROL.test(name)) {
      return undefined;
    }
    return name;
  } catch {
    return undefined;
  }
}
