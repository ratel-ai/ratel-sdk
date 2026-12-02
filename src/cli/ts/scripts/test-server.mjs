#!/usr/bin/env node
// A local test server for the push API and the runs API of protocol/sandbox/v1.
//
//   node src/cli/ts/scripts/test-server.mjs [port] [cases.json]      (default 4580)
//   RATEL_BASE_URL=http://127.0.0.1:4580/api/v1 RATEL_API_KEY=rtl_test ratel push
//
// It is not Ratel. It checks each body against the schemas of the protocol, keeps the versions
// in memory, and does a real smoke check on this machine: `docker load` of the uploaded tarball,
// then `ratel run --local` of input.example with all tools simulated. It never sends data out.
//
// Evals (protocol/evals/v1): cases.json is a JSON array of {name, input, expect: {contains}}: the
// cases of one eval, "cases". A trial is one run of the image: it passes when the run ends and its
// output has `contains`. A matrix runs the cases once for each combination of its values.
//
// GET /api/v1/evals/setup-guide answers fixtures/evals-setup-guide.md, for `ratel guide evals`.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { validate } from "../protocol/verify.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "../dist/cli.js");
const KEY = process.env.TEST_SERVER_KEY ?? "rtl_test";
const PORT = Number(process.argv[2] ?? 4580);
const CASES = process.argv[3] ? JSON.parse(readFileSync(process.argv[3], "utf8")) : [];
const experiments = new Map();
/** The one eval of the server: the cases of cases.json. */
const EVAL = { evalId: "ev_1", name: "cases" };
let baseline = null;
const STORE = mkdtempSync(join(tmpdir(), "ratel-test-server-"));
const versions = new Map();
const runs = new Map();

