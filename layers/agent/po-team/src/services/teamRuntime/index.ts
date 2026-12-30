/**
 * Explicit composition for the parent Team extension process.
 *
 * The object graph is deliberately built in one place. Effect owns the
 * adapter plugin that creates this graph; the graph itself contains ordinary
 * TypeScript objects with constructor-declared dependencies.
 */

import type { PoChildSessionServiceProvider } from '@agimon-ai/po-core/childSession';

import { SubagentCapabilityPolicyStore } from '../../schemas/team/capabilityCeiling';
import { AdmissionGate, type HostAdmissionCap } from '../admissionGate';
import { AgentDiscoveryService, type mergeAgentsForScope } from '../agentDiscovery';
import type { DiscoveryIo } from '../agentProjectRoot';
import { SkillDiscoveryService } from '../agentSkills';
import { AsyncJobTracker } from '../asyncJobTracker';
import { ManagementActions } from '../managementActions';
import { McpDirectToolResolverBinding } from '../mcpDirectToolAllowlist';
import type { TeamModelTierResolver } from '../modelInfo';
import { NativeRunCoordinator } from '../nativeRunCoordinator';
import type { NativeRunProjectionSink } from '../nativeRunProjection';
import { NativeTeamChannelService, type TeamObserver } from '../nativeTeamChannel';
import { CompletionNotifier } from '../notify';
import { PollScheduler } from '../pollScheduler';
import type { ConcurrencyEventReporter, TeamInvocation } from '../runWithConcurrency';
import { SpawnPlanner } from '../spawnPlan';
import { SubagentToolService } from '../subagentTool';
import { SubagentWaiter } from '../subagentWait';
import type { TeamAgentConfigService } from '../teamAgentConfig';
const ignoreConcurrencyEvent: ConcurrencyEventReporter = () => undefined;

/** Services used by the parent Pi adapter, grouped as one lifecycle-owned graph. */
export interface TeamExtensionRuntime {
  readonly subagentTool: SubagentToolService;
  readonly teamChannel: NativeTeamChannelService;
  readonly pollScheduler: PollScheduler;
  readonly asyncJobTracker: AsyncJobTracker;
  readonly nativeRuns: NativeRunCoordinator;
  readonly subagentWaiter: SubagentWaiter;
  readonly discovery: AgentDiscoveryService;
  readonly agentConfig: TeamAgentConfigService;
  readonly skills: SkillDiscoveryService;
  readonly spawnPlanner: SpawnPlanner;
  readonly completionNotifier: CompletionNotifier;
  readonly dispose: () => void;
  readonly management: ManagementActions;
  readonly capabilityPolicies: SubagentCapabilityPolicyStore;
  readonly mcpToolResolver: McpDirectToolResolverBinding;
  readonly reportConcurrencyEvent: ConcurrencyEventReporter;
  /** The session's files, home and environment every service reads through. */
  readonly io: DiscoveryIo;
}

/** Lazy dependencies supplied by the owning Pi or headless host. */
export interface TeamExtensionRuntimeOptions {
  readonly invocation?: TeamInvocation;
  readonly mergeCatalog?: typeof mergeAgentsForScope;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly discoveryIo: DiscoveryIo;
  readonly agentConfig: TeamAgentConfigService;
  readonly childSessions?: PoChildSessionServiceProvider;
  readonly nativeRunProjection?: NativeRunProjectionSink;
  /** Content-free intercom and steer telemetry. */
  readonly observe?: TeamObserver;
  /** All roots on a capped host share this host-owned admission group. */
  readonly hostAdmission?: TeamHostAdmission;
  readonly modelTiers?: () => TeamModelTierResolver | undefined;
}

export class TeamHostAdmission implements HostAdmissionCap {
  readonly trackers = new Set<AsyncJobTracker>();
  readonly waiters = new Set<() => void>();
  reserved = 0;

  constructor(readonly maxLiveRuns: number) {}

  readonly wake = () => {
    for (const notify of this.waiters) notify();
  };

  countLiveRuns(): number {
    let total = 0;
    for (const tracker of this.trackers) total += tracker.countLiveJobs();
    return total;
  }
}

/** Build one fresh parent graph for one Team scope adapter fiber. */
export function createTeamExtensionRuntime(
  reportConcurrencyEvent: ConcurrencyEventReporter | undefined,
  options: TeamExtensionRuntimeOptions,
): TeamExtensionRuntime {
  const report = reportConcurrencyEvent ?? ignoreConcurrencyEvent;
  const lifetime = new AbortController();
  const pollScheduler = new PollScheduler();
  const asyncJobTracker = new AsyncJobTracker();
  const hostCap = options.hostAdmission && options.hostAdmission.maxLiveRuns > 0 ? options.hostAdmission : undefined;
  const admission = new AdmissionGate({
    lifetime: lifetime.signal,
    invocation: options.invocation,
    countLiveRuns: (scope) => asyncJobTracker.countLiveJobs(scope),
    subscribe: (wake) => {
      if (!hostCap) return asyncJobTracker.subscribeLive(wake);
      hostCap.waiters.add(wake);
      return () => {
        hostCap.waiters.delete(wake);
      };
    },
    wakeHost: hostCap?.wake,
    ...(hostCap ? { hostCap } : {}),
  });
  const subagentWaiter = new SubagentWaiter(asyncJobTracker, options.invocation, lifetime.signal);
  const discovery = new AgentDiscoveryService(
    options.discoveryIo,
    options.agentConfig,
    options.invocation,
    options.mergeCatalog,
  );
  const skills = new SkillDiscoveryService(options.discoveryIo);
  const capabilityPolicies = new SubagentCapabilityPolicyStore();
  const mcpToolResolver = new McpDirectToolResolverBinding();
  const completionNotifier = new CompletionNotifier();
  const nativeRuns = new NativeRunCoordinator(
    options.childSessions,
    asyncJobTracker,
    completionNotifier,
    options.nativeRunProjection,
    options.invocation,
  );
  const teamChannel = new NativeTeamChannelService(options.observe, options.invocation);
  const spawnPlanner = new SpawnPlanner(
    options.discoveryIo,
    discovery,
    capabilityPolicies,
    skills,
    report,
    mcpToolResolver,
    admission,
    options.childSessions,
    nativeRuns,
    teamChannel,
    options.environment,
    options.agentConfig,
    options.invocation,
    options.modelTiers,
  );
  const management = new ManagementActions(asyncJobTracker, nativeRuns, undefined, teamChannel, options.observe);
  const subagentTool = new SubagentToolService(
    spawnPlanner,
    management,
    asyncJobTracker,
    discovery,
    options.discoveryIo,
  );

  const detach = hostCap && asyncJobTracker.subscribeLive(hostCap.wake);
  const dispose = (): void => {
    lifetime.abort();
    detach?.();
    if (hostCap?.trackers.delete(asyncJobTracker)) hostCap.wake();
  };

  const runtime = Object.freeze({
    subagentTool,
    teamChannel,
    pollScheduler,
    asyncJobTracker,
    nativeRuns,
    subagentWaiter,
    discovery,
    agentConfig: options.agentConfig,
    skills,
    spawnPlanner,
    completionNotifier,
    dispose,
    management,
    capabilityPolicies,
    mcpToolResolver,
    reportConcurrencyEvent: report,
    io: options.discoveryIo,
  });
  hostCap?.trackers.add(asyncJobTracker);
  return runtime;
}
