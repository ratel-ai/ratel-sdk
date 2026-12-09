import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { pinAdapterSdkPeerFile, workspaceSpecifiers } from "./pin-adapter-sdk-peer.mjs";
import {
  ADAPTER_UNITS,
  dirOf,
  SDK_ADAPTER_PEER_FLOOR,
  SDK_ADAPTER_PEER_RANGE,
  SDK_PY_ADAPTER_FLOOR,
} from "./release-units.mjs";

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

test("each floor is not above its in-repo SDK, and every Python adapter requires the ratel-ai floor", () => {
  const root = join(import.meta.dirname, "..");
  const sdkTs = JSON.parse(readFileSync(join(root, "src/sdk/ts/package.json"), "utf8")).version;
  const sdkPy = readFileSync(join(root, "src/sdk/python/pyproject.toml"), "utf8").match(
    /^version\s*=\s*"([^"]+)"/m,
  )[1];
  const parts = (v) => v.split(/-|rc/)[0].split(".").map(Number);
  const notAbove = (floor, sdk, name) => {
    const [f, s] = [parts(floor), parts(sdk)];
    const cmp = f[0] - s[0] || f[1] - s[1] || f[2] - s[2];
    assert.ok(cmp <= 0, `${name} ${floor} is above the in-repo SDK ${sdk}`);
  };
  notAbove(SDK_ADAPTER_PEER_FLOOR, sdkTs, "SDK_ADAPTER_PEER_FLOOR");
  notAbove(SDK_PY_ADAPTER_FLOOR, sdkPy, "SDK_PY_ADAPTER_FLOOR");
  for (const unit of ADAPTER_UNITS.pypi) {
    const file = join(root, dirOf(unit), "pyproject.toml");
    // A Python adapter lands in its own PR of the stack; check the ones present here.
    if (!existsSync(file)) continue;
    const match = readFileSync(file, "utf8").match(/"ratel-ai>=([^,"]+)/);
    assert.ok(match, `${file} must require ratel-ai>=<floor>`);
    assert.equal(match[1], SDK_PY_ADAPTER_FLOOR, `${unit}: the ratel-ai floor and SDK_PY_ADAPTER_FLOOR move together`);
  }
});
