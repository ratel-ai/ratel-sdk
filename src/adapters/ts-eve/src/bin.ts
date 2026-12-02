#!/usr/bin/env node
/**
 * `ratel-eve`: the entry point of the image of an eve agent. It starts `eve start` (run
 * `eve build` in the image first) and answers the Ratel run contract on `$PORT`. The fakes of the
 * simulated tools come from `ratel.fakes.json`.
 */
import { readFakes } from "./fakes.js";
import { serveEve } from "./serve-eve.js";

try {
  const { port } = await serveEve({ fakes: readFakes() });
  console.log(`ratel: the eve agent answers Ratel runs on port ${port}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
