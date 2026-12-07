import {
  type ExperimentalAgentConfig,
  type ExperimentalModel,
  type ExperimentalPrompt,
  type Ratel,
  type RatelConfig,
  type RatelPlatformRuntime,
  ratel,
} from "../index.js";
import { referenceAdapter } from "../testkit/reference-adapter.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(_proof?: T): void => {};

// `ratel({ platform })` gives a defined `r.platform`, on the core and on each adapted view.
const withPlatform = ratel({ platform: true });
assertType<Equal<typeof withPlatform.platform, RatelPlatformRuntime>>();
assertType<Equal<ReturnType<typeof withPlatform.adaptTo>["platform"], RatelPlatformRuntime>>();
const adaptedWithPlatform = withPlatform.adaptTo(referenceAdapter());
assertType<Equal<typeof adaptedWithPlatform.platform, RatelPlatformRuntime>>();
void withPlatform.platform.skills.list();

const withPlatformObject = ratel({ platform: { apiKey: "rtl_k", toolPicker: "precise" } });
assertType<Equal<typeof withPlatformObject.platform, RatelPlatformRuntime>>();

// `ratel()` without `platform` gives `undefined` in the type.
const local = ratel();
assertType<Equal<typeof local.platform, undefined>>();
const localWithConfig = ratel({ recallTopK: 3 });
assertType<Equal<typeof localWithConfig.platform, undefined>>();
const adaptedLocal = localWithConfig.adaptTo(referenceAdapter());
assertType<Equal<typeof adaptedLocal.platform, undefined>>();

// A config of the wide type gives the wide slot.
declare const config: RatelConfig;
const wide: Ratel = ratel(config);
assertType<Equal<typeof wide.platform, RatelPlatformRuntime | undefined>>();

// The platform option takes `true` or an object, and nothing else.
// @ts-expect-error `platform: false` is not a valid option: omit it
ratel({ platform: false });

// ⚠️ Experimental: the agent config is on every `r.platform`, on or off.
const withAgentConfig = ratel({
  platform: { apiKey: "rtl_k", experimentalAgentConfig: { pollIntervalMs: 60_000 } },
});
assertType<
  Equal<typeof withAgentConfig.platform.experimentalAgentConfig, ExperimentalAgentConfig>
>();
const { prompts, models } = withPlatform.platform.experimentalAgentConfig;
assertType<Equal<ReturnType<typeof prompts.get>, ExperimentalPrompt>>();
assertType<Equal<ReturnType<typeof models.get>, ExperimentalModel>>();
prompts.get("support-agent", { variables: { company: "Acme" }, fallback: "Hi {{company}}." });
models.get("support-agent", { fallback: { provider: "anthropic", model: "claude-opus-5-5" } });
// @ts-expect-error a variable value is a string
prompts.get("support-agent", { variables: { count: 3 } });
// @ts-expect-error a model fallback needs a model id
models.get("support-agent", { fallback: { provider: "anthropic" } });
ratel({ platform: { apiKey: "rtl_k", experimentalAgentConfig: true } });
// @ts-expect-error the option is a boolean or an object
ratel({ platform: { apiKey: "rtl_k", experimentalAgentConfig: "on" } });
