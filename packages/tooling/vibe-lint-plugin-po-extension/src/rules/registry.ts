import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';

import {
  cleanImportPath,
  dataTypePlacement,
  poCleanArchitectureBoundary,
  poFolderLayout,
  poLayerBoundary,
  poServerPluginShape,
  flatServiceLayout,
  noAmbientHostAccess,
  noForwardingModule,
  noSyncConfigShims,
  packageLayerOrder,
  portsDeclaredInTypes,
  noInternalPublicImport,
  publicExportBoundary,
  schemaPlacement,
  serviceBoundary,
} from './architecture.js';
import { assistantTerminology } from './assistantTerminology.js';
import { codemodeNamespaceAccess, codemodeNamespaceWhen } from './codemodeNamespace.js';
import { compositionLayout } from './compositionLayout.js';
import { poConstants } from './constants.js';
import {
  disposeExternalSubscriptions,
  poPackageShape,
  noDirectToolActivation,
  noLiveGlobalRegistry,
  noManualExportEntries,
  noProtocolChannelLiterals,
  noRawPiEvents,
  noSameRunnerProtocol,
  piPeerVersion,
  providerOwnedPolicy,
  thinPiAdapter,
} from './conventions.js';
import { coreDiBoundary } from './coreDiBoundary.js';
import { poCuratedLogo } from './curatedLogo.js';
import {
  docsGroundedClaims,
  docsNoAiSlop,
  docsNoEmDash,
  docsNoOpaqueInternals,
  docsNoPrematureFeatureDumps,
  docsPlainLanguage,
} from './docsWriting.js';
import { poEdgePortable } from './edgePortable.js';
import { effectErrorClass } from './effectErrorClass.js';
import { effectPluginBoundary, effectRootContracts } from './effectPlugin.js';
import { effectRuntimeOnly } from './effectRuntime.js';
import {
  poExtensionSideBoundary,
  poLegacySourceRoot,
  poRoutedFileContract,
  poRoutedFilePosition,
} from './extensionLayout.js';
import { followLifetime } from './followLifetime.js';
import { neutralExtensionContracts } from './neutralContracts.js';
import { noChordImport } from './noChordImport.js';
import { noDirectNodeBuiltins } from './noDirectNodeBuiltins.js';
import { noEmptyContextLogging } from './noEmptyContextLogging.js';
import { noRawConsole } from './noRawConsole.js';
import { packageApiManifest } from './packageApi.js';
import { piExtensionDefaultFactory } from './piExtensionContract.js';
import { hookMetadata, pluginCompositionWiring } from './pluginWiring.js';
import {
  poDbPortableQuery,
  poDbModelLayout,
  poDbModelImportBoundary,
  poDbDialectRuntimeBoundary,
  poDbMigrationsLocked,
  poDbNoMutateHandle,
  poDbNoRawDrizzleDrivers,
  poDbNoRawSqlite,
} from './poDb.js';
import { poPromptShape } from './prompts.js';
import { poResourceKind } from './resourceKind.js';
import { sessionAdmissionBoundary } from './sessionAdmissionBoundary.js';
import { sharedSessionServices, noModuleMutableState } from './sharedSessionServices.js';
import { toolCodemodeDecoupled } from './toolCodemodeDecoupled.js';
import { toolOutputOwner } from './toolOutputOwner.js';
import {
  webPluginEntry,
  webPluginGeneratedClientWiring,
  webPluginImportAllowlist,
  webPluginManifest,
  webPluginNoHandBuiltApiUrl,
  webPluginNoModuleState,
  webPluginProtocolLayout,
  webPluginTypedCalls,
} from './webPlugin.js';
import { nativePluginToolRenderers, webPluginToolRenderers } from './webPluginTools.js';
import { workspaceInvocation, workspaceInvocationReview } from './workspaceInvocation.js';

