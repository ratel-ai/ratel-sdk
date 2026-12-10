import { spawn } from "node:child_process";

type Env = Record<string, string | undefined>;

/**
 * Whether a browser can open on this machine: not in CI, not over SSH, and on Linux and the
 * BSDs only with a display.
 */
export function browserAvailable(env: Env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.CI || env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Open `url` in the default browser. `false` when no browser can open or the opener failed to start. */
export function openBrowser(url: string, env: Env = process.env): Promise<boolean> {
  if (!browserAvailable(env)) return Promise.resolve(false);
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
