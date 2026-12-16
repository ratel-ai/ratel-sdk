/**
 * ⚠️ Experimental preview (protocol/agent-config/v1). The prompts and models a project keeps in
 * the Catalog of Ratel Platform, as one agent reads them: one fetch at start, a conditional GET
 * on a timer, and synchronous reads from the last good copy. The caller's fallbacks serve each
 * read the platform cannot, so the agent works while the platform is unreachable.
 */

import { AgentConfigClient } from "../agent-config.js";
import { PlatformError } from "../errors.js";
import { promptVariables, renderPrompt } from "../prompt-template.js";
import { type PlatformClientOptions, Transport } from "../transport.js";
import type {
  AgentConfigModel,
  AgentConfigPrompt,
  AgentConfigResponse,
  AgentConfigSettingValue,
} from "../types.js";
import { recordPromptRead } from "./prompt-telemetry.js";
import { nonNegative } from "./retry.js";

const DEFAULT_POLL_INTERVAL_MS = 300_000;
const MIN_POLL_INTERVAL_MS = 15_000;
/** The first retry after a failure; each next one waits twice as long, up to the poll interval. */
const FIRST_RETRY_MS = 15_000;

/**
 * - `pending`: the first fetch has not ended.
 * - `ok`: the last fetch answered 200 or 304.
 * - `error`: the last fetch failed; the last good copy stays in use.
 * - `disabled`: the platform answered 404 (the feature is off for the project): fallbacks only.
 * - `off`: `experimentalAgentConfig` is not set: no request, fallbacks only.
 * - `closed`: `close()` ran; reads still use the last copy.
 */
export type ExperimentalAgentConfigStatus =
  | "pending"
  | "ok"
  | "error"
  | "disabled"
  | "off"
  | "closed";

/** Where a read came from: the published copy, or the caller's fallback. */
export type ExperimentalAgentConfigSource = "platform" | "fallback";

/** The `experimentalAgentConfig` option of `ratel({ platform })`. */
export interface ExperimentalAgentConfigOptions {
  /** How often to check for a change, with a conditional GET. Default 300000 (5 min), minimum 15000. */
  pollIntervalMs?: number;
  /**
   * Called on the first failed fetch of each run of failures (a 404 included). Default: one
   * `console.warn`. A fetch never throws: the last good copy and the fallbacks stay in use.
   */
  onError?: (error: PlatformError) => void;
}

/** The options of {@link experimentalCreateAgentConfig}: the client settings plus the tuning. */
export interface ExperimentalCreateAgentConfigOptions
  extends PlatformClientOptions,
    ExperimentalAgentConfigOptions {}

/** The options of {@link ExperimentalPrompts.get}. */
export interface ExperimentalPromptGetOptions {
  /** The value of each `{{name}}` variable. A value is used as it is; extra values are ignored. */
  variables?: Readonly<Record<string, string>>;
  /** The prompt text to render when the platform has no published copy. */
  fallback?: string;
}

/** A prompt with its variables filled. */
export interface ExperimentalPrompt {
  /** The name asked for. */
  readonly name: string;
  /** The text with each variable that has a value replaced by it. */
  readonly text: string;
  /** The variables of the prompt, each one time, in the order they first appear. */
  readonly variables: string[];
  /** The variables that had no value: they stay as written in `text`. */
  readonly missing: string[];
  /** The version of the published copy, or `null` for the fallback. */
  readonly version: number | null;
  /** `"platform"` for the published copy, `"fallback"` for the caller's. */
  readonly source: ExperimentalAgentConfigSource;
}

/** The model to use when the platform has no published copy. Never a key. */
export interface ExperimentalModelFallback {
  /** A provider id such as `anthropic` or `openai`. */
  provider: string;
  /** The model id of the provider. */
  model: string;
  /** The settings of the model call. Default `{}`. */
  settings?: Readonly<Record<string, AgentConfigSettingValue>>;
}

/** The options of {@link ExperimentalModels.get}. */
export interface ExperimentalModelGetOptions {
  /** The model to use when the platform has no published copy. */
  fallback?: ExperimentalModelFallback;
}

