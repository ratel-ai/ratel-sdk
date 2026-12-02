import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Fakes } from "./stubs.js";

/** The default file of the fakes, next to `ratel.yaml`. */
export const FAKES_FILE = "ratel.fakes.json";

/**
 * The fakes of the tools: a JSON object from tool name to the JSON that the tool returns in mode
 * `simulated`. Read from `$RATEL_FAKES_FILE`, else `ratel.fakes.json` in `cwd`. No file: no fakes.
 */
export function readFakes(cwd = process.cwd(), env = process.env): Fakes {
  const named = env.RATEL_FAKES_FILE;
  const path = resolve(cwd, named || FAKES_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (!named && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`ratel: cannot read the fakes at ${path}: ${(error as Error).message}`);
  }
  let fakes: unknown;
  try {
    fakes = JSON.parse(text);
  } catch (error) {
    throw new Error(`ratel: ${path} is not JSON: ${(error as Error).message}`);
  }
  if (!fakes || typeof fakes !== "object" || Array.isArray(fakes)) {
    throw new Error(`ratel: ${path} must be an object from tool name to its fake answer.`);
  }
  return fakes as Fakes;
}
