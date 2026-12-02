/**
 * `@ratel-ai/eve`: make an [eve](https://www.npmjs.com/package/eve) agent a Ratel sandbox.
 *
 * One line in `agent/channels/eve.ts` lets the adapter in:
 *
 * ```ts
 * import { ratelSandbox } from "@ratel-ai/eve";
 * export default eveChannel({ auth: [ratelSandbox(), vercelOidc(), localDev()] });
 * ```
 *
 * and the image runs `ratel-eve` (or {@link serveEve}), which starts `eve start` and answers the
 * Ratel run contract. The tool modes of each run become eve tool stubs.
 *
 * @packageDocumentation
 */

export { type RatelSandboxCaller, ratelSandbox, TOKEN_ENV } from "./auth.js";
export { readFakes } from "./fakes.js";
export {
  type EveClient,
  type EveToolCall,
  type EveTurn,
  messageOf,
  type ServeEveOptions,
  serveEve,
} from "./serve-eve.js";
export { type EveStub, type Fakes, type Json, matchOf, stubsFor } from "./stubs.js";