const server = createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  const origin = `http://${req.headers.host}`;
  log(`${req.method} ${path}`);
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${KEY}`) {
    return send(401, { error: "unauthorized", message: "The API key is not valid." });
  }
  try {
    let m;
    if (req.method === "POST" && path === "/api/v1/sandboxes/versions") {
      const body = await json(req);
      const problem = validate("create-version.request", body)[0];
      if (problem) return send(400, { error: "invalid", message: `${problem.path} ${problem.message}` });
      const versionId = `v_${versions.size + 1}`;
      versions.set(versionId, {
        versionId,
        name: body.config.name,
        status: "uploading",
        reason: null,
        image: body.image,
        git: body.git ?? null,
        bundle: body.bundle,
        config: body.config,
        createdAt: new Date().toISOString(),
        url: `${origin}/sandboxes/${body.config.name}/versions/${versionId}`,
      });
      log(`  config ${body.config.name}: tools ${JSON.stringify(body.config.tools ?? {})}`);
      return send(201, {
        versionId,
        upload: {
          method: "PUT",
          url: `${origin}/api/v1/sandboxes/versions/${versionId}/bundle`,
          headers: { "content-type": "application/gzip" },
          authorize: true,
        },
      });
    }
    if (req.method === "PUT" && (m = /^\/api\/v1\/sandboxes\/versions\/([^/]+)\/bundle$/.exec(path))) {
      const version = versions.get(m[1]);
      if (!version) return send(404, { error: "not_found", message: "No such version." });
      const file = join(STORE, `${version.versionId}.tar.gz`);
      const hash = createHash("sha256");
      let bytes = 0;
      req.on("data", (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;
      });
      await pipeline(req, createWriteStream(file));
      if (hash.digest("hex") !== version.bundle.sha256 || bytes !== version.bundle.bytes) {
        return send(409, { error: "bundle_mismatch", message: "The tarball does not match its SHA-256 and size." });
      }
      log(`  stored ${(bytes / 1e6).toFixed(1)} MB`);
      version.file = file;
      version.status = "uploaded";
      return send(204);
    }
    if (req.method === "POST" && (m = /^\/api\/v1\/sandboxes\/versions\/([^/]+)\/finalize$/.exec(path))) {
      const version = versions.get(m[1]);
      if (!version) return send(404, { error: "not_found", message: "No such version." });
      if (version.status === "uploaded") {
        version.status = "preparing";
        prepare(version).catch((error) => {
          version.status = "failed";
          version.reason = error.message;
        });
      }
      return send(202, view(version));
    }
    if (req.method === "GET" && (m = /^\/api\/v1\/sandboxes\/versions\/([^/]+)$/.exec(path))) {
      const version = versions.get(m[1]);
      return version ? send(200, view(version)) : send(404, { error: "not_found", message: "No such version." });
    }
    if (req.method === "POST" && path === "/api/v1/sandbox-runs") {
      const body = await json(req);
      const problem = validate("start-run.request", body)[0];
      if (problem) return send(400, { error: "invalid", message: `${problem.path} ${problem.message}` });
      const version = body.versionId
        ? versions.get(body.versionId)
        : [...versions.values()].reverse().find((v) => v.name === body.name && v.status === "ready");
      if (!version || version.status !== "ready") {
        return send(404, { error: "not_found", message: "No ready version of this agent." });
      }
      const runId = `r_${runs.size + 1}`;
      const run = { runId, versionId: version.versionId, status: "running", input: body.input, params: body.params ?? {} };
      run.url = `${origin}/sandboxes/runs/${runId}`;
      runs.set(runId, run);
      execute(version, body).then((result) => Object.assign(run, result));
      return send(202, run);
    }
    if (req.method === "GET" && (m = /^\/api\/v1\/sandbox-runs\/([^/]+)$/.exec(path))) {
      const run = runs.get(m[1]);
      return run ? send(200, run) : send(404, { error: "not_found", message: "No such run." });
    }
    if (req.method === "POST" && path === "/api/v1/evals/experiments") {
      const [status, started] = start(await json(req), origin);
      return send(status, status === 201 ? { experimentId: started.experimentId, state: started.state, url: started.url } : started);
    }
    if (req.method === "POST" && path === "/api/v1/evals/runs") {
      const body = await json(req);
      if (body.evals && !body.evals.every(isEval)) return send(404, { error: "not_found", message: "No such eval." });
      const [status, started] = start(body, origin);
      if (status === 201) return send(201, { v: 1, runs: [started] });
      return status === 409 ? send(201, { v: 1, runs: [{ eval: EVAL.name, evalId: EVAL.evalId, ...started }] }) : send(status, started);
    }
    if (req.method === "POST" && (m = /^\/api\/v1\/evals\/([^/]+)\/runs$/.exec(path))) {
      if (!isEval(decodeURIComponent(m[1]))) return send(404, { error: "not_found", message: "No such eval." });
      const [status, started] = start(await json(req), origin);
      return send(status, status === 201 ? { v: 1, ...started } : started);
    }
    if (req.method === "GET" && path === "/api/v1/evals/setup-guide") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      return res.end(readFileSync(join(HERE, "fixtures", "evals-setup-guide.md"), "utf8"));
    }
    if (req.method === "GET" && path === "/api/v1/evals") {
      return send(200, { v: 1, evals: [{ ...EVAL, cases: CASES.length, scorers: 1, baselineScore: null, newestScore: null, series: [] }] });
    }
    if (req.method === "GET" && (m = /^\/api\/v1\/evals\/experiments\/([^/]+)$/.exec(path))) {
      const experiment = experiments.get(m[1]);
      return experiment ? send(200, experiment) : send(404, { error: "not_found", message: "No such experiment." });
    }
    // One eval: the baseline of the eval (?eval=) is the pin of the server.
    if (path === "/api/v1/evals/baseline" && req.method === "GET") return send(200, { baseline });
    if (path === "/api/v1/evals/baseline" && req.method === "PUT") {
      const { experimentId } = await json(req);
      const experiment = experiments.get(experimentId);
      if (!experiment || experiment.state !== "completed") {
        return send(409, { error: "not_completed", message: "The experiment has not ended." });
      }
      baseline = { experimentId, url: experiment.url, pinnedBy: "test-server", pinnedAt: new Date().toISOString() };
      return send(200, { baseline });
    }
    if (req.method === "GET" && (m = /^\/api\/v1\/evals\/experiments\/([^/]+)\/comparison$/.exec(path))) {
      const candidate = experiments.get(m[1]);
      if (!baseline) return send(409, { error: "no_baseline", message: "No baseline is pinned." });
      if (!candidate || candidate.state !== "completed") {
        return send(409, { error: "not_completed", message: "The experiment has not ended." });
      }
      return send(200, compare(experiments.get(baseline.experimentId), candidate, origin));
    }
    send(404, { error: "not_found", message: `No route ${req.method} ${path}.` });
  } catch (error) {
    send(500, { error: "server_error", message: error.message });
  }
});

server.listen(PORT, "127.0.0.1", () => log(`test server on http://127.0.0.1:${PORT}/api/v1 (key ${KEY})`));

