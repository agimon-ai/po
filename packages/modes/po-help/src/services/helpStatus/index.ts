import type { PoHeadlessCapabilitySnapshot } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN as HELP_WHEN, type PoPackageFailureRecord } from '@agimon-ai/po-core/help';
import { defineTool } from '@agimon-ai/po-core/serverPlugin';

import {
  HELP_MODE_ID,
  HELP_STATUS_LIMIT,
  HELP_STATUS_TOOL_DESCRIPTION,
  HELP_STATUS_TOOL_NAME,
} from '../../constants/help';
import { helpStatusParameters } from '../../schemas/diagnostics';
import type { HelpStatusReport } from './type';

/** Never forward arbitrary host metadata or free-form error text from lifecycle diagnostics. */
function lifecycleReport(input: NonNullable<HelpStatusReport['lifecycle']>) {
  const { readiness, healthState, persistenceDegraded, busy_host_restart_deferred } = input;
  const counts: Record<string, number> = {};
  for (const key of ['retainedGenerations', 'unresolvedRetirements', 'probation', 'quarantine'] as const) {
    const value = input[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  }
  return {
    ...counts,
    ...((readiness === 'pending' || readiness === 'ready' || readiness === 'failed') && { readiness }),
    ...((healthState === 'healthy' || healthState === 'degraded' || healthState === 'failed') && { healthState }),
    ...(typeof persistenceDegraded === 'boolean' && { persistenceDegraded }),
    ...(typeof busy_host_restart_deferred === 'boolean' && { busy_host_restart_deferred }),
  };
}

/** `packageFailures`: the host's failed global and workspace packages; they never degrade Help itself. */
export function serverHelpStatus(
  snapshot: PoHeadlessCapabilitySnapshot,
  enabled: boolean,
  packageFailures: readonly PoPackageFailureRecord[] = [],
  lifecycle?: HelpStatusReport['lifecycle'],
): HelpStatusReport {
  const entries = snapshot.capabilities.filter((entry) => entry.when?.state?.['mode'] === HELP_MODE_ID);
  const skills = entries.filter((entry) => entry.kind === 'skill');
  const tools = entries.filter((entry) => entry.kind === 'tool');
  const diagnostics = entries
    .filter((entry) => enabled && entry.reason && entry.reason !== 'inactive' && entry.reason !== 'superseded')
    .map((entry) => ({ source: entry.source, code: `HELP_${entry.reason!.replaceAll('-', '_').toUpperCase()}` }));
  const ready = snapshot.ready;
  return {
    activation: !enabled ? 'inactive' : !ready ? 'activating' : diagnostics.length ? 'degraded' : 'active',
    ready,
    revision: snapshot.revision,
    counts: {
      skills: ready ? skills.filter((entry) => entry.active && entry.discoverable).length : null,
      tools: tools.filter((entry) => entry.active).length,
    },
    skills: skills.slice(0, HELP_STATUS_LIMIT).map(({ name, source, active, discoverable, reason, description }) => ({
      name,
      source,
      active: active && discoverable,
      ...(description && { description }),
      ...(reason ? { reason } : {}),
    })),
    tools: tools
      .slice(0, HELP_STATUS_LIMIT)
      .map(({ name, source, active, reason }) => ({ name, source, active, ...(reason ? { reason } : {}) })),
    diagnostics: diagnostics.slice(0, HELP_STATUS_LIMIT),
    ...(enabled && lifecycle && { lifecycle: lifecycleReport(lifecycle) }),
    packages: enabled ? packageFailures.slice(-HELP_STATUS_LIMIT) : [],
    truncated:
      skills.length > HELP_STATUS_LIMIT ||
      tools.length > HELP_STATUS_LIMIT ||
      diagnostics.length > HELP_STATUS_LIMIT ||
      (enabled && packageFailures.length > HELP_STATUS_LIMIT),
  };
}

export function helpStatusDetail(report: HelpStatusReport): string {
  return `${report.counts.skills ?? 'pending'} Help skills, ${report.counts.tools} diagnostic tools${report.diagnostics.length ? ' (diagnostics available)' : ''}`;
}

export function createHelpStatusTool(
  inspect: () => HelpStatusReport | Promise<HelpStatusReport>,
  authorize: (signal?: AbortSignal) => AbortSignal,
) {
  return defineTool({
    name: HELP_STATUS_TOOL_NAME,
    effect: 'read',
    description: HELP_STATUS_TOOL_DESCRIPTION,
    parameters: helpStatusParameters,
    when: HELP_WHEN,
    async execute(_input, execution) {
      const signal = authorize(execution.signal);
      const report = await inspect();
      signal.throwIfAborted();
      authorize(execution.signal);
      return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], details: report };
    },
  });
}
