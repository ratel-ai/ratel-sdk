#!/usr/bin/env node
// Rewrite an adapter package.json's @ratel-ai/sdk peer, dev and runtime dependency to
// the floor range from release-units.mjs, then refuse any `workspace:` specifier that
// is left: npm publishes it as text, and no consumer can resolve it. Telemetry is
// untouched (mastra pins it inline in release.yml — its package-layout.test.ts asserts
// that text byte-for-byte), so a package with another workspace dependency pins it
// before this script runs.

import { readFileSync, writeFileSync } from "node:fs";

import { isMainModule, SDK_ADAPTER_PEER_RANGE } from "./release-units.mjs";

const FIELDS = ["dependencies", "peerDependencies", "devDependencies", "optionalDependencies"];

export function pinAdapterSdkPeerFile(file) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  for (const field of FIELDS) {
    if (pkg[field]?.["@ratel-ai/sdk"]) pkg[field]["@ratel-ai/sdk"] = SDK_ADAPTER_PEER_RANGE;
  }
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
}

/** The `workspace:` specifiers left in a package.json, as `field.name` strings. */
export function workspaceSpecifiers(file) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  const left = [];
  for (const field of FIELDS) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) left.push(`${field}.${name}`);
    }
  }
  return left;
}

if (isMainModule(import.meta.url)) {
  const [file, flag] = process.argv.slice(2);
  pinAdapterSdkPeerFile(file);
  if (flag === "--no-workspace") {
    const left = workspaceSpecifiers(file);
    if (left.length > 0) {
      console.error(`::error::${file} still has workspace: specifiers: ${left.join(", ")}`);
      process.exit(1);
    }
  }
}
