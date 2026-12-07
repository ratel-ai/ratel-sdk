import { PlatformError } from "./errors.js";
import type { Transport } from "./transport.js";
import type {
  AgentConfigModel,
  AgentConfigPrompt,
  AgentConfigResponse,
  AgentConfigResult,
  AgentConfigSettingValue,
  GetAgentConfigOptions,
} from "./types.js";

/**
 * ⚠️ Experimental preview (protocol/agent-config/v1). Bearer-authenticated pull of the prompts
 * and models a project published. Most agents read them through
 * `ratel({ platform: { experimentalAgentConfig: true } })` instead.
 */
export class AgentConfigClient {
  constructor(private readonly transport: Transport) {}

  /**
   * Read the published prompts and models, or learn that the cached copy is current.
   *
   * @param options - `ifNoneMatch`: the ETag of the cached copy.
   * @returns `{ status: 200, etag, body }`, or `{ status: 304 }` when nothing changed.
   * @throws {PlatformError} On a refusal (`404` when the feature is off for the project), a
   *   network failure, or a body this SDK cannot read (`server_error`).
   */
  async get(options: GetAgentConfigOptions = {}): Promise<AgentConfigResult> {
    const headers: Record<string, string> = {};
    if (options.ifNoneMatch) headers["if-none-match"] = options.ifNoneMatch;
    const response = await this.transport.request("GET", "/agent-config", {
      headers,
      acceptStatuses: [304],
    });
    if (response.status === 304) return { status: 304 };
    let body: AgentConfigResponse;
    try {
      body = parseAgentConfigResponse(response.json);
    } catch (error) {
      throw new PlatformError(
        `Ratel Platform sent an agent config this SDK cannot read: ${(error as Error).message}`,
        { status: response.status, code: "server_error", body: response.json },
      );
    }
    return { status: 200, etag: response.headers.get("etag"), body };
  }
}

/**
 * Check a `GET /agent-config` body and keep only the fields this SDK knows (the contract grows
 * by new fields, which a client ignores).
 *
 * @throws {TypeError} When a field the SDK reads is missing or has the wrong type.
 */
export function parseAgentConfigResponse(json: unknown): AgentConfigResponse {
  const body = record(json, "the body");
  return {
    configVersion: string(body.configVersion, "configVersion"),
    prompts: list(body.prompts, "prompts").map((item, i) => parsePrompt(item, `prompts[${i}]`)),
    models: list(body.models, "models").map((item, i) => parseModel(item, `models[${i}]`)),
  };
}

function parsePrompt(json: unknown, at: string): AgentConfigPrompt {
  const item = record(json, at);
  return {
    id: name(item.id, `${at}.id`),
    name: name(item.name, `${at}.name`),
    description: string(item.description, `${at}.description`),
    text: string(item.text, `${at}.text`),
    variables: list(item.variables, `${at}.variables`).map((v, i) =>
      string(v, `${at}.variables[${i}]`),
    ),
    version: version(item.version, `${at}.version`),
  };
}

function parseModel(json: unknown, at: string): AgentConfigModel {
  const item = record(json, at);
  const settings: Record<string, AgentConfigSettingValue> = {};
  for (const [key, value] of Object.entries(record(item.settings, `${at}.settings`))) {
    settings[key] = settingValue(value, `${at}.settings.${key}`);
  }
  return {
    id: name(item.id, `${at}.id`),
    name: name(item.name, `${at}.name`),
    description: string(item.description, `${at}.description`),
    provider: name(item.provider, `${at}.provider`),
    model: name(item.model, `${at}.model`),
    settings,
    version: version(item.version, `${at}.version`),
  };
}

function record(value: unknown, at: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new TypeError(`${at} must be an object`);
}

function list(value: unknown, at: string): unknown[] {
  if (Array.isArray(value)) return value;
  throw new TypeError(`${at} must be an array`);
}

function string(value: unknown, at: string): string {
  if (typeof value === "string") return value;
  throw new TypeError(`${at} must be a string`);
}

/** A string that is not empty: a name, a provider or a model id. */
function name(value: unknown, at: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new TypeError(`${at} must be a string that is not empty`);
}

function version(value: unknown, at: string): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  throw new TypeError(`${at} must be an integer of 1 or more`);
}

function settingValue(value: unknown, at: string): AgentConfigSettingValue {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new TypeError(`${at} must be a number, a string or a boolean`);
}
