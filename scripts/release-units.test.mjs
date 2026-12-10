import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ADAPTER_UNITS, dirOf, UNIT_IDS, UNITS } from "./release-units.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(scriptsDir);

// Regression: the CLI must run even when the module is invoked through a symlinked
// path. ESM resolves symlinks in import.meta.url but process.argv[1] does not, so a
// plain string compare in the `is this the entry script?` guard silently skips
// main() when the repo is reached via a symlink — `--list` then prints nothing, and
// publish-rc.sh reports `unknown unit '…' (valid: )`. This spawns the script through
// a symlink and asserts the CLI actually produced its unit list.
test("release-units.mjs --list runs through a symlinked path", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ratel-symlink-"));
  const link = join(tmp, "repo");
  try {
    symlinkSync(repoRoot, link, "dir");
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    t.skip(`cannot create symlink in this environment: ${e.message}`);
    return;
  }
  try {
    const out = execFileSync("node", [join(link, "scripts", "release-units.mjs"), "--list"], {
      encoding: "utf8",
    });
    const units = out.trim().split("\n").filter(Boolean);
    assert.deepEqual(units, UNIT_IDS, `--list through a symlink returned ${JSON.stringify(out)}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const releaseYml = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8");

// The list of units in the `if:` of a release.yml job: contains(fromJSON('[...]'), unit).
function jobUnits(job) {
  const at = releaseYml.indexOf(`\n  ${job}:\n`);
  assert.ok(at >= 0, `release.yml has the job ${job}`);
  const m = /if: contains\(fromJSON\('(\[[^']*\])'\), needs\.tag-version-check\.outputs\.unit\)/.exec(
    releaseYml.slice(at, at + 600),
  );
  assert.ok(m, `${job} routes units with contains(fromJSON(...))`);
  return JSON.parse(m[1]);
}

const NEW_ADAPTERS = {
  eve: ["npm", "src/adapters/ts-eve", "@ratel-ai/eve"],
  "openai-agents-ts": ["npm", "src/adapters/ts-openai-agents", "@ratel-ai/openai-agents"],
  "langgraph-ts": ["npm", "src/adapters/ts-langgraph", "@ratel-ai/langgraph"],
  "claude-agent-sdk-ts": ["npm", "src/adapters/ts-claude-agent-sdk", "@ratel-ai/claude-agent-sdk"],
  "pydantic-ai-py": ["pypi", "src/adapters/py-pydantic-ai", "ratel-ai-pydantic-ai"],
  "openai-agents-py": ["pypi", "src/adapters/py-openai-agents", "ratel-ai-openai-agents"],
  "langgraph-py": ["pypi", "src/adapters/py-langgraph", "ratel-ai-langgraph"],
  "claude-agent-sdk-py": ["pypi", "src/adapters/py-claude-agent-sdk", "ratel-ai-claude-agent-sdk"],
};

test("every serve(agent) adapter is a unit with its tag prefix, manifest, changelog and scope", () => {
  for (const [id, [registry, dir, name]] of Object.entries(NEW_ADAPTERS)) {
    const u = UNITS[id];
    assert.ok(u, `${id} is a unit`);
    assert.equal(u.tagPrefix, `${id}-v`);
    assert.equal(u.registry, registry);
    assert.equal(dirOf(id), dir);
    const manifest = registry === "npm" ? `${dir}/package.json` : `${dir}/pyproject.toml`;
    assert.deepEqual(u.versionManifest.path, manifest);
    assert.deepEqual(
      u.manifests.map((m) => m.path),
      [manifest],
    );
    assert.equal(u.versionManifest.pep440 ?? false, registry === "pypi");
    assert.deepEqual(u.changelogs, [`${dir}/CHANGELOG.md`]);
    assert.deepEqual(u.srcPaths, [dir]);
    assert.deepEqual(u.changelog, { name, includePaths: [`${dir}/**`] });
  }
});

test("release.yml publishes every adapter unit through its registry's job, on its tag", () => {
  assert.deepEqual(jobUnits("publish-ts-adapter"), ADAPTER_UNITS.npm);
  assert.deepEqual(jobUnits("publish-py-adapter"), ADAPTER_UNITS.pypi);
  assert.deepEqual(
    [...ADAPTER_UNITS.npm, ...ADAPTER_UNITS.pypi].sort(),
    Object.keys(NEW_ADAPTERS).sort(),
  );
  for (const id of UNIT_IDS) {
    assert.ok(releaseYml.includes(`      - '${UNITS[id].tagPrefix}*'\n`), `release.yml triggers on ${id}`);
  }
  for (const job of ["publish-ts-adapter", "publish-py-adapter"]) {
    const at = releaseYml.indexOf(`\n  ${job}:\n`);
    const body = releaseYml.slice(at, releaseYml.indexOf("\n\n  ", at + 10));
    assert.match(body, /environment: release/, `${job} runs in the release environment`);
    assert.match(body, /id-token: write/, `${job} uses OIDC`);
    assert.doesNotMatch(body, /secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|PYPI_API_TOKEN|password:/, `${job} has no token`);
    assert.ok(releaseYml.includes(`needs.${job}.result == 'success'`), `github-release waits for ${job}`);
  }
  assert.match(releaseYml, /npm publish --provenance --access public --tag "\$DIST_TAG" \$DRY_RUN\)\n/);
  assert.match(releaseYml, /pypa\/gh-action-pypi-publish@release\/v1/);
});

// Regression: a serve(agent) adapter's first version is published by hand
// (publish-rc.sh), then tagged. `npm publish --dry-run` fails on a version that is
// already on npm, so the job must check the registry before the preflight and skip
// both the preflight and the publish; else the tag's run fails and makes no Release.
test("publish-ts-adapter skips the preflight and the publish of a version already on npm", () => {
  const at = releaseYml.indexOf("\n  publish-ts-adapter:\n");
  const body = releaseYml.slice(at, releaseYml.indexOf("\n\n  ", at + 10));
  const check = body.indexOf("id: published");
  const preflight = body.indexOf("- name: Preflight");
  const publish = body.indexOf("- name: Publish\n");
  assert.ok(check >= 0, "publish-ts-adapter checks whether the version is on npm");
  assert.ok(check < preflight, "the check runs before the preflight");
  for (const step of [preflight, publish]) {
    const next = body.indexOf("\n      - ", step + 1);
    const block = body.slice(step, next < 0 ? undefined : next);
    assert.match(block, /if: steps\.published\.outputs\.skip != 'true'/, "the step is skipped for a published version");
  }
});

test("release-units.mjs --dir prints the package folder of a unit", () => {
  const out = execFileSync("node", [join(scriptsDir, "release-units.mjs"), "--dir", "langgraph-py"], {
    encoding: "utf8",
  });
  assert.equal(out.trim(), "src/adapters/py-langgraph");
});
