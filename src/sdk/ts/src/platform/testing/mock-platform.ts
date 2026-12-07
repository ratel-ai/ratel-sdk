import { createHash } from "node:crypto";
import { promptVariables } from "../prompt-template.js";
import type {
  AgentConfigModel,
  AgentConfigPrompt,
  AgentConfigSettingValue,
  AnalyzeResult,
  Catalog,
  CatalogV2,
  ConversationMessage,
  ExtractedIntent,
  ImportReport,
  NewSkillInput,
  NewSkillPatch,
  PlatformSkill,
  PlatformSuggestion,
  RuntimeCatalogOverride,
  RuntimeCatalogSnapshot,
  RuntimeEvent,
  SkillStatus,
  SuggestionStatus,
  SuggestionType,
  UpdateSkillInput,
  WireSkill,
  WireSkillV2,
} from "../types.js";
import { SKILL_STATUSES, SUGGESTION_STATUSES, SUGGESTION_TYPES } from "../types.js";
import { canonicalSet, canonicalSetV2, ifNoneMatchMatches, resolve, resolveV2 } from "../wire.js";

/**
 * An in-process mock of the Ratel Platform surface, exposed as a
 * fetch-compatible handler for `PlatformClientOptions.fetch`. Node-only (SHA-256 via
 * node:crypto).
 *
 * Routes and error bodies mirror ratel-platform's v1 handlers. The intent
 * *extraction* here is a deterministic fixture — an intent per unique user
 * message, covered when a published skill's name tokens all appear in it — not
 * a reimplementation of the server pipeline.
 */

export interface MockPlatformOptions {
  /** Expected Bearer key. Default "rtl_test_key". */
  apiKey?: string;
  /** Seed published skills (global + per-subject layers). */
  catalog?: CatalogV2;
  /** Seed suggestions. */
  suggestions?: Partial<PlatformSuggestion>[];
  /** Injectable clock, default `() => new Date().toISOString()`. */
  now?: () => string;
}

const PROJECT_ID = "proj_mock";

/** An intent graph that MockPlatform stores for one source. */
export interface MockIntentGraph {
  rev: number;
  graph: Record<string, unknown>;
  etag: string;
}

/** One request that MockPlatform received on `POST /tools/pick`. */
export interface MockToolPick {
  query: string;
  mode: string;
  topK: number;
}

/** A prompt for {@link MockPlatform.seedPrompt}: the published copy, with defaults. */
export interface MockPromptSeed {
  name: string;
  text: string;
  /** Default `""`. */
  description?: string;
  /** Default 1. Move it on each change, as the platform does: the ETag hashes the versions. */
  version?: number;
}

/** A model for {@link MockPlatform.seedModel}: the published copy, with defaults. */
export interface MockModelSeed {
  name: string;
  provider: string;
  model: string;
  /** Default `""`. */
  description?: string;
  /** Default `{}`. */
  settings?: Record<string, AgentConfigSettingValue>;
  /** Default 1. Move it on each change, as the platform does: the ETag hashes the versions. */
  version?: number;
}

/** A row in the mock's recurring-ask ledger. */
interface QueryIntentRow {
  id: string;
  text: string;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  endUserId: string | null;
}

/** A mock async job. Jobs resolve synchronously (status `done` on creation). */
interface JobRow {
  id: string;
  kind: string;
  status: "queued" | "running" | "done" | "error";
  result: unknown;
  error: string | null;
}

export class MockPlatform {
  readonly apiKey: string;
  readonly skills = new Map<string, PlatformSkill>();
  readonly suggestions = new Map<string, PlatformSuggestion>();
  /** fetch-compatible handler; pass as `PlatformClientOptions.fetch`. */
  readonly fetch: typeof fetch;

