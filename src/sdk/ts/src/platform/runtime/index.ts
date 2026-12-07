/**
 * The runtime part of `@ratel-ai/sdk/platform` — fail-open runtime facts delivery, Tool Picker
 * ranking, and the experimental agent config (published prompts and models).
 */

export type {
  RuntimeCatalogSnapshot,
  RuntimeCatalogToolDefinition,
  RuntimeEvent,
} from "../types.js";
export {
  AgentConfigNotFoundError,
  type ExperimentalAgentConfig,
  type ExperimentalAgentConfigOptions,
  type ExperimentalAgentConfigSource,
  type ExperimentalAgentConfigStatus,
  type ExperimentalCreateAgentConfigOptions,
  type ExperimentalModel,
  type ExperimentalModelFallback,
  type ExperimentalModelGetOptions,
  type ExperimentalModels,
  type ExperimentalPrompt,
  type ExperimentalPromptGetOptions,
  type ExperimentalPrompts,
  experimentalCreateAgentConfig,
} from "./agent-config.js";
export {
  isRemotelyPublishable,
  RUNTIME_EVENT_TYPES,
  type RuntimeEventType,
} from "./allowlist.js";
export {
  type AttachOptions,
  attach,
  type PlatformDefinitionsRuntimeAttachment,
  type RatelRuntime,
  type RatelRuntimeCatalog,
  type RatelRuntimeCatalogToolDefinition,
  type RatelRuntimeEvents,
  type RuntimeAttachment,
  type RuntimeEventSubscription,
} from "./attach.js";
export {
  type DeliveryKind,
  type DeliveryOverall,
  type DeliveryResult,
  DeliveryStatus,
  type DeliveryStatusOptions,
  type EventsDeliveryStatus,
  type RuntimeDeliveryStatus,
  type SnapshotDeliveryStatus,
} from "./delivery-status.js";
export { hashCatalogSnapshot } from "./hash.js";
export {
  attachIntentGraphSync,
  type IntentGraphSync,
  type IntentGraphSyncCatalog,
  type IntentGraphSyncError,
  type IntentGraphSyncErrorKind,
  type IntentGraphSyncOptions,
  type IntentGraphSyncStatus,
} from "./intent-graph-sync.js";
export {
  RUNTIME_EVENT_BATCH_MAX_BYTES,
  RUNTIME_EVENT_BATCH_MAX_EVENTS,
  RUNTIME_EVENT_MAX_BYTES,
  type RuntimeEventRejection,
  RuntimeEventsPublisher,
  type RuntimeEventsPublisherOptions,
  type RuntimeEventsRetryOptions,
} from "./publisher.js";
export {
  CatalogSnapshotsPublisher,
  type CatalogSnapshotsPublisherOptions,
} from "./snapshots.js";
export {
  type RatelPlatform,
  type RatelPlatformOptions,
  ratelPlatform,
  type ToolPicker,
  type ToolPickerMode,
} from "./tool-picker.js";