/** A model setting. Build the model client with your own key from `provider` and `model`. */
export interface ExperimentalModel {
  /** The name asked for. */
  readonly name: string;
  /** A provider id such as `anthropic` or `openai`. */
  readonly provider: string;
  /** The model id of the provider. */
  readonly model: string;
  /** The published settings as a whole (never merged with the fallback's), or the fallback's. */
  readonly settings: Record<string, AgentConfigSettingValue>;
  /** The version of the published copy, or `null` for the fallback. */
  readonly version: number | null;
  /** `"platform"` for the published copy, `"fallback"` for the caller's. */
  readonly source: ExperimentalAgentConfigSource;
}

/** The prompts of {@link ExperimentalAgentConfig}. */
export interface ExperimentalPrompts {
  /**
   * The published prompt `name` rendered with `variables`, else `fallback` rendered by the same
   * rule. Synchronous: it reads the cached copy and sends no request. Each read records a
   * `ratel.prompt.read` span (name, version, source; never the text) in the active trace.
   *
   * @throws {AgentConfigNotFoundError} No published copy and no `fallback`.
   */
  get(name: string, options?: ExperimentalPromptGetOptions): ExperimentalPrompt;
  /** The published prompts, not rendered. Empty until the first fetch succeeds. */
  list(): AgentConfigPrompt[];
}

/** The models of {@link ExperimentalAgentConfig}. */
export interface ExperimentalModels {
  /**
   * The published model `name`, else `fallback`. Synchronous: it reads the cached copy.
   *
   * @throws {AgentConfigNotFoundError} No published copy and no `fallback`.
   */
  get(name: string, options?: ExperimentalModelGetOptions): ExperimentalModel;
  /** The published models. Empty until the first fetch succeeds. */
  list(): AgentConfigModel[];
}

/** ⚠️ Experimental. The prompts and models of the project, read from a local copy. */
export interface ExperimentalAgentConfig {
  /** Read a prompt by name, rendered with its variables. */
  readonly prompts: ExperimentalPrompts;
  /** Read a model setting by name. */
  readonly models: ExperimentalModels;
  /** Where the copy stands. See {@link ExperimentalAgentConfigStatus}. */
  readonly status: ExperimentalAgentConfigStatus;
  /** The config version of the copy in use, or `null` when there is none. */
  readonly configVersion: string | null;
  /** Resolves when the first fetch ended, with success or not. Never rejects. */
  ready(): Promise<void>;
  /** Fetch now (overlapping calls share one request). `true` when the copy in use changed. Never rejects. */
  refresh(): Promise<boolean>;
  /** Stop the timer. Idempotent. Reads keep the last copy. */
  close(): Promise<void>;
}

/** No published prompt or model of that name, and the caller gave no fallback. */
export class AgentConfigNotFoundError extends Error {
  /** What was asked for. */
  readonly kind: "prompt" | "model";
  /** The name asked for. */
  readonly itemName: string;

  constructor(kind: "prompt" | "model", itemName: string, status: ExperimentalAgentConfigStatus) {
    super(
      `ratel: no ${kind} "${itemName}" is published on Ratel Platform and no fallback was given ` +
        `(agent config: ${status})`,
    );
    this.name = "AgentConfigNotFoundError";
    this.kind = kind;
    this.itemName = itemName;
  }
}

/** The copy in use: the body and the ETag it came with. */
interface Copy {
  readonly etag: string | null;
  readonly configVersion: string;
  readonly prompts: ReadonlyMap<string, AgentConfigPrompt>;
  readonly models: ReadonlyMap<string, AgentConfigModel>;
}

/** What the readers see: the copy in use now, and the status for the not-found message. */
interface View {
  readonly copy: Copy | undefined;
  readonly status: ExperimentalAgentConfigStatus;
}

/**
 * Start reading the agent config of the project: the first fetch starts at once, then a
 * conditional GET runs every `pollIntervalMs`. `ratel({ platform: { experimentalAgentConfig } })`
 * calls it; call it yourself for a runtime that `ratel()` does not create.
 */