  private readonly now: () => string;
  private seq = 0;
  /** Preserves source layers even when a conformance vector reuses an id across scopes. */
  private readonly catalogRows: PlatformSkill[] = [];
  private readonly analyzeCache = new Map<string, AnalyzeResult>();
  /** The distilled recurring-ask ledger (`query_intents`), keyed by id. */
  private readonly queryIntents = new Map<string, QueryIntentRow>();
  /** Async jobs, keyed by id. */
  private readonly jobs = new Map<string, JobRow>();
  private readonly runtimeCatalogOverrides = new Map<string, RuntimeCatalogOverride>();
  /** Runtime events received on `POST /events`, in arrival order. */
  readonly runtimeEvents: RuntimeEvent[] = [];
  /** Catalog snapshots received on `PUT /catalog/snapshot`, in arrival order. */
  readonly catalogSnapshots: RuntimeCatalogSnapshot[] = [];
  /** Stored intent graphs by source id, from `PUT /intent-graph` or {@link seedIntentGraph}. */
  readonly intentGraphs = new Map<string, MockIntentGraph>();
  /** Requests received on `POST /tools/pick`, in arrival order. */
  readonly toolPicks: MockToolPick[] = [];
  /** `false` answers `GET /agent-config` with 404, as the platform does while the feature is off. */
  agentConfigEnabled = true;
  private readonly agentPrompts = new Map<string, AgentConfigPrompt>();
  private readonly agentModels = new Map<string, AgentConfigModel>();

