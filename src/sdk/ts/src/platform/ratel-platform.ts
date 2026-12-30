/**
 * The wiring of `ratel({ platform })`: one configuration turns on each Platform feature
 * for one runtime, and gives the Platform API from the same object (`r.platform`).
 *
 * `ratel()` calls {@link setupRatelPlatform} only when the caller sets `platform`. With
 * no `platform` option, nothing in this module runs.
 *
 * This module imports no value from the SDK root, so `@ratel-ai/sdk/platform` still
 * loads without the native addon.
 */

import { REGISTRY_BUSY_MESSAGE } from "../artifact-source-warm.js";
import type { RankFn, SearchMethod } from "../catalog.js";
import type { IntentGraph } from "../registry.js";
import { type PlatformConfig, resolveApiKey, resolvePlatformConfig } from "./config.js";
import { PlatformError } from "./errors.js";
import {
  type ExperimentalAgentConfig,
  type ExperimentalAgentConfigOptions,
  experimentalCreateAgentConfig,
  offAgentConfig,
} from "./runtime/agent-config.js";
import {
  type AttachOptions,
  attach,
  type PlatformDefinitionsRuntimeAttachment,
  platformDefinitionsReady,
  type RatelRuntimeCatalog,
  type RatelRuntimeEvents,
  type RuntimeAttachment,
} from "./runtime/attach.js";
import {
  type DeliveryResult,
  DeliveryStatus,
  type RuntimeDeliveryStatus,
} from "./runtime/delivery-status.js";
import {
  attachIntentGraphSync,
  type IntentGraphSync,
  type IntentGraphSyncOptions,
} from "./runtime/intent-graph-sync.js";
import { RuntimeEventsPublisher } from "./runtime/publisher.js";
import {
  createRatelPlatform,
  type RatelPlatform,
  type ToolPickerMode,
} from "./runtime/tool-picker.js";

/** Tuning of runtime event and catalog snapshot delivery: the options of `attach()` that are not shared. */
export type RatelPlatformEventsOptions = Omit<
  AttachOptions,
  "apiKey" | "baseUrl" | "fetch" | "timeoutMs" | "sourceId" | "usePlatformDefinitions"
>;

/** Tuning of intent graph sync: the options of `attachIntentGraphSync()` that are not shared. */
export type RatelPlatformIntentGraphOptions = Omit<
  IntentGraphSyncOptions,
  "apiKey" | "endpoint" | "baseUrl" | "fetch" | "timeoutMs" | "sourceId"
>;

/**
 * The `platform` option of `ratel()`. `apiKey`, `baseUrl`, `fetch` and `timeoutMs`
 * apply to every feature and resolve through `resolvePlatformConfig` of
 * `@ratel-ai/sdk/platform`: the option, then `RATEL_API_KEY` / `RATEL_BASE_URL`.
 * `baseUrl` has no default: with neither set, `ratel()` throws a `PlatformError` (`config`).
 */
export interface RatelPlatformConfig extends PlatformConfig {
  /** Stable deployment source. Defaults to the runtime's event-stream source id. */
  sourceId?: string;
  /**
   * Publish runtime events and catalog snapshots. Default on. An object turns it on
   * with tuning. `RATEL_PLATFORM_EVENTS=off` turns it off.
   */
  events?: boolean | RatelPlatformEventsOptions;
  /**
   * Give Platform ownership of Retrieval descriptions (`usePlatformDefinitions` of
   * `attach()`). Default off. Needs `events`: Platform overrides the catalog it receives.
   */
  definitions?: boolean;
  /**
   * Sync the intent graph of the tool catalog with Platform and rank with it (adaptive
   * ranking). Default off. An object turns it on with tuning.
   * `RATEL_PLATFORM_INTENT_GRAPH=off` turns it off.
   */
  intentGraph?: boolean | RatelPlatformIntentGraphOptions;
  /**
   * Rank tools with the Platform Tool Picker (`method: "custom"`). Default off. `true`
   * means `"precise"`. Do not set `method` or `retrieveFn` with it.
   */
  toolPicker?: boolean | ToolPickerMode;
  /**
   * ⚠️ Experimental. Read the prompts and models that the project publishes in the Catalog:
   * one fetch at start, then a conditional GET every `pollIntervalMs` (default 5 min). Default
   * off. An object turns it on with tuning. Gives `r.platform.experimentalAgentConfig`.
   */
  experimentalAgentConfig?: boolean | ExperimentalAgentConfigOptions;
}