export const rules: Record<string, RuleDefinition> = {
  'composition-layout': compositionLayout,
  'routed-file-position': poRoutedFilePosition,
  'routed-file-contract': poRoutedFileContract,
  'extension-side-boundary': poExtensionSideBoundary,
  'legacy-source-root': poLegacySourceRoot,
  'plugin-composition-wiring': pluginCompositionWiring,
  'hook-metadata': hookMetadata,
  'po-constants': poConstants,
  'neutral-extension-contracts': neutralExtensionContracts,
  'no-chord-import': noChordImport,
  'codemode-namespace-when': codemodeNamespaceWhen,
  'codemode-namespace-access': codemodeNamespaceAccess,
  'tool-codemode-decoupled': toolCodemodeDecoupled,
  'tool-output-owner': toolOutputOwner,
  'po-db-no-raw-sqlite': poDbNoRawSqlite,
  'po-db-no-raw-drizzle-drivers': poDbNoRawDrizzleDrivers,
  'po-db-no-mutate-handle': poDbNoMutateHandle,
  'po-db-migrations-locked': poDbMigrationsLocked,
  'po-db-portable-query': poDbPortableQuery,
  'po-db-model-layout': poDbModelLayout,
  'po-db-model-import-boundary': poDbModelImportBoundary,
  'po-db-dialect-runtime-boundary': poDbDialectRuntimeBoundary,
  'clean-import-path': cleanImportPath,
  'po-clean-architecture-boundary': poCleanArchitectureBoundary,
  'effect-error-class': effectErrorClass,
  'effect-plugin-boundary': effectPluginBoundary,
  'effect-root-contracts': effectRootContracts,
  'effect-runtime-only': effectRuntimeOnly,
  'no-direct-node-builtins': noDirectNodeBuiltins,
  'no-empty-context-logging': noEmptyContextLogging,
  'no-raw-console': noRawConsole,
  'po-edge-portable': poEdgePortable,
  'core-di-boundary': coreDiBoundary,
  'po-folder-layout': poFolderLayout,
  'ports-declared-in-types': portsDeclaredInTypes,
  'public-export-boundary': publicExportBoundary,
  'flat-service-layout': flatServiceLayout,
  'no-ambient-host-access': noAmbientHostAccess,
  'no-forwarding-module': noForwardingModule,
  'no-sync-config-shims': noSyncConfigShims,
  'no-internal-public-import': noInternalPublicImport,
  'no-direct-tool-activation': noDirectToolActivation,
  'no-live-global-registry': noLiveGlobalRegistry,
  'no-manual-export-entries': noManualExportEntries,
  'package-layer-order': packageLayerOrder,
  'po-layer-boundary': poLayerBoundary,
  'po-server-plugin-shape': poServerPluginShape,
  'service-boundary': serviceBoundary,
  'session-admission-boundary': sessionAdmissionBoundary,
  'follow-lifetime': followLifetime,
  'no-module-mutable-state': noModuleMutableState,
  'workspace-invocation': workspaceInvocation,
  'workspace-invocation-review': workspaceInvocationReview,
  'shared-session-services': sharedSessionServices,
  'schema-placement': schemaPlacement,
  'data-type-placement': dataTypePlacement,
  'po-package-shape': poPackageShape,
  'po-prompt-shape': poPromptShape,
  'po-curated-logo': poCuratedLogo,
  'po-assistant-terminology': assistantTerminology,
  'po-resource-kind': poResourceKind,
  'pi-peer-version': piPeerVersion,
  'pi-extension-default-factory': piExtensionDefaultFactory,
  'thin-pi-adapter': thinPiAdapter,
  'no-raw-pi-events': noRawPiEvents,
  'no-same-runner-protocol': noSameRunnerProtocol,
  'no-protocol-channel-literals': noProtocolChannelLiterals,
  'dispose-external-subscriptions': disposeExternalSubscriptions,
  'provider-owned-policy': providerOwnedPolicy,
  'package-api-manifest': packageApiManifest,
  'web-plugin-entry': webPluginEntry,
  'web-plugin-generated-client-wiring': webPluginGeneratedClientWiring,
  'web-plugin-import-allowlist': webPluginImportAllowlist,
  'web-plugin-manifest': webPluginManifest,
  'web-plugin-no-hand-built-api-url': webPluginNoHandBuiltApiUrl,
  'web-plugin-no-module-state': webPluginNoModuleState,
  'web-plugin-protocol-layout': webPluginProtocolLayout,
  'web-plugin-typed-calls': webPluginTypedCalls,
  'web-plugin-tool-renderers': webPluginToolRenderers,
  'native-plugin-tool-renderers': nativePluginToolRenderers,
  'docs-no-em-dash': docsNoEmDash,
  'docs-no-ai-slop': docsNoAiSlop,
  'docs-plain-language': docsPlainLanguage,
  'docs-no-opaque-internals': docsNoOpaqueInternals,
  'docs-no-premature-feature-dumps': docsNoPrematureFeatureDumps,
  'docs-grounded-claims': docsGroundedClaims,
};
