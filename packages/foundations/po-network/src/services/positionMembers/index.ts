import { PO_APPROVAL_TEXT_LIMITS } from '@agimon-ai/po-core/approval';
import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { Check } from 'typebox/value';

import { PositionChartWriteSchema, type PositionChartWrite } from '../../schemas/positionChart';
import type { PositionMembers, PositionMembersOptions } from './type';

const NOTHING_RAN = 'Nothing was saved.';

type Service = NonNullable<ReturnType<PositionMembersOptions['service']>>;

/** The chart as it would be saved, top down, with every changed field spelled out. */
function renderChart(service: Service, before: readonly PoPosition[], after: readonly PoPosition[]): string {
  const known = new Map(before.map((position) => [position.id, position]));
  const kept = new Set(after.map((position) => position.id));
  const place = (id: string) => service.workspaceName(id) ?? id;
  const holder = (id: string | undefined) =>
    id === undefined ? 'vacant' : service.sessionName(id) ? `${service.sessionName(id)} (${id})` : id;
  const changes = (position: PoPosition): readonly string[] => {
    const old = known.get(position.id);
    if (!old) return ['new', ...(position.responsibility ? [`responsible for: ${position.responsibility}`] : [])];
    const field = (label: string, from: string | undefined, to: string | undefined) =>
      from === to ? [] : [`${label}: ${from ?? 'none'} -> ${to ?? 'none'}`];
    return [
      ...field('title', old.title, position.title),
      ...field('role', old.role, position.role),
      ...field('workspace', place(old.workspaceId), place(position.workspaceId)),
      ...field('filled by', holder(old.holderSessionId), holder(position.holderSessionId)),
      ...field('reports to', old.reportsTo, position.reportsTo),
      ...field('line', old.lineSuspended ? 'suspended' : 'active', position.lineSuspended ? 'suspended' : 'active'),
      ...field('responsible for', old.responsibility, position.responsibility),
    ];
  };
  const lines: string[] = [];
  const add = (position: PoPosition, depth: number) => {
    const indent = '  '.repeat(depth);
    const line = position.reportsTo === undefined ? ['reports through its workspace'] : [];
    const facts = [
      holder(position.holderSessionId),
      place(position.workspaceId),
      position.role,
      ...line,
      ...(position.lineSuspended ? ['line suspended'] : []),
    ];
    lines.push(`${indent}- ${position.title} [${position.id}]: ${facts.join(', ')}`);
    for (const change of changes(position)) lines.push(`${indent}    * ${change}`);
    for (const child of after) if (child.reportsTo === position.id) add(child, depth + 1);
  };
  for (const position of after) if (position.reportsTo === undefined) add(position, 0);
  const retired = before.filter((position) => !kept.has(position.id));
  if (retired.length) lines.push('', 'Retired, history kept:', ...retired.map(({ id, title }) => `- ${title} [${id}]`));
  return lines.join('\n');
}