/** `r.platform`: the Platform API plus the lifecycle of the Platform features of one runtime. */
export interface RatelPlatformRuntime extends RatelPlatform {
  /** Current JSON-serializable delivery health of events and snapshots. */
  status(): RuntimeDeliveryStatus;
  /** Probe event ingestion without mutating publisher queues. */
  verify(): Promise<DeliveryResult>;
  /**
   * Resolves when the first definitions pull and the first intent graph load end,
   * with success or not. Never rejects.
   */
  ready(): Promise<void>;
  /** Deliver the events, snapshots and intent graph changes already accepted. Never rejects. */
  flush(): Promise<void>;
  /** Flush, then stop each Platform feature of this runtime. Idempotent. Never rejects. */
  close(): Promise<void>;
  /** Pull and apply changed Platform definitions. `false` when `definitions` is off. */
  refreshDefinitions(): Promise<boolean>;
  /**
   * ⚠️ Experimental. The published prompts and models, read synchronously from a local copy,
   * with the caller's fallbacks. With `experimentalAgentConfig` off it sends no request and
   * serves the fallbacks only (`status` `"off"`).
   */
  readonly experimentalAgentConfig: ExperimentalAgentConfig;
}

/** The parts of a `ratel()` runtime that the Platform features use. */
export interface RatelPlatformHost {
  readonly events: RatelRuntimeEvents;
  readonly catalog: RatelRuntimeCatalog;
  /** The tool catalog, for adaptive ranking with the intent graph. */
  readonly tools: {
    experimentalEnableAdaptiveRanking(
      graph: IntentGraph,
      options?: { learn?: boolean; graphKey?: string },
    ): void;
    /**
     * Run `callback` when the registry's native work in flight settles; `false` when
     * none is in flight. Lets a graph refused as "registry busy" be adopted at once.
     */
    onRegistryIdle?(callback: () => void): boolean;
  };
}

/** The ranking options of `ratel()` that the Tool Picker replaces. */
export interface RatelPlatformRanking {
  readonly method?: SearchMethod | undefined;
  readonly retrieveFn?: RankFn | undefined;
}

/** What {@link setupRatelPlatform} gives `ratel()`. */
export interface RatelPlatformSetup {
  /** The ranking for the tool and skill catalogs, or `undefined` to keep the caller's. */
  readonly ranking: { readonly method: "custom"; readonly retrieveFn: RankFn } | undefined;
  /** Start the Platform features for the runtime and return its `r.platform`. */
  connect(host: RatelPlatformHost): RatelPlatformRuntime;
}

/**
 * Validate the `platform` option of `ratel()` before the catalogs exist. Throws a
 * {@link PlatformError} (`config`) when no API key is set or the option conflicts
 * with the caller's ranking. Sends no request.
 */
export function setupRatelPlatform(
  platform: true | RatelPlatformConfig,
  ranking: RatelPlatformRanking,
): RatelPlatformSetup {
  const options: RatelPlatformConfig = platform === true ? {} : platform;
  const shared = sharedConfig(options);
  if (!resolveApiKey(shared)) {
    throw configError(
      "ratel({ platform }) needs an API key: pass platform.apiKey or set RATEL_API_KEY",
    );
  }
  // No address: throws here, before any catalog exists, and never picks a hosted Ratel.
  resolvePlatformConfig(shared);
  if (options.events === false && options.definitions === true) {
    throw configError("ratel({ platform }): platform.definitions needs platform.events");
  }
  const pickerMode = toolPickerMode(options.toolPicker);
  if (
    pickerMode !== undefined &&
    (ranking.method !== undefined || ranking.retrieveFn !== undefined)
  ) {
    throw configError(
      "ratel({ platform }): platform.toolPicker sets method and retrieveFn; remove method and retrieveFn",
    );
  }
  const api = createRatelPlatform(shared, pickerMode ?? "precise");
  return {
    ranking:
      pickerMode === undefined ? undefined : { method: "custom", retrieveFn: api.toolPicker },
    connect: (host) => connectRatelPlatform(host, options, shared, api),
  };
}

