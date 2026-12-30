import type { PoHeadlessCommand, PoHeadlessHostService, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_HEADLESS_HOST_SERVICE } from '@agimon-ai/po-core/headless';
import { defineServiceContract, type PoServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { EdgeRunnerSession } from '../services/edgeBash/type';
import type { RunnerHostPlatform } from '../services/runnerPlatform';
import type { RunnerSequenceService } from '../services/runnerSequence';

export const RUNNER_SERVER_SCOPE_SERVICE = 'po/runner-server-scope';

/** What the session's routed tool, command, hook, route and the MCP `bash` tool read from the runner root. */
export interface RunnerServerScope {
  readonly sequences: RunnerSequenceService | undefined;
  readonly tool: PoHeadlessTool;
  /** Remote MCP runners must not wake the local agent; the remote caller polls instead. */
  readonly remoteTool: PoHeadlessTool;
  readonly command: PoHeadlessCommand;
  recoverCompaction(this: void, event: Readonly<Record<string, unknown>>): Promise<void>;
  /** Edge hosts only: the records the log API reads. */
  readonly runners?: EdgeRunnerSession;
  /** Node hosts only: the Effect-admitted host platform used by the runner log API. */
  readonly platform?: RunnerHostPlatform;
}

/** Private to this package; the MCP facet looks it up by name. */
export const RUNNER_SERVER_SCOPE_CONTRACT = defineServiceContract<RunnerServerScope>()(RUNNER_SERVER_SCOPE_SERVICE, {
  scope: 'session',
  description: 'The runner session state (bash tools, runners command, compaction recovery) shared by po-runner.',
});

/**
 * The session agent host, read at use time without injecting it: a session without an agent (remote
 * MCP only) must still mount the runner. `PoServerScopeService.resolve` types only contracts, so this
 * names the `PoHeadlessHost` tag's binding as a contract descriptor (same name and scope; nothing new
 * is registered). Only its `context` is read here; registrations go through the generated entry.
 */
export const RUNNER_HEADLESS_HOST: PoServiceContract<PoHeadlessHostService> = {
  name: PO_HEADLESS_HOST_SERVICE,
  scope: 'session',
};
