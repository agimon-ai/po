import type { PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import { defineActivity, defineRoot, defineService, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_REGISTRIES_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_SUPERVISED_SHELL_CONTRACT } from '@agimon-ai/po-core/shell';
import { PO_RUNNER_LAUNCH_CONTRACT } from '@agimon-ai/po-session/runnerLaunch';
import { Effect } from 'effect';

import { RUNNER_SERVER_SCOPE_CONTRACT, runnerSessionRoot, type RunnerServerScope } from './_lib/serverRoot';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const ROOT_ID = '@agimon-ai/po-runner/session';

// Lazy: the activity reads the root this file defines, so it suspends until the root is built.
const runnerActivity = defineActivity(
  Effect.suspend((): Effect.Effect<PoHeadlessActivity, never, PoRootIdentity<typeof ROOT_ID>> =>
    Effect.map(runnerRoot.tag, (root) => root.activity),
  ),
);

const runnerScopeService = defineService(
  RUNNER_SERVER_SCOPE_CONTRACT,
  Effect.suspend((): Effect.Effect<RunnerServerScope, never, PoRootIdentity<typeof ROOT_ID>> =>
    Effect.map(runnerRoot.tag, (root) => root.value),
  ),
);

const runnerRoot = defineRoot(runnerSessionRoot, {
  id: ROOT_ID,
  exclusive: true,
  inject: [PO_SERVER_SCOPE_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_HOST_RUNTIME_CONTRACT, PO_HOST_PROCESS_CONTRACT],
  // Edge sessions mount the remote runner without native process supervision.
  optionalHostCapabilities: [
    PO_HOST_NETWORK_CONTRACT,
    PO_HOST_REGISTRIES_CONTRACT,
    PO_MODULE_LOADER_CONTRACT,
    PO_HOST_TERMINAL_CONTRACT,
  ],
  services: [runnerScopeService],
  // Conditional on Node (when po/fs and PoHeadlessHost are present); absent on remote MCP-only and edge hosts.
  publishes: [PO_SUPERVISED_SHELL_CONTRACT, PO_RUNNER_LAUNCH_CONTRACT],
  activities: [runnerActivity],
});

export default runnerRoot;