function connectRatelPlatform(
  host: RatelPlatformHost,
  options: RatelPlatformConfig,
  shared: PlatformConfig,
  api: RatelPlatform,
): RatelPlatformRuntime {
  const sourceId = options.sourceId === undefined ? {} : { sourceId: options.sourceId };
  const attachment = startEvents(host, options, shared, sourceId);
  const intentGraph = startIntentGraph(host, options, shared, sourceId);
  const agentConfig = startAgentConfig(options, shared);
  let verifier: RuntimeEventsPublisher | undefined;
  let closing: Promise<void> | undefined;

  return {
    ...api,
    status: () => attachment?.status() ?? new DeliveryStatus({ enabled: false }).snapshot(),
    verify: () => {
      if (attachment !== undefined) return attachment.verify();
      verifier ??= new RuntimeEventsPublisher(shared);
      return verifier.verify();
    },
    experimentalAgentConfig: agentConfig,
    ready: () => settled([platformDefinitionsReady(host), intentGraph.loaded, agentConfig.ready()]),
    flush: () => settled([attachment?.flush(), intentGraph.sync.then((sync) => sync?.flush())]),
    close: () => {
      // Stop a pending graph adoption first, so shutdown never waits on a busy registry.
      intentGraph.adoption.close();
      closing ??= settled([
        attachment?.close(),
        intentGraph.sync.then((sync) => sync?.close()),
        verifier?.close(),
        agentConfig.close(),
      ]);
      return closing;
    },
    refreshDefinitions: async () => {
      if (attachment === undefined || !("refreshPlatformDefinitions" in attachment)) return false;
      try {
        return await attachment.refreshPlatformDefinitions();
      } catch {
        return false;
      }
    },
  };
}

