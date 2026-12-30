/**
 * browse-tool - Public API
 *
 * DESIGN PATTERNS:
 * - Barrel export pattern for clean public API
 * - Named exports only (no default exports)
 * - Organized by module type (server, types, transports)
 *
 * CODING STANDARDS:
 * - Export only public-facing interfaces and classes
 * - Group related exports with comments
 * - Use explicit named exports (no wildcard exports)
 * - Keep in sync with module structure
 *
 * AVOID:
 * - Default exports (use named exports)
 * - Wildcard exports (be explicit)
 * - Exporting internal implementation details
 * - Mixing CLI and library concerns
 */

export {
  browseOptionsFromEnv,
  createBrowseRuntime,
  readBrowseSettings,
  type BrowseRuntime,
} from './container/index.js';
export {
  callBrowseTool,
  livePage,
  shutdownBrowseRuntime,
  type BrowseShutdownOptions,
  type BrowseToolImage,
  type BrowseToolOutput,
} from './container/inProcess.js';
export { dispatchLiveExtensionWrite, type QualifiedLiveExtension } from './extension/tools/handlers/liveWrite.js';
export { currentEnvironmentId, currentLiveRetention, runWithOwner } from './utils/ownerContext.js';
export { environmentPartitionSegment, partitionProfilesDirectory } from './utils/environmentPartition.js';
export { type ClosePageRegistry, closePageWithinDeadline } from './utils/closePage.js';
export {
  createSessionView,
  type SessionView,
  type SessionViewBrowser,
  type SessionViewDeps,
  type SessionViewFrameFormat,
  type SessionViewFrameResult,
  type SessionViewPage,
  type SessionViewAction,
  type SessionViewInteractResult,
  isSessionViewAction,
  SESSION_VIEW_KEYS,
  SESSION_VIEW_MAX_TEXT,
} from './services/SessionView.js';
export { ToolExecutionError, UnknownToolError } from './dataTypes/serverErrors.js';
export { createServer, type Logger, type ServerConfig } from './server/index.js';
export type { ITelemetryService } from './services/TelemetryService.js';
export {
  NodeStdioTransportHandler as StdioTransportHandler,
  NodeStreamableHttpTransportHandler as StreamableHttpTransportHandler,
} from './bin/transportHost.js';
export type {
  StreamableHttpSessionContext,
  StreamableHttpSessionRequest,
  StreamableHttpTransportConfig,
} from './transports/streamable-http.js';
export type * from './types/index.js';
export {
  createBoundBrowserBacking,
  createBoundBrowserRuntime,
  type BoundBrowserBacking,
  type BoundBrowserBackingOptions,
  type BoundBrowserFailure,
  type BoundBrowserRuntime,
  type BoundBrowserRuntimeOptions,
  type BoundBrowserViewOptions,
} from './services/BoundBrowserRuntime.js';
export { BoundBrowserError } from './dataTypes/boundBrowserErrors.js';
export type { LaunchIdentity } from './services/BrowserService.js';
export {
  type FieldBasics,
  fieldBasics,
  focusedElement,
  type FormFieldFacts,
  formFieldFacts,
} from './extension/content/form-field-facts.js';
export {
  isCaptureSuppressed,
  readSensitiveInputPolicy,
  runWithSensitiveInput,
  type SensitiveInputPolicy,
} from './services/SensitiveInputPolicy.js';
export { SensitiveInputError } from './dataTypes/SensitiveInputError.js';
export { createExtensionLink, type ExtensionLink, type PoApiSocketLike } from './server/extensionLink.js';
export { ExtensionLinkTokens, redactLinkTokens } from './server/extensionLinkTokens.js';