export function createPositionMembers(options: PositionMembersOptions): PositionMembers {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const current = () => {
    const service = options.service();
    if (!service) throw new Error('Org chart positions are unavailable on this host.');
    return service;
  };
  const parse = (args: readonly unknown[]): PositionChartWrite => {
    const [input] = args;
    if (args.length !== 1 || !Check(PositionChartWriteSchema, input))
      throw new Error(`Expected { expectedRevision, changes }. ${NOTHING_RAN}`);
    return input;
  };
  /** Own workspace, own supervisors and everyone below. The rest of the company stays private. */
  const visible = (service: ReturnType<typeof current>) => {
    const own = service.positionOf(options.sessionId);
    const above = new Set(own ? service.route(own.id).steps.map((step) => step.positionId) : []);
    return service
      .list()
      .filter(
        (position) =>
          position.workspaceId === options.workspaceId ||
          above.has(position.id) ||
          (own !== undefined && service.route(position.id).steps.some((step) => step.positionId === own.id)),
      );
  };
  const summary = (position: PoPosition) => ({
    id: position.id,
    title: position.title,
    workspaceId: position.workspaceId,
    role: position.role,
    ...(position.responsibility === undefined ? {} : { responsibility: position.responsibility }),
    ...(position.reportsTo === undefined ? {} : { reportsTo: position.reportsTo }),
    ...(position.lineSuspended ? { lineSuspended: true } : {}),
    filled: position.tenureOpen,
  });

  return {
    declarations: `/** Your org chart position, who it reports to and what waits for it. Use network.list() for direct contacts. No start or data access. */
  position(): Promise<{ assigned: false; reason: 'not-assigned' | 'not-trusted' | 'tenure-ended' } | { assigned: true; position: PositionSummary; supervisors: { positionId?: string; title?: string; workspaceId: string; state: 'live' | 'dormant' }[]; endsAt: 'owner'; items: { id: string; revision: number; kind: 'decision' | 'blocker' | 'report'; title: string; source: string }[]; unavailable: string[] }>;
  /** Positions in your workspace, above you and below you. */
  chart(): Promise<{ revision: number; positions: PositionSummary[] }>;
  /** Suggest a chart change. Only the host owner can approve it, and nothing is saved until they do. */
  proposeChart(input: { expectedRevision: number; changes: ({ kind: 'save'; position: { id: string; title: string; responsibility?: string; workspaceId: string; role: 'lead' | 'member'; reportsTo?: string; lineSuspended?: boolean } } | { kind: 'assign'; positionId: string; sessionId: string | null } | { kind: 'retire'; positionId: string })[] }): Promise<{ revision: number }>;`,
    access: { position: { effect: 'read' }, chart: { effect: 'read' }, proposeChart: { effect: 'write' } },
    approval: {
      proposeChart: {
        requirement: 'human',
        ownerOnly: true,
        resolve: (args) => [parse(args)],
        async describe(_input, context) {
          const write = parse(context?.arguments ?? []);
          const service = current();
          const { revision, positions } = service.snapshot();
          // Refuse a stale or broken chart here, so the owner is never asked to approve one.
          const after = service.preview(write.expectedRevision, write.changes);
          const content = renderChart(service, positions, after);
          if (content.length > PO_APPROVAL_TEXT_LIMITS.content)
            throw new Error(`This change is too long to review on one card. Split it by branch. ${NOTHING_RAN}`);
          return {
            source: t('session.approval.source', 'Sessions'),
            title: t('session.positions.title', 'Change the org chart'),
            summary: t(
              'session.positions.summary',
              'Reporting lines route objective decisions and reports. Direct holders can message each other, but gain no session starts, history or business data.',
            ),
            details: [
              { label: t('session.positions.revision', 'Chart revision'), value: String(revision) },
              { label: t('session.positions.count', 'Positions after'), value: String(after.length) },
            ],
            content,
          };
        },
      },
    },
    bind: ({ approved, check }) => ({
      async position() {
        check();
        const service = current();
        const read = await service.inbox({ sessionId: options.sessionId, main: true });
        check();
        if (!read.ok) return { assigned: false, reason: read.reason };
        const titles = new Map(service.list().map((position) => [position.id, position.title]));
        return {
          assigned: true,
          position: summary(read.position),
          supervisors: service.route(read.position.id).steps.map((step) => ({
            workspaceId: step.workspaceId,
            state: step.state,
            ...(step.positionId === undefined
              ? {}
              : { positionId: step.positionId, title: titles.get(step.positionId) }),
          })),
          endsAt: 'owner',
          items: read.items,
          unavailable: read.unavailable,
        };
      },
      async chart() {
        check();
        const service = current();
        return { revision: service.snapshot().revision, positions: visible(service).map(summary) };
      },
      async proposeChart(...args: unknown[]) {
        check();
        const write = parse(args);
        if (!approved) throw new Error(`Only the host owner can change the org chart. ${NOTHING_RAN}`);
        const { revision } = await current().apply(write.expectedRevision, write.changes);
        return { revision };
      },
    }),
  };
}