/** The settings that every feature shares, with no key that holds `undefined`. */
function sharedConfig(options: RatelPlatformConfig): PlatformConfig {
  return {
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
}

function configError(message: string): PlatformError {
  return new PlatformError(message, { status: null, code: "config" });
}

function toolPickerMode(option: RatelPlatformConfig["toolPicker"]): ToolPickerMode | undefined {
  if (option === undefined || option === false) return undefined;
  return option === true ? "precise" : option;
}

function startEvents(
  host: RatelPlatformHost,
  options: RatelPlatformConfig,
  shared: PlatformConfig,
  sourceId: { sourceId?: string },
): RuntimeAttachment | PlatformDefinitionsRuntimeAttachment | undefined {
  if (options.events === false) return undefined;
  const tuning = typeof options.events === "object" ? options.events : {};
  return attach(host, {
    ...tuning,
    ...shared,
    ...sourceId,
    ...(options.definitions === true ? { usePlatformDefinitions: true } : {}),
  });
}

/** The intent graph feature of one runtime. */
interface StartedIntentGraph {
  /** The sync, or `undefined` when it is off or did not start. Never rejects. */
  readonly sync: Promise<IntentGraphSync | undefined>;
  /** The sync, once its first graph has also been adopted by the tool catalog (or given up). Never rejects. */
  readonly loaded: Promise<IntentGraphSync | undefined>;
  readonly adoption: GraphAdoption;
}

/**
 * Start intent graph sync for the tool catalog. Once the graph loads, the tool
 * catalog ranks with it, and again with each graph Platform replaces it with. A sync
 * that cannot start warns once and leaves ranking as it was (fail-open).
 */
function startIntentGraph(
  host: RatelPlatformHost,
  options: RatelPlatformConfig,
  shared: PlatformConfig,
  sourceId: { sourceId?: string },
): StartedIntentGraph {
  if (options.intentGraph === undefined || options.intentGraph === false) {
    const off = Promise.resolve(undefined);
    return { sync: off, loaded: off, adoption: new GraphAdoption(() => {}) };
  }
  const tuning = typeof options.intentGraph === "object" ? options.intentGraph : {};
  const consume = tuning.mode === "consume";
  const adoption = new GraphAdoption((graph) => {
    host.tools.experimentalEnableAdaptiveRanking(
      graph,
      consume ? { learn: false, graphKey: "platform" } : {},
    );
  }, host.tools.onRegistryIdle?.bind(host.tools));
  const sync = attachIntentGraphSync(
    { events: host.events },
    {
      ...tuning,
      ...shared,
      ...sourceId,
      onReplaced: (graph) => {
        adoption.adopt(graph);
        tuning.onReplaced?.(graph);
      },
    },
  ).then(
    (started) => started,
    (error: unknown) => {
      warnIntentGraphFailure("intent graph sync did not start", error);
      return undefined;
    },
  );
  const loaded = sync.then(async (started) => {
    if (started !== undefined && started.status !== "disabled") {
      adoption.adopt(started.graph);
      await adoption.settled();
    }
    return started;
  });
  return { sync, loaded, adoption };
}

/** How long adoption waits for a busy registry before it keeps the previous graph. */
const ADOPTION_TIMEOUT_MS = 5 * 60_000;

/**
 * Hands the graph the sync holds to the tool catalog's ranking. The catalog refuses
 * a new graph with "registry busy" while one of its native dense operations (a
 * semantic or hybrid register or search, an artifact warm) runs, and must not block
 * the JavaScript thread waiting for it. A refused graph is adopted the moment that
 * work settles (`onRegistryIdle`), before the code that awaited it resumes, so
 * back-to-back requests cannot starve it. The pending native work keeps the
 * process alive meanwhile, so the wait needs no timer of its own.
 *
 * Only the newest graph waits: a newer graph replaces an older one still waiting,
 * so a stale graph is never adopted. One wait registers one idle callback however
 * many graphs replace each other. One deadline bounds `settled()` (so `ready()`),
 * and a replacement does not extend it: when it passes, adoption warns that ranking
 * keeps the previous graph for now, and the graph still waits, so the registry's
 * next idle moment adopts it. On any error other than "registry busy", adoption
 * warns and keeps the previous graph. `close()` cancels the wait.
 */
class GraphAdoption {
  readonly #rank: (graph: IntentGraph) => void;
  readonly #onIdle: ((callback: () => void) => boolean) | undefined;
  #waiting: IntentGraph | undefined;
  #idleCallbackArmed = false;
  #deadline: ReturnType<typeof setTimeout> | undefined;
  /** The current wait outlived the deadline: `settled()` no longer waits for it. */
  #pastDeadline = false;
  #closed = false;
  #settled: (() => void)[] = [];

  constructor(rank: (graph: IntentGraph) => void, onIdle?: (callback: () => void) => boolean) {
    this.#rank = rank;
    this.#onIdle = onIdle;
  }

  /** Rank with `graph` now, or once the registry's work settles. Never throws. */
  adopt(graph: IntentGraph): void {
    if (this.#closed || graph === this.#waiting) return;
    this.#waiting = graph;
    this.#attempt();
  }

  /** Resolves when no graph waits: it was adopted, given up, or the adoption closed. */
  settled(): Promise<void> {
    if (this.#waiting === undefined || this.#pastDeadline) return Promise.resolve();
    return new Promise((resolve) => this.#settled.push(resolve));
  }

  /** Cancel a waiting graph and ignore every later one. Idempotent. */
  close(): void {
    this.#closed = true;
    this.#settle();
  }

  #attempt(): void {
    const graph = this.#waiting;
    if (this.#closed || graph === undefined) return;
    try {
      this.#rank(graph);
    } catch (error) {
      if (isRegistryBusy(error) && this.#waitForRegistry(error)) return;
      warnIntentGraphFailure(ADOPTION_FAILED, error);
    }
    this.#settle();
  }

  /** Retry once the registry's work settles; `false` when no work is running to wait for. */
  #waitForRegistry(error: unknown): boolean {
    if (!this.#idleCallbackArmed) {
      const armed = this.#onIdle?.(() => {
        this.#idleCallbackArmed = false;
        this.#attempt();
      });
      if (!armed) return false;
      this.#idleCallbackArmed = true;
    }
    if (this.#deadline === undefined && !this.#pastDeadline) {
      this.#deadline = setTimeout(() => {
        this.#deadline = undefined;
        this.#pastDeadline = true;
        warnIntentGraphFailure(ADOPTION_DELAYED, error);
        this.#release();
      }, ADOPTION_TIMEOUT_MS);
      this.#deadline.unref?.();
    }
    return true;
  }

  #settle(): void {
    if (this.#deadline !== undefined) clearTimeout(this.#deadline);
    this.#deadline = undefined;
    this.#waiting = undefined;
    this.#pastDeadline = false;
    this.#release();
  }

  #release(): void {
    for (const resolve of this.#settled.splice(0)) resolve();
  }
}

const ADOPTION_FAILED =
  "the tool catalog did not adopt the intent graph; ranking keeps the previous graph";
const ADOPTION_DELAYED =
  "the tool catalog has not adopted the intent graph yet; ranking keeps the previous graph until the registry's work settles";

function isRegistryBusy(error: unknown): boolean {
  return error instanceof Error && error.message === REGISTRY_BUSY_MESSAGE;
}

/** Start reading the agent config, or give the fallback-only handle when it is off. */
function startAgentConfig(
  options: RatelPlatformConfig,
  shared: PlatformConfig,
): ExperimentalAgentConfig {
  const option = options.experimentalAgentConfig;
  if (option === undefined || option === false) return offAgentConfig();
  const tuning = typeof option === "object" ? option : {};
  return experimentalCreateAgentConfig({ ...tuning, ...shared });
}

function warnIntentGraphFailure(what: string, error: unknown): void {
  try {
    console.warn(
      `[ratel-platform] ${what}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } catch {
    // Console diagnostics stay fail-open.
  }
}

/** Wait for each promise to end, ignore each result and each rejection. */
async function settled(promises: ReadonlyArray<Promise<unknown> | undefined>): Promise<void> {
  await Promise.allSettled(promises);
}