export function experimentalCreateAgentConfig(
  options: ExperimentalCreateAgentConfigOptions = {},
): ExperimentalAgentConfig {
  const client = new AgentConfigClient(new Transport(options));
  const pollIntervalMs = Math.max(
    nonNegative(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
    MIN_POLL_INTERVAL_MS,
  );
  let copy: Copy | undefined;
  let status: ExperimentalAgentConfigStatus = "pending";
  let failures = 0;
  let reported = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<boolean> | undefined;

  const report = (error: PlatformError): void => {
    if (reported) return;
    reported = true;
    try {
      if (options.onError) options.onError(error);
      else
        console.warn(
          `[ratel-platform] agent config: ${error.message} — the last good copy and the fallbacks stay in use`,
        );
    } catch {
      // Observability stays fail-open.
    }
  };

  const fetchOnce = async (): Promise<boolean> => {
    try {
      const result = await client.get({ ifNoneMatch: copy?.etag ?? null });
      if (status === "closed") return false;
      failures = 0;
      reported = false;
      status = "ok";
      if (result.status === 304) return false;
      copy = toCopy(result.etag, result.body);
      return true;
    } catch (error) {
      if (status === "closed") return false;
      const platformError = asPlatformError(error);
      report(platformError);
      if (platformError.status === 404) {
        // The feature is off for the project: as when nothing is published.
        failures = 0;
        status = "disabled";
        const held = copy !== undefined;
        copy = undefined;
        return held;
      }
      failures += 1;
      status = "error";
      return false;
    }
  };

  const schedule = (): void => {
    if (status === "closed") return;
    clearTimeout(timer);
    const delay =
      status === "error"
        ? Math.min(pollIntervalMs, FIRST_RETRY_MS * 2 ** (failures - 1))
        : pollIntervalMs;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
    timer.unref?.();
  };

  const refresh = (): Promise<boolean> => {
    if (status === "closed") return Promise.resolve(false);
    inFlight ??= fetchOnce().finally(() => {
      inFlight = undefined;
      schedule();
    });
    return inFlight;
  };

  const first = refresh();
  const view: View = {
    get copy() {
      return copy;
    },
    get status() {
      return status;
    },
  };

  return {
    prompts: promptsOf(view),
    models: modelsOf(view),
    get status() {
      return status;
    },
    get configVersion() {
      return copy?.configVersion ?? null;
    },
    ready: () => first.then(() => undefined),
    refresh,
    close: async () => {
      status = "closed";
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** The handle of `r.platform.experimentalAgentConfig` when the feature is off: fallbacks only. */
export function offAgentConfig(): ExperimentalAgentConfig {
  const view: View = { copy: undefined, status: "off" };
  return {
    prompts: promptsOf(view),
    models: modelsOf(view),
    status: "off",
    configVersion: null,
    ready: async () => {},
    refresh: async () => false,
    close: async () => {},
  };
}

function promptsOf(view: View): ExperimentalPrompts {
  return {
    get(name, options = {}) {
      const published = view.copy?.prompts.get(name);
      const template = published?.text ?? options.fallback;
      if (template === undefined) throw new AgentConfigNotFoundError("prompt", name, view.status);
      const rendered = renderPrompt(template, options.variables ?? {});
      const prompt: ExperimentalPrompt = {
        name,
        text: rendered.text,
        variables: promptVariables(template),
        missing: rendered.missing,
        version: published?.version ?? null,
        source: published ? "platform" : "fallback",
      };
      recordPromptRead(prompt);
      return prompt;
    },
    list: () =>
      [...(view.copy?.prompts.values() ?? [])].map((p) => ({ ...p, variables: [...p.variables] })),
  };
}

function modelsOf(view: View): ExperimentalModels {
  return {
    get(name, options = {}) {
      const published = view.copy?.models.get(name);
      if (published) {
        const { provider, model, settings, version } = published;
        return { name, provider, model, settings: { ...settings }, version, source: "platform" };
      }
      const fallback = options.fallback;
      if (fallback === undefined) throw new AgentConfigNotFoundError("model", name, view.status);
      return {
        name,
        provider: fallback.provider,
        model: fallback.model,
        settings: { ...(fallback.settings ?? {}) },
        version: null,
        source: "fallback",
      };
    },
    list: () =>
      [...(view.copy?.models.values() ?? [])].map((m) => ({ ...m, settings: { ...m.settings } })),
  };
}

function toCopy(etag: string | null, body: AgentConfigResponse): Copy {
  return {
    etag,
    configVersion: body.configVersion,
    prompts: new Map(body.prompts.map((prompt) => [prompt.name, prompt])),
    models: new Map(body.models.map((model) => [model.name, model])),
  };
}

function asPlatformError(error: unknown): PlatformError {
  if (error instanceof PlatformError) return error;
  return new PlatformError(
    `Ratel Platform request failed: ${error instanceof Error ? error.message : String(error)}`,
    { status: null, code: "network_error" },
  );
}
