/**
 * The version of `@ratel-ai/cli` and the `User-Agent` that names it to Ratel
 * (`ratel-cli/<version> node/<major>`, ADR 0014 of ratel-ai/ratel). The server
 * records it to know which CLI versions are in use.
 */
import { createRequire } from "node:module";

/**
 * Read from `package.json`: `src/` and `dist/` both sit one folder under the package
 * root, so the same path works in tests and in the published package, and a release
 * cannot forget to update it.
 */
export const CLI_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

export const CLI_USER_AGENT = `ratel-cli/${CLI_VERSION} node/${process.versions.node.split(".")[0]}`;
