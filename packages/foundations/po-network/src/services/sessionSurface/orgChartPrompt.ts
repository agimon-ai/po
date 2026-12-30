import type { PoOrgChartPeerProjection } from '@agimon-ai/po-core/hubChannel';

export function formatOrgChartPromptMetadata(projection: PoOrgChartPeerProjection | undefined): string | undefined {
  if (projection === undefined) return undefined;
  if (
    !projection.selfIsCoordinator &&
    !projection.selfIsDelegationAuthorityNominee &&
    projection.effectiveSupervisor.kind === 'none' &&
    projection.workspaces.length === 0
  ) {
    return undefined;
  }
  const sup = projection.effectiveSupervisor;
  const supDetail =
    sup.workspaceId !== undefined
      ? `${sup.kind} (workspace: ${sup.workspaceId}, seat: ${sup.seatState})`
      : `${sup.kind} (seat: ${sup.seatState})`;
  const lines = [
    'Org Chart context (structural metadata only):',
    ...(projection.selfWorkspaceId !== undefined ? [`- Workspace ID: ${projection.selfWorkspaceId}`] : []),
    `- Decision boundary: ${projection.selfHasDecisionBoundary ? `set (revision ${projection.selfDecisionBoundaryRevision})` : 'not set'}`,
    `- Effective supervisor: ${supDetail}`,
    `- Delegation authority nominee: ${projection.selfIsDelegationAuthorityNominee ? 'true' : 'false'}`,
    ...(projection.selfIsCoordinator
      ? [
          '- Workspace reporting: network.list() shows live and dormant trusted assistant members as memberRole=report. They already report to the local coordinator. Profiles alone are not members. Ask each workspace coordinator to verify its own roster.',
          '- Own decision boundary: call sessions.setDecisionBoundary (or set_decision_boundary) to publish or clear your workspace boundary.',
        ]
      : []),
    ...(projection.selfIsDelegationAuthorityNominee
      ? [
          '- Optional owner escalation: call approval.escalate (decision-only) only for risky decisions outside required integration gates.',
        ]
      : []),
    '- Discovery: inspect brain.graph({ kind: "peers" }) and brain.node({ id: "workspace:<id>" }) to read attributed decisionBoundary peer guidance.',
  ];
  return lines.join('\n');
}

/** Explicit local seat relationships, independent of implicit Home, mentions and groups. */
export function orgContacts(chart: PoOrgChartPeerProjection | undefined, self: string) {
  const contacts = new Map<string, 'manager' | 'peer' | 'report'>();
  if (!chart?.selfIsCoordinator || !chart.selfWorkspaceId) return contacts;
  const own = chart.workspaces.find((w) => w.workspaceId === chart.selfWorkspaceId);
  if (own?.incumbentSessionId !== self) return contacts;
  const parent = own.reportingStatus === 'approved' ? own.reportsToWorkspaceId : undefined;
  for (const seat of chart.workspaces) {
    const id = seat.incumbentSessionId;
    if (!id || id === self || (seat.seatState !== 'live' && seat.seatState !== 'dormant')) continue;
    if (seat.workspaceId === parent) contacts.set(id, 'manager');
    else if (seat.reportingStatus === 'approved') {
      if (seat.reportsToWorkspaceId === own.workspaceId) contacts.set(id, 'report');
      else if (parent && seat.reportsToWorkspaceId === parent) contacts.set(id, 'peer');
    }
  }
  return contacts;
}

/**
 * A member asks its own workspace coordinator first. A coordinator, or a member whose seat is vacant, follows only an
 * approved workspace reportsTo edge, never the implicit Home fallback. A hidden coordinator is never skipped.
 */
export function explicitFeedbackManager(chart: PoOrgChartPeerProjection | undefined, self: string): string | undefined {
  if (!chart?.selfWorkspaceId) return undefined;
  const local = chart.effectiveSupervisor;
  if (local.kind === 'local-coordinator' && local.incumbentSessionId !== self) {
    return local.seatState === 'live' || local.seatState === 'dormant' ? local.incumbentSessionId : undefined;
  }
  const source = chart.workspaces.find((node) => node.workspaceId === chart.selfWorkspaceId);
  if (
    source?.reportingStatus !== 'approved' ||
    !source.reportsToWorkspaceId ||
    source.reportsToWorkspaceId === source.workspaceId
  )
    return undefined;
  const manager = chart.workspaces.find((node) => node.workspaceId === source.reportsToWorkspaceId);
  if (
    !manager ||
    (manager.seatState !== 'live' && manager.seatState !== 'dormant') ||
    manager.incumbentSessionId === self
  )
    return undefined;
  return manager.incumbentSessionId;
}
