import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pinAdapterSdkPeerFile, workspaceSpecifiers } from "./pin-adapter-sdk-peer.mjs";
import { SDK_ADAPTER_PEER_RANGE } from "./release-units.mjs";

test("writes the floor range over the SDK peer and dev, leaving every other dep alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "ratel-pin-"));
  const file = join(dir, "package.json");
  try {
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          peerDependencies: { "@ratel-ai/sdk": "workspace:^", "@mastra/core": ">=1.11.0 <2" },
          devDependencies: { "@ratel-ai/sdk": "workspace:^" },
          dependencies: { "@ratel-ai/telemetry": "workspace:^" },
        },
        null,
        2,
      )}\n`,
    );
    pinAdapterSdkPeerFile(file);
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(written.peerDependencies["@ratel-ai/sdk"], SDK_ADAPTER_PEER_RANGE);
    assert.equal(written.devDependencies["@ratel-ai/sdk"], SDK_ADAPTER_PEER_RANGE);
    assert.equal(written.dependencies["@ratel-ai/telemetry"], "workspace:^");
    assert.equal(written.peerDependencies["@mastra/core"], ">=1.11.0 <2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pins a runtime @ratel-ai/sdk dependency too, and lists the workspace: specifiers left", () => {
  const dir = mkdtempSync(join(tmpdir(), "ratel-pin-"));
  const file = join(dir, "package.json");
  try {
    writeFileSync(
      file,
      `${JSON.stringify({
        dependencies: { "@ratel-ai/sdk": "workspace:^", "@ratel-ai/telemetry": "workspace:^" },
        peerDependencies: { "@langchain/core": ">=0.3.0 <2" },
      })}\n`,
    );
    pinAdapterSdkPeerFile(file);
    const written = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(written.dependencies["@ratel-ai/sdk"], SDK_ADAPTER_PEER_RANGE);
    assert.deepEqual(workspaceSpecifiers(file), ["dependencies.@ratel-ai/telemetry"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each new TS adapter of the stack has only the SDK as a workspace dependency", () => {
  // eve, OpenAI Agents, LangGraph and the Claude Agent SDK publish through the one
  // publish-ts-adapter job, which pins @ratel-ai/sdk and refuses any other workspace:.
  const shapes = [
    { peerDependencies: { "@ratel-ai/sdk": "workspace:^", eve: "^1.0.0" }, devDependencies: { "@ratel-ai/sdk": "workspace:^" } },
    { peerDependencies: { "@openai/agents": ">=0.3.0 <1", "@ratel-ai/sdk": "workspace:^" } },
  ];
  for (const shape of shapes) {
    const dir = mkdtempSync(join(tmpdir(), "ratel-pin-"));
    const file = join(dir, "package.json");
    try {
      writeFileSync(file, `${JSON.stringify(shape)}\n`);
      pinAdapterSdkPeerFile(file);
      assert.deepEqual(workspaceSpecifiers(file), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