  constructor(options: MockPlatformOptions = {}) {
    this.apiKey = options.apiKey ?? "rtl_test_key";
    this.now = options.now ?? (() => new Date().toISOString());
    if (options.catalog) this.seedCatalog(options.catalog);
    for (const partial of options.suggestions ?? []) this.seedSuggestion(partial);
    this.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(this.handle(input, init))) as typeof fetch;
  }

  /** Store an intent graph for `sourceId`, as if a runtime had pushed it. */
  seedIntentGraph(sourceId: string, graph: { rev: number } & Record<string, unknown>): void {
    this.intentGraphs.set(sourceId, { rev: graph.rev, graph, etag: `"ig-${this.seq++}"` });
  }

  /** Seed or replace one runtime-catalog override. */
  seedRuntimeCatalogOverride(override: RuntimeCatalogOverride): void {
    this.runtimeCatalogOverrides.set(runtimeCatalogOverrideKey(override), { ...override });
  }

  /** Remove every seeded runtime-catalog override. */
  clearRuntimeCatalogOverrides(): void {
    this.runtimeCatalogOverrides.clear();
  }

  /** Publish or replace one prompt of `GET /agent-config`. */
  seedPrompt(seed: MockPromptSeed): AgentConfigPrompt {
    const prompt: AgentConfigPrompt = {
      id: seed.name,
      name: seed.name,
      description: seed.description ?? "",
      text: seed.text,
      variables: promptVariables(seed.text),
      version: seed.version ?? 1,
    };
    this.agentPrompts.set(seed.name, prompt);
    return prompt;
  }

  /** Publish or replace one model of `GET /agent-config`. */
  seedModel(seed: MockModelSeed): AgentConfigModel {
    const model: AgentConfigModel = {
      id: seed.name,
      name: seed.name,
      description: seed.description ?? "",
      provider: seed.provider,
      model: seed.model,
      settings: { ...(seed.settings ?? {}) },
      version: seed.version ?? 1,
    };
    this.agentModels.set(seed.name, model);
    return model;
  }

  /** Unpublish every prompt and model. */
  clearAgentConfig(): void {
    this.agentPrompts.clear();
    this.agentModels.clear();
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  private seedCatalog(catalog: CatalogV2): void {
    for (const sk of catalog.global) this.insertSkill(sk, null, "published");
    for (const [subject, skills] of Object.entries(catalog.subjects ?? {})) {
      for (const sk of skills) this.insertSkill(sk, subject, "published");
    }
  }

  private insertSkill(
    wire: Omit<WireSkill, "id"> & { id?: string; searchableDescription?: string | null },
    endUserId: string | null,
    status: SkillStatus,
  ): PlatformSkill {
    const ts = this.now();
    const skill: PlatformSkill = {
      id: wire.id ?? this.nextId("sk"),
      name: wire.name,
      description: wire.description,
      searchableDescription: wire.searchableDescription ?? null,
      tags: wire.tags ?? [],
      tools: wire.tools ?? [],
      metadata: wire.metadata ?? {},
      body: wire.body,
      status,
      version: 1,
      endUserId,
      model: null,
      createdAt: ts,
      updatedAt: ts,
      publishedAt: status === "published" ? ts : null,
    };
    this.skills.set(skill.id, skill);
    this.catalogRows.push(skill);
    return skill;
  }

  seedSuggestion(partial: Partial<PlatformSuggestion>): PlatformSuggestion {
    const ts = this.now();
    const suggestion: PlatformSuggestion = {
      id: this.nextId("sug"),
      projectId: PROJECT_ID,
      type: "new_skill",
      signalKind: "coverage_gap",
      status: "pending",
      rationale: "seeded",
      evidence: {},
      targetSkillId: null,
      targetSkillExpectedVersion: null,
      sourceQueryIntentId: null,
      endUserId: null,
      patch: {},
      retrievabilityPreview: {},
      createdSkillId: null,
      model: null,
      createdAt: ts,
      updatedAt: ts,
      reviewedAt: null,
      appliedAt: null,
      ...partial,
    };
    this.suggestions.set(suggestion.id, suggestion);
    return suggestion;
  }

  /* — routing ————————————————————————————————————————————————————————————— */

  private async handle(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? String(input) : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const catalogVersion = catalogVersionFromPath(url.pathname);

    if (headers.get("authorization") !== `Bearer ${this.apiKey}`) {
      if (catalogVersion === 2) {
        return Response.json(
          { error: { code: "unauthorized", message: "Invalid or revoked API key." } },
          { status: 401 },
        );
      }
      return Response.json({ error: "Invalid or revoked API key." }, { status: 401 });
    }

    if (method === "GET" && catalogVersion !== null) {
      return this.getCatalog(url, headers, catalogVersion);
    }

    // Accept both the public "/v1" contract and the "/api/v1" application route.
    const path = url.pathname.replace(/^.*?\/(?:api\/)?v1/, "") || url.pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const seg = path.split("/").filter(Boolean);

    if (path === "/skills" && method === "GET") return this.listSkills(url);
    if (path === "/runtime-catalog/overrides" && method === "GET") {
      return this.getRuntimeCatalogOverrides(headers);
    }
    if (path === "/agent-config" && method === "GET") return this.getAgentConfig(headers);
    if (path === "/skills" && method === "POST")
      return this.createSkill(body as unknown as NewSkillInput);
    if (path === "/skills/import" && method === "POST")
      return this.importSkills((body.skills ?? []) as NewSkillInput[]);
    if (seg[0] === "skills" && seg.length === 2 && method === "GET")
      return this.getSkill(seg[1] as string);
    if (seg[0] === "skills" && seg.length === 2 && method === "PATCH")
      return this.updateSkill(seg[1] as string, body as unknown as UpdateSkillInput);
    if (seg[0] === "skills" && seg.length === 3 && method === "POST")
      return this.transitionSkill(seg[1] as string, seg[2] as string, body);
    if (path === "/suggestions" && method === "GET") return this.listSuggestions(url);
    if (path === "/suggestions/generate" && method === "POST") return this.generateSuggestions();
    if (seg[0] === "suggestions" && seg.length === 2 && method === "GET")
      return this.getSuggestion(seg[1] as string);
    if (seg[0] === "suggestions" && seg.length === 3 && method === "POST")
      return this.reviewSuggestion(seg[1] as string, seg[2] as string);
    if (path === "/intents/analyze" && method === "POST") return this.analyze(body);
    if (path === "/intents" && method === "GET") return this.listIntents(url);
    if (seg[0] === "intents" && seg.length === 3 && seg[2] === "suggest" && method === "POST")
      return this.suggestIntent(seg[1] as string);
    if (seg[0] === "jobs" && seg.length === 2 && method === "GET")
      return this.getJob(seg[1] as string);
    if (path === "/events" && method === "POST") return this.receiveEvents(body);
    if (path === "/catalog/snapshot" && method === "PUT") return this.receiveSnapshot(body);
    if (path === "/intent-graph" && method === "GET") return this.getIntentGraph(url, headers);
    if (path === "/intent-graph" && method === "PUT") return this.putIntentGraph(body);
    if (path === "/tools/pick" && method === "POST") return this.pickTools(body);

    return Response.json({ error: "not_found" }, { status: 404 });
  }

  private receiveEvents(body: Record<string, unknown>): Response {
    const events = Array.isArray(body.events) ? (body.events as RuntimeEvent[]) : [];
    this.runtimeEvents.push(...events);
    return Response.json({ accepted: events.length, duplicates: 0, rejected: [] }, { status: 202 });
  }

  private receiveSnapshot(body: Record<string, unknown>): Response {
    const snapshot = body as unknown as RuntimeCatalogSnapshot;
    this.catalogSnapshots.push(snapshot);
    const catalogVersion = `cv-${this.seq++}`;
    return Response.json(
      {
        sourceId: snapshot.source_id,
        catalogVersion,
        tools: snapshot.tools?.length ?? 0,
        unchanged: false,
      },
      { headers: { ETag: `"${catalogVersion}"` } },
    );
  }

  private getIntentGraph(url: URL, headers: Headers): Response {
    const stored = this.intentGraphs.get(url.searchParams.get("source") ?? "");
    if (stored === undefined) return Response.json({ error: "not_found" }, { status: 404 });
    if (headers.get("if-none-match") === stored.etag) {
      return new Response(null, { status: 304, headers: { ETag: stored.etag } });
    }
    return Response.json(
      { sourceId: url.searchParams.get("source"), rev: stored.rev, graph: stored.graph },
      { headers: { ETag: stored.etag } },
    );
  }

  private putIntentGraph(body: Record<string, unknown>): Response {
    const sourceId = String(body.source_id ?? "");
    const graph = (isRecord(body.graph) ? body.graph : {}) as Record<string, unknown>;
    const rev = typeof graph.rev === "number" ? graph.rev : 0;
    const etag = `"ig-${this.seq++}"`;
    this.intentGraphs.set(sourceId, { rev, graph, etag });
    return Response.json({ sourceId, rev }, { headers: { ETag: etag } });
  }

  /**
   * Rank the tools of the latest catalog snapshot by how many query words their
   * name and description contain. A stand-in for the Platform Tool Picker.
   */
  private pickTools(body: Record<string, unknown>): Response {
    const pick: MockToolPick = {
      query: String(body.query ?? ""),
      mode: String(body.mode ?? "precise"),
      topK: typeof body.top_k === "number" ? body.top_k : 5,
    };
    this.toolPicks.push(pick);
    const words = pick.query.toLowerCase().split(/\W+/).filter(Boolean);
    const tools = (this.catalogSnapshots.at(-1)?.tools ?? [])
      .map((tool) => {
        const text = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
        const hits = words.filter((word) => text.includes(word)).length;
        return {
          id: tool.id,
          name: tool.name,
          description: tool.description ?? "",
          score: words.length === 0 ? 0 : hits / words.length,
        };
      })
      .filter((tool) => tool.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, pick.topK);
    return Response.json({
      mode: pick.mode,
      tools,
      confident: tools.length > 0,
      usage: { candidates: tools.length, questions: 0, input_tokens: 0 },
    });
  }

  private getRuntimeCatalogOverrides(headers: Headers): Response {
    const body = {
      overrides: [...this.runtimeCatalogOverrides.values()].sort(compareRuntimeOverrides),
    };
    const etag = `"${createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex")}"`;
    const responseHeaders = { etag, "cache-control": "no-cache" };
    if (ifNoneMatchMatches(headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: responseHeaders });
    }
    return Response.json(body, { headers: responseHeaders });
  }

  /**
   * The published prompts and models under the platform's config version: the SHA-256 of the
   * sorted `kind:id:version` lines of the published items.
   */
  private getAgentConfig(headers: Headers): Response {
    if (!this.agentConfigEnabled) {
      return Response.json(
        { error: { code: "not_found", message: "Agent config is off for this project." } },
        { status: 404 },
      );
    }
    const byName = <T extends { name: string }>(items: Iterable<T>): T[] =>
      [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const prompts = byName(this.agentPrompts.values());
    const models = byName(this.agentModels.values());
    const lines = [
      ...prompts.map((p) => `prompt:${p.id}:${p.version}`),
      ...models.map((m) => `model:${m.id}:${m.version}`),
    ].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    const configVersion = createHash("sha256").update(lines.join("\n"), "utf8").digest("hex");
    const responseHeaders = { etag: `"${configVersion}"`, "cache-control": "no-cache" };
    if (ifNoneMatchMatches(headers.get("if-none-match"), responseHeaders.etag)) {
      return new Response(null, { status: 304, headers: responseHeaders });
    }
    return Response.json({ configVersion, prompts, models }, { headers: responseHeaders });
  }

  /* — catalog ————————————————————————————————————————————————————————————— */

  /** The published set as a layered source catalog. */
  private publishedCatalog(): Catalog {
    const global: WireSkill[] = [];
    const subjects: Record<string, WireSkill[]> = {};
    for (const sk of this.catalogRows) {
      if (sk.status !== "published") continue;
      const wire: WireSkill = {
        id: sk.id,
        name: sk.name,
        description: sk.description,
        tags: sk.tags,
        tools: sk.tools,
        metadata: sk.metadata,
        body: sk.body,
      };
      if (sk.endUserId === null) {
        global.push(wire);
      } else {
        const layer = subjects[sk.endUserId] ?? [];
        layer.push(wire);
        subjects[sk.endUserId] = layer;
      }
    }
    return { global, subjects };
  }

  /** The v2 published set, including a canonical nullable override. */
  private publishedCatalogV2(): CatalogV2 {
    const global: WireSkillV2[] = [];
    const subjects: Record<string, WireSkillV2[]> = {};
    for (const skill of this.catalogRows) {
      if (skill.status !== "published") continue;
      const wire: WireSkillV2 = {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        searchableDescription: skill.searchableDescription,
        tags: skill.tags,
        tools: skill.tools,
        metadata: skill.metadata,
        body: skill.body,
      };
      if (skill.endUserId === null) {
        global.push(wire);
      } else {
        const layer = subjects[skill.endUserId] ?? [];
        layer.push(wire);
        subjects[skill.endUserId] = layer;
      }
    }
    return { global, subjects };
  }

  private getCatalog(url: URL, headers: Headers, version: 1 | 2): Response {
    const scope = url.searchParams.get("scope");
    const skills =
      version === 1
        ? resolve(this.publishedCatalog(), scope)
        : resolveV2(this.publishedCatalogV2(), scope);
    const canonical = version === 1 ? canonicalSet(skills) : canonicalSetV2(skills);
    const hex = createHash("sha256").update(canonical, "utf8").digest("hex");
    const etag = `"${hex}"`;
    const responseHeaders = { etag, "cache-control": "no-cache" };
    if (ifNoneMatchMatches(headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers: responseHeaders });
    }
    return Response.json({ catalogVersion: hex, skills }, { headers: responseHeaders });
  }

  /* — skills —————————————————————————————————————————————————————————————— */

  private listSkills(url: URL): Response {
    const status = url.searchParams.get("status");
    if (status && !SKILL_STATUSES.includes(status as SkillStatus)) {
      return Response.json({ error: "invalid", reason: "invalid_status" }, { status: 400 });
    }
    const endUserId = url.searchParams.get("endUserId");
    const skills = [...this.skills.values()].filter(
      (sk) => (!status || sk.status === status) && (!endUserId || sk.endUserId === endUserId),
    );
    return Response.json({ count: skills.length, skills });
  }

  private getSkill(id: string): Response {
    const skill = this.skills.get(id);
    if (!skill) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ skill });
  }

  private activeNames(): Set<string> {
    return new Set(
      [...this.skills.values()].filter((sk) => sk.status !== "archived").map((sk) => sk.name),
    );
  }

  private createSkill(input: NewSkillInput): Response {
    if (!input.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.name)) {
      return Response.json({ error: "invalid", reason: "invalid_name" }, { status: 400 });
    }
    if (this.activeNames().has(input.name)) {
      return Response.json({ error: "conflict", reason: "name_conflict" }, { status: 409 });
    }
    const skill = this.insertSkill(
      {
        ...input,
        tags: input.tags ?? [],
        tools: input.tools ?? [],
        metadata: input.metadata ?? {},
      },
      input.endUserId ?? null,
      input.status ?? "draft",
    );
    return Response.json({ skill }, { status: 201 });
  }

  private updateSkill(id: string, input: UpdateSkillInput): Response {
    const skill = this.skills.get(id);
    if (!skill) return Response.json({ error: "not_found" }, { status: 404 });
    // The version guard is opt-in: absent ⇒ unconditional edit, like the server.
    if (input.expectedVersion !== undefined && skill.version !== input.expectedVersion) {
      return Response.json({ error: "conflict", reason: "version_conflict" }, { status: 409 });
    }
    if (
      input.name !== undefined &&
      input.name !== skill.name &&
      this.activeNames().has(input.name)
    ) {
      return Response.json({ error: "conflict", reason: "name_conflict" }, { status: 409 });
    }
    const { expectedVersion: _v, ...patch } = input;
    Object.assign(skill, stripUndefined(patch as Record<string, unknown>), {
      version: skill.version + 1,
      updatedAt: this.now(),
    });
    return Response.json({ skill });
  }

  private transitionSkill(id: string, action: string, body: Record<string, unknown>): Response {
    if (action !== "publish" && action !== "archive") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    const skill = this.skills.get(id);
    if (!skill) return Response.json({ error: "not_found" }, { status: 404 });
    // The version guard is opt-in: absent ⇒ unconditional transition, like the server.
    if (body.expectedVersion !== undefined && skill.version !== body.expectedVersion) {
      return Response.json({ error: "conflict", reason: "version_conflict" }, { status: 409 });
    }
    skill.status = action === "publish" ? "published" : "archived";
    if (action === "publish") skill.publishedAt = this.now();
    skill.version += 1;
    skill.updatedAt = this.now();
    return Response.json({ skill });
  }

  private importSkills(inputs: NewSkillInput[]): Response {
    const report: ImportReport = { created: [], updated: [], unchanged: [] };
    for (const input of inputs) {
      const existing = [...this.skills.values()].find(
        (sk) => sk.status !== "archived" && sk.name === input.name,
      );
      if (!existing) {
        this.insertSkill(
          {
            ...input,
            tags: input.tags ?? [],
            tools: input.tools ?? [],
            metadata: input.metadata ?? {},
          },
          input.endUserId ?? null,
          input.status ?? "draft",
        );
        report.created.push(input.name);
        continue;
      }
      const same =
        existing.description === input.description &&
        existing.searchableDescription === (input.searchableDescription ?? null) &&
        existing.body === input.body &&
        JSON.stringify(existing.tags) === JSON.stringify(input.tags ?? []) &&
        JSON.stringify(existing.tools) === JSON.stringify(input.tools ?? []);
      if (same) {
        report.unchanged.push(input.name);
      } else {
        Object.assign(existing, {
          description: input.description,
          searchableDescription: input.searchableDescription ?? null,
          body: input.body,
          tags: input.tags ?? [],
          tools: input.tools ?? [],
          version: existing.version + 1,
          updatedAt: this.now(),
        });
        report.updated.push(input.name);
      }
    }
    return Response.json(report);
  }

  /* — suggestions ————————————————————————————————————————————————————————— */

  private getSuggestion(id: string): Response {
    const suggestion = this.suggestions.get(id);
    if (!suggestion) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ suggestion });
  }

  private listSuggestions(url: URL): Response {
    const status = url.searchParams.get("status");
    if (status && !SUGGESTION_STATUSES.includes(status as SuggestionStatus)) {
      return Response.json({ error: "invalid", reason: "invalid_status" }, { status: 400 });
    }
    const type = url.searchParams.get("type");
    if (type && !SUGGESTION_TYPES.includes(type as SuggestionType)) {
      return Response.json({ error: "invalid", reason: "invalid_type" }, { status: 400 });
    }
    const endUserId = url.searchParams.get("endUserId");
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 100);
    const suggestions = [...this.suggestions.values()]
      .filter(
        (s) =>
          (!status || s.status === status) &&
          (!type || s.type === type) &&
          (!endUserId || s.endUserId === endUserId),
      )
      .slice(0, limit);
    return Response.json({ count: suggestions.length, suggestions });
  }

  private reviewSuggestion(id: string, action: string): Response {
    if (action !== "approve" && action !== "reject") {
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    const suggestion = this.suggestions.get(id);
    if (!suggestion) return Response.json({ error: "not_found" }, { status: 404 });
    if (suggestion.status !== "pending") {
      return Response.json({ error: "conflict", reason: "not_pending" }, { status: 409 });
    }
    const ts = this.now();
    if (action === "reject") {
      Object.assign(suggestion, { status: "rejected", reviewedAt: ts, updatedAt: ts });
      return Response.json({ suggestion });
    }
    if (suggestion.type === "new_skill") {
      const patch = suggestion.patch as unknown as NewSkillPatch;
      const names = this.activeNames();
      let name = patch.name;
      for (let i = 2; names.has(name); i++) name = `${patch.name}-${i}`;
      const skill = this.insertSkill(
        {
          name,
          description: patch.description,
          tags: patch.tags,
          tools: [],
          metadata: {},
          body: patch.body,
        },
        suggestion.endUserId,
        "draft",
      );
      Object.assign(suggestion, {
        status: "approved",
        createdSkillId: skill.id,
        reviewedAt: ts,
        appliedAt: ts,
        updatedAt: ts,
      });
      return Response.json({ suggestion });
    }
    // edit_skill: apply through the version CAS.
    const target = suggestion.targetSkillId ? this.skills.get(suggestion.targetSkillId) : undefined;
    if (!target) return Response.json({ error: "not_found" }, { status: 404 });
    if (target.version !== suggestion.targetSkillExpectedVersion) {
      return Response.json({ error: "conflict", reason: "version_conflict" }, { status: 409 });
    }
    Object.assign(target, stripUndefined(suggestion.patch), {
      version: target.version + 1,
      updatedAt: ts,
    });
    Object.assign(suggestion, { status: "approved", reviewedAt: ts, appliedAt: ts, updatedAt: ts });
    return Response.json({ suggestion });
  }

  /* — intent analysis (async: analyze → suggest → poll job) ——————————————— */

  /** Find-or-create a recurring-ask ledger row for `(text, endUserId)`. */
  private upsertQueryIntent(text: string, endUserId: string | null): QueryIntentRow {
    for (const qi of this.queryIntents.values()) {
      if (qi.text === text && qi.endUserId === endUserId) {
        qi.occurrences += 1;
        qi.lastSeenAt = this.now();
        return qi;
      }
    }
    const ts = this.now();
    const row: QueryIntentRow = {
      id: this.nextId("qi"),
      text,
      occurrences: 1,
      firstSeenAt: ts,
      lastSeenAt: ts,
      endUserId,
    };
    this.queryIntents.set(row.id, row);
    return row;
  }

  /** Extract intents + score coverage. Does NOT draft (async suggest does). */
  private analyze(body: Record<string, unknown>): Response {
    const messages = (body.messages ?? []) as ConversationMessage[];
    const endUserId = typeof body.endUserId === "string" ? body.endUserId : null;

    const published = resolve(this.publishedCatalog(), endUserId);
    const hex = createHash("sha256").update(canonicalSet(published), "utf8").digest("hex");

    // Content-addressed by conversation + scope + catalog version, like the server:
    // a re-run against the same catalog is a cache hit (and re-uses intent ids).
    // `noCache: true` skips the read and replaces the stored entry (a fresh run).
    const cacheKey = JSON.stringify([messages, endUserId, hex]);
    if (body.noCache !== true) {
      const cachedResult = this.analyzeCache.get(cacheKey);
      if (cachedResult) return Response.json({ ...cachedResult, cached: true });
    }

    const texts = [
      ...new Set(messages.filter((m) => m.role === "user").map((m) => m.content.trim())),
    ].filter(Boolean);
    const intents: ExtractedIntent[] = texts.map((text) => {
      const qi = this.upsertQueryIntent(text, endUserId);
      const lower = text.toLowerCase();
      const match = published.find((sk) =>
        sk.name.split("-").every((token) => lower.includes(token)),
      );
      return {
        id: qi.id,
        text,
        covered: match !== undefined,
        matchedSkillId: match?.id ?? null,
        score: match ? 1 : null,
      };
    });

    const result: AnalyzeResult = {
      runId: this.nextId("run"),
      cached: false,
      catalogVersion: hex,
      intents,
    };
    this.analyzeCache.set(cacheKey, result);
    return Response.json(result);
  }

  /** `GET /intents[?page=]` — the recurring-ask ledger, most-frequent first. */
  private listIntents(url: URL): Response {
    const pageSize = 50;
    const page = Math.max(0, Number.parseInt(url.searchParams.get("page") ?? "0", 10) || 0);
    const all = [...this.queryIntents.values()].sort((a, b) => b.occurrences - a.occurrences);
    const slice = all.slice(page * pageSize, page * pageSize + pageSize).map((qi) => ({
      id: qi.id,
      text: qi.text,
      occurrences: qi.occurrences,
      firstSeenAt: qi.firstSeenAt,
      lastSeenAt: qi.lastSeenAt,
    }));
    return Response.json({
      count: slice.length,
      page,
      pageSize,
      total: all.length,
      intents: slice,
    });
  }

  /** `POST /suggestions/generate` — the mock runs no signal detection, so the
   * job settles immediately as the server's "fully inert run": zero counts,
   * `usedLLM: false`. Registered in the jobs map so `GET /jobs/{id}` resolves. */
  private generateSuggestions(): Response {
    const job: JobRow = {
      id: this.nextId("job"),
      kind: "generate_suggestions",
      status: "done",
      result: {
        coverageGapsFound: 0,
        surfacedNotInvokedFound: 0,
        toolErrorsFound: 0,
        proposalsCreated: 0,
        proposalsSkipped: 0,
        proposalsFailed: 0,
        usedLLM: false,
      },
      error: null,
    };
    this.jobs.set(job.id, job);
    return Response.json({ jobId: job.id, coalesced: false });
  }

  /** `POST /intents/{id}/suggest` — enqueue a drafting job (resolves synchronously
   * in the mock). Dedups against an existing pending or approved draft for the
   * same intent. */
  private suggestIntent(intentId: string): Response {
    const qi = this.queryIntents.get(intentId);
    if (!qi) return Response.json({ error: "not_found" }, { status: 404 });

    // Server contract: a pending OR approved suggestion for the intent suppresses
    // re-drafting; a rejected one does not (the reviewer said no — draft again).
    const existing = [...this.suggestions.values()].find(
      (s) =>
        s.type === "new_skill" &&
        (s.status === "pending" || s.status === "approved") &&
        s.sourceQueryIntentId === intentId,
    );
    let result: { suggestionId: string | null; reason?: "not_configured" | "exists" };
    if (existing) {
      result = { suggestionId: null, reason: "exists" };
    } else {
      const name = slugify(qi.text);
      const suggestion = this.seedSuggestion({
        type: "new_skill",
        signalKind: "coverage_gap",
        status: "pending",
        rationale: `Recurring ask: "${qi.text}"`,
        sourceQueryIntentId: intentId,
        endUserId: qi.endUserId,
        patch: {
          name,
          description: qi.text,
          tags: [],
          body: `# ${name}\n\n${qi.text}\n`,
          model: "mock",
        } satisfies NewSkillPatch as unknown as Record<string, unknown>,
      });
      result = { suggestionId: suggestion.id };
    }

    const job: JobRow = {
      id: this.nextId("job"),
      kind: "suggest_skill",
      status: "done",
      result,
      error: null,
    };
    this.jobs.set(job.id, job);
    return Response.json({ jobId: job.id }, { status: 202 });
  }

  /** `GET /jobs/{id}` — poll an async job. */
  private getJob(id: string): Response {
    const job = this.jobs.get(id);
    if (!job) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json(job);
  }
}

function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "new-skill";
}

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function catalogVersionFromPath(pathname: string): 1 | 2 | null {
  if (pathname === "/catalog") return 1;
  const match = pathname.match(/\/(?:api\/)?v([12])\/catalog$/);
  if (match?.[1] === "1") return 1;
  if (match?.[1] === "2") return 2;
  return null;
}

function runtimeCatalogOverrideKey(override: RuntimeCatalogOverride): string {
  return `${override.kind}\0${override.entryId}`;
}

function compareRuntimeOverrides(a: RuntimeCatalogOverride, b: RuntimeCatalogOverride): number {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.entryId === b.entryId) return 0;
  return a.entryId < b.entryId ? -1 : 1;
}
