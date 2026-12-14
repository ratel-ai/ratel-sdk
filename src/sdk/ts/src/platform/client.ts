import { AgentConfigClient } from "./agent-config.js";
import { IntentsClient } from "./intents.js";
import { JobsClient } from "./jobs.js";
import { RuntimeCatalogClient } from "./runtime-catalog.js";
import { SkillsClient } from "./skills.js";
import { SuggestionsClient } from "./suggestions.js";
import { type PlatformClientOptions, Transport } from "./transport.js";
/**
 * Management & supervised continuous improvement client for Ratel Platform: catalog
 * writes, intent analysis, and suggestion review over the v1 HTTP API. Pure
 * fetch — no native addon, no BM25; all analysis and drafting stay server-side.
 *
 * This package deliberately does NOT sync skills into an agent at runtime —
 * that's the `@ratel-ai/platform` loader's job (replica, refresh, ownership).
 * The two share only the API key.
 */
export class RatelPlatformClient {
  readonly skills: SkillsClient;
  readonly suggestions: SuggestionsClient;
  readonly intents: IntentsClient;
  readonly jobs: JobsClient;
  readonly runtimeCatalog: RuntimeCatalogClient;
  /** ⚠️ Experimental preview. The published prompts and models of the project. */
  readonly agentConfig: AgentConfigClient;

  /** With no options, the client reads `RATEL_API_KEY` and `RATEL_BASE_URL`. */
  constructor(options: PlatformClientOptions = {}) {
    const transport = new Transport(options);
    this.skills = new SkillsClient(transport);
    this.suggestions = new SuggestionsClient(transport);
    this.intents = new IntentsClient(transport);
    this.jobs = new JobsClient(transport);
    this.runtimeCatalog = new RuntimeCatalogClient(transport);
    this.agentConfig = new AgentConfigClient(transport);
  }
}
