import { BasicTracerProvider, InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { VCS_REF_HEAD_REVISION } from "@ratel-ai/telemetry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitFromEnv } from "./commit.js";
import { RatelSpanProcessor } from "./processor.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const VARS = [
  "RATEL_COMMIT",
  "GITHUB_SHA",
  "VERCEL_GIT_COMMIT_SHA",
  "RENDER_GIT_COMMIT",
  "RAILWAY_GIT_COMMIT_SHA",
  "HEROKU_SLUG_COMMIT",
  "SOURCE_VERSION",
];

/** The attributes of the spans a provider with the Ratel processor exports: a root and a child. */
async function exported() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new RatelSpanProcessor({ exporter, spanFilter: () => true })],
  });
  const tracer = provider.getTracer("test");
  tracer.startActiveSpan("invoke_agent support", (root) => {
    tracer.startSpan("chat gpt-5").end();
    root.end();
  });
  await provider.forceFlush();
  return exporter.getFinishedSpans().map((span) => span.attributes[VCS_REF_HEAD_REVISION]);
}

describe("commitFromEnv", () => {
  it("reads the variables in priority order, in lower case", () => {
    expect(commitFromEnv({ GITHUB_SHA: "a".repeat(40), RATEL_COMMIT: "B".repeat(12) })).toBe(
      "b".repeat(12),
    );
  });

  it("skips a value that is not a sha", () => {
    expect(commitFromEnv({ RATEL_COMMIT: "main", VERCEL_GIT_COMMIT_SHA: "abc1234" })).toBe(
      "abc1234",
    );
    expect(commitFromEnv({ SOURCE_VERSION: "abc123" })).toBeUndefined();
    expect(commitFromEnv({ SOURCE_VERSION: "a".repeat(41) })).toBeUndefined();
  });

  it("is undefined with no commit variable", () => {
    expect(commitFromEnv({})).toBeUndefined();
  });
});

describe("RatelSpanProcessor — the running commit", () => {
  // CI sets GITHUB_SHA: every test starts with no commit variable.
  beforeEach(() => {
    for (const name of VARS) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stamps vcs.ref.head.revision on every span when GITHUB_SHA is set", async () => {
    vi.stubEnv("GITHUB_SHA", SHA);
    expect(await exported()).toEqual([SHA, SHA]);
  });

  it("prefers RATEL_COMMIT", async () => {
    vi.stubEnv("GITHUB_SHA", SHA);
    vi.stubEnv("RATEL_COMMIT", "abcdef1");
    expect(await exported()).toEqual(["abcdef1", "abcdef1"]);
  });

  it("keeps a commit the host set on the span", async () => {
    vi.stubEnv("GITHUB_SHA", SHA);
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new RatelSpanProcessor({ exporter, spanFilter: () => true })],
    });
    provider
      .getTracer("test")
      .startSpan("chat", { attributes: { [VCS_REF_HEAD_REVISION]: "deadbeefcafe" } })
      .end();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()[0].attributes[VCS_REF_HEAD_REVISION]).toBe("deadbeefcafe");
  });

  it("sends nothing new with no commit variable", async () => {
    expect(await exported()).toEqual([undefined, undefined]);
  });

  it("ignores a value that is not a sha", async () => {
    vi.stubEnv("RATEL_COMMIT", "not-a-commit");
    expect(await exported()).toEqual([undefined, undefined]);
  });
});