/** Starts a run of the eval: [201, the started run] or [status, the refusal]. */
function start(body, origin) {
  const version =
    (body.sandboxVersion ?? "latest") === "latest"
      ? [...versions.values()].reverse().find((v) => v.status === "ready")
      : versions.get(body.sandboxVersion);
  if (!version || version.status !== "ready") return [404, { error: "not_found", message: "No ready version." }];
  if (CASES.length === 0) return [409, { error: "no_cases", message: "The eval has no case." }];
  const variants = combinations(body.matrix ?? {}).map((values, index) => ({ index, params: { ...(body.params ?? {}), ...values } }));
  if (variants.length > 12) return [400, { error: "invalid_params", message: "The matrix has more than 12 combinations." }];
  const experimentId = `e_${experiments.size + 1}`;
  const experiment = {
    experimentId,
    evalId: EVAL.evalId,
    state: "running",
    url: `${origin}/evals/experiments/${experimentId}`,
    sandboxVersionId: version.versionId,
    name: body.name ?? null,
    params: body.params ?? {},
    variants: body.matrix ? variants : [],
    run: null,
    counts: { pass: 0, fail: 0, invalid: 0, open: 0 },
    cases: [],
  };
  experiments.set(experimentId, experiment);
  log(`  experiment ${experimentId} on ${version.versionId} params ${JSON.stringify(experiment.params)} variants ${variants.length}`);
  evaluate(version, experiment, body.trials ?? 3, variants);
  return [201, { eval: EVAL.name, evalId: EVAL.evalId, experimentId, state: "running", url: experiment.url }];
}

function isEval(nameOrId) {
  return nameOrId === EVAL.name || nameOrId === EVAL.evalId;
}

/** Each combination of the values of a matrix, as params. No matrix: one empty combination. */
function combinations(matrix) {
  return Object.entries(matrix).reduce(
    (all, [name, values]) => all.flatMap((params) => values.map((value) => ({ ...params, [name]: value }))),
    [{}],
  );
}

/** docker load, then the smoke check: input.example with all tools simulated. */
async function prepare(version) {
  const loaded = await sh("docker", ["load"], createReadStream(version.file).pipe(createGunzip()));
  const ref = /Loaded image(?: ID)?: (\S+)/.exec(loaded.stdout)?.[1];
  if (!ref) throw new Error(`docker load gave no image: ${loaded.stderr.trim()}`);
  version.ref = `ratel-test-server/${version.name}:${version.versionId}`;
  await sh("docker", ["tag", ref, version.ref]);
  log(`  loaded ${version.ref}, smoke check`);
  const tools = Object.keys(version.config.tools ?? {}).map((name) => `${name}=simulated`);
  const result = await runImage(version, { tools });
  version.smoke = {
    ok: !result.error,
    ...(result.response ? { output: result.response.output } : {}),
    durationMs: result.durationMs,
    logs: result.logs,
    ...(result.error ? { error: result.error } : {}),
  };
  version.status = result.error ? "failed" : "ready";
  version.reason = result.error ? "The smoke check failed." : null;
  log(`  ${version.versionId} ${version.status}`);
}

async function execute(version, body) {
  const params = Object.entries(body.params ?? {}).map(([k, v]) => `${k}=${v}`);
  const tools = Object.entries(body.tools ?? {}).map(([k, v]) => `${k}=${v.mode}`);
  const result = await runImage(version, { input: JSON.stringify(body.input), params, tools });
  log(`  run on ${version.versionId}: ${result.error ? "failed" : "completed"}`);
  return result.error
    ? { status: "failed", error: result.error, logs: result.logs }
    : { status: "completed", ...result.response, logs: result.logs };
}

