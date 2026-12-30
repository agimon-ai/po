import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { AgentDiscoveryService } from '../../src/services/agentDiscovery';
import { ExternalProcessIpc } from '../../src/services/externalProcessIpc';
import { NativeTeamChannelService } from '../../src/services/nativeTeamChannel';
import { PollScheduler } from '../../src/services/pollScheduler';
import { SubagentToolService } from '../../src/services/subagentTool';
import { TeamAgentConfigService } from '../../src/services/teamAgentConfig';
import { createTeamExtensionRuntime } from '../../src/services/teamRuntime';
import { testPath } from '../support/testPath';

const ENVIRONMENT = Object.freeze({ PATH: '/test/bin' });
const discoveryIo = {
  fs: createNodePlatform().env(process.cwd()),
  context: BACKGROUND_CONTEXT,
  environment: ENVIRONMENT,
  homeDirectory: '/test/home',
  path: testPath,
  configDirName: '.pi',
};
const options = () => ({
  environment: ENVIRONMENT,
  discoveryIo,
  agentConfig: new TeamAgentConfigService(discoveryIo),
});

describe('explicit Team runtime composition', () => {
  it('builds the parent services once and forwards the concurrency reporter', () => {
    const reportConcurrencyEvent = vi.fn();
    const runtime = createTeamExtensionRuntime(reportConcurrencyEvent, options());

    expect(runtime.pollScheduler).toBeInstanceOf(PollScheduler);
    expect(runtime.discovery).toBeInstanceOf(AgentDiscoveryService);
    expect(runtime.teamChannel).toBeInstanceOf(NativeTeamChannelService);
    expect(runtime.subagentTool).toBeInstanceOf(SubagentToolService);
    expect(runtime.reportConcurrencyEvent).toBe(reportConcurrencyEvent);
    expect(Object.isFrozen(runtime)).toBe(true);
    runtime.dispose();
  });

  it('creates a fresh parent graph for every scope adapter fiber', () => {
    const first = createTeamExtensionRuntime(undefined, options());
    const second = createTeamExtensionRuntime(undefined, options());

    expect(second).not.toBe(first);
    expect(second.pollScheduler).not.toBe(first.pollScheduler);
    expect(second.discovery).not.toBe(first.discovery);
    expect(second.teamChannel).not.toBe(first.teamChannel);
    first.dispose();
    second.dispose();
  });

  it('does not bind an external execution transport', () => {
    const subscribe = vi.spyOn(ExternalProcessIpc.prototype, 'subscribe');
    const runtime = createTeamExtensionRuntime(undefined, options());
    try {
      expect(runtime).not.toHaveProperty('externalProcesses');
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      runtime.dispose();
      subscribe.mockRestore();
    }
  });
});