/** One run of the loaded image with `ratel run --local`, so the contract checks are the CLI's. */
async function runImage(version, { input, params = [], tools = [] }) {
  const folder = mkdtempSync(join(STORE, "run-"));
  writeFileSync(join(folder, "ratel.yaml"), JSON.stringify(version.config));
  const args = [CLI, "run", "--local", "-f", join(folder, "ratel.yaml"), "--image", version.ref, "--json"];
  if (input !== undefined) args.push("--input", input);
  for (const p of params) args.push("--param", p);
  for (const t of tools) args.push("--tool", t);
  const { stdout } = await sh(process.execPath, args);
  const doc = JSON.parse(stdout);
  if (doc.request === undefined) return { error: { code: doc.error, message: doc.message }, logs: "", durationMs: 0 };
  return doc;
}

/** Each case of each variant, `trials` times, one run of the image each. */
async function evaluate(version, experiment, trials, variants) {
  const scored = [];
  for (const variant of variants) {
    const params = Object.entries(variant.params).map(([k, v]) => `${k}=${v}`);
    const total = { pass: 0, fail: 0, invalid: 0, open: 0 };
    for (const [index, spec] of CASES.entries()) {
      const counts = { pass: 0, fail: 0, invalid: 0, open: trials };
      const name = variants.length > 1 ? `${spec.name} [variant ${variant.index}]` : spec.name;
      experiment.cases.push({ caseId: `c_${index + 1}_${variant.index}`, name, number: 1, counts });
      for (let trial = 0; trial < trials; trial++) {
        const result = await runImage(version, { input: JSON.stringify(spec.input), params });
        counts.open -= 1;
        if (result.error) counts.invalid += 1;
        else if (JSON.stringify(result.response.output).includes(spec.expect.contains)) counts.pass += 1;
        else counts.fail += 1;
      }
      for (const key of ["pass", "fail", "invalid"]) total[key] += counts[key];
      log(`  ${experiment.experimentId} ${name}: ${counts.pass} pass, ${counts.fail} fail, ${counts.invalid} invalid`);
    }
    const valid = total.pass + total.fail;
    scored.push({ index: variants.length > 1 ? variant.index : null, params: variant.params, score: valid ? total.pass / valid : null, counts: total });
  }
  for (const key of ["pass", "fail", "invalid"]) {
    experiment.counts[key] = experiment.cases.reduce((n, c) => n + c.counts[key], 0);
  }
  const scores = scored.map((v) => v.score).filter((score) => score !== null);
  experiment.run = {
    score: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    rule: "The score of the run is the mean of the scores of its variants.",
    variants: scored,
  };
  experiment.state = "completed";
}

/** The verdict rule of protocol/evals/v1. */
function compare(before, after, origin) {
  const status = (c) => (c.counts.fail > 0 ? "fail" : c.counts.pass > 0 ? "pass" : "invalid");
  const side = (c) => (c ? { number: c.number, status: status(c), counts: c.counts } : null);
  const rows = after.cases.map((c) => {
    const old = before.cases.find((b) => b.caseId === c.caseId);
    const [a, b] = [old && status(old), status(c)];
    const change = !old ? "added" : a === "pass" && b === "fail" ? "regressed" : a === "fail" && b === "pass" ? "improved" : a === b ? "unchanged" : "changed";
    return { caseId: c.caseId, name: c.name, change, baseline: side(old), candidate: side(c) };
  });
  const changes = rows.map((r) => r.change);
  const verdict = changes.includes("regressed")
    ? "regressed"
    : rows.some((r) => r.candidate?.status === "invalid" || r.baseline?.status === "invalid")
      ? "inconclusive"
      : changes.includes("improved")
        ? "improved"
        : "unchanged";
  return {
    v: 1,
    verdict,
    rule: "Regressed: a case went from pass to fail.",
    url: `${after.url}/compare`,
    baseline: { ...baseline },
    candidate: { experimentId: after.experimentId, url: after.url },
    changedCases: rows.filter((r) => r.change !== "unchanged"),
    otherCases: rows.filter((r) => r.change === "unchanged"),
  };
}

function sh(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input) input.pipe(child.stdin);
    else child.stdin.end();
  });
}

function view({ file, ref, ...version }) {
  return version;
}

async function json(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
}

function log(line) {
  process.stdout.write(`[test-server] ${line}\n`);
}
