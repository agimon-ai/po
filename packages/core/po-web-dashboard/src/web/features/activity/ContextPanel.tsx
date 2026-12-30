import {
  CONTEXT_TOOL_WARNINGS_STATUS_KEY,
  parseContextToolWarnings,
  type ContextToolWarning,
  type ContextItemKind,
} from '@agimon-ai/po-core/contextApi';
import { currentLocale, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronRightIcon,
  EmptyState,
  Input,
  LoadingState,
  SearchIcon,
  SlidersIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useState } from 'react';

import { PluginSurface } from '../../components/PluginSurface';
import {
  type ContextGroup,
  contextGroups,
  inactiveTotal,
  ownerLabel,
  ownersOf,
  projectedGroups,
  totalTokens,
} from '../../lib/contextComposition';
import { HOST_SLOTS } from '../../lib/pluginRegistry';
import { useActiveSessionMeta } from '../../stores/sessionsStore';
import { streamedSessions, useActiveSession } from '../../stores/sessionStore';
import { ContextItemDialog } from './ContextItemDialog';

interface ItemTarget {
  itemKind: ContextItemKind;
  name: string;
  owner: string;
}

function tokens(value: number | null): string {
  return value === null ? '-' : `~${value.toLocaleString(currentLocale())}`;
}

/** On: what it costs now. Off: an explicit label and what it would add if switched on. */
function Spend({
  active,
  value,
  idle,
  className,
  testId,
}: {
  active: boolean;
  value: number | null;
  idle: number | null;
  className: string;
  testId?: string;
}) {
  const t = useT();
  if (active) {
    return (
      <span data-testid={testId} className={`w-16 shrink-0 text-right text-sm tabular-nums ${className}`}>
        {tokens(value)}
      </span>
    );
  }
  return (
    <span
      data-testid={testId}
      title={t('webDashboard.activity.offHint', 'Not sent to the model; costs nothing until switched on')}
      className="flex shrink-0 items-center justify-end gap-1.5 text-sm text-po-dim tabular-nums"
    >
      <span className="rounded-md border border-dashed border-po-border px-1.5">
        {t('webDashboard.activity.off', 'Off')}
      </span>
      <span>{`+${tokens(idle)}`}</span>
    </span>
  );
}
function withoutMcpInventory(groups: readonly ContextGroup[]): ContextGroup[] {
  return groups.map((group) => {
    const mcp = group.items.filter((item) => item.source === 'mcp');
    const activeMcpTokens = mcp.reduce((sum, item) => sum + (item.active ? (item.tokens ?? 0) : 0), 0);
    const inactiveMcpTokens = mcp.reduce((sum, item) => sum + (item.active ? 0 : (item.tokens ?? 0)), 0);
    return {
      ...group,
      items: group.items.filter((item) => item.source !== 'mcp'),
      tokens: group.tokens === null ? null : Math.max(0, group.tokens - activeMcpTokens),
      inactiveTokens: Math.max(0, group.inactiveTokens - inactiveMcpTokens),
    };
  });
}

export function ContextPanel() {
  const statuses = useActiveSession((state) => state.statuses);
  const widgets = useActiveSession((state) => state.widgets);
  const projection = useActiveSession((state) => state.modes);
  const context = useActiveSession((state) => state.context);
  const sessionId = useActiveSessionMeta()?.summary.id ?? null;
  // A session whose transcript has not been read yet has not reported its composition either.
  const loading = useStore(streamedSessions, (state) => sessionId !== null && !state.has(sessionId));
  const [target, setTarget] = useState<ItemTarget | null>(null);
  const [targetSession, setTargetSession] = useState(sessionId);
  if (targetSession !== sessionId) {
    setTargetSession(sessionId);
    setTarget(null);
  }
  const warnings = parseContextToolWarnings(statuses[CONTEXT_TOOL_WARNINGS_STATUS_KEY]);
  const groups = context ? projectedGroups(context) : contextGroups(statuses, widgets, projection);
  return (
    <>
      <ContextPanelView
        key={sessionId}
        groups={withoutMcpInventory(groups)}
        total={totalTokens(groups)}
        idle={inactiveTotal(groups)}
        systemPrompt={context?.systemPrompt}
        requestTokens={context?.requestTokens}
        estimator={context?.estimator}
        warnings={warnings}
        loading={loading}
        onSelect={setTarget}
      >
        <PluginSurface slot={HOST_SLOTS.context} sessionId={sessionId} />
      </ContextPanelView>
      <ContextItemDialog
        sessionId={sessionId}
        target={target}
        warnings={
          target?.itemKind === 'tool' && Object.hasOwn(warnings, target.name) ? warnings[target.name] : undefined
        }
        onClose={() => setTarget(null)}
      />
    </>
  );
}

/** Presentation shared with the deterministic design stories. Totals never depend on the search. */
export function ContextPanelView({
  groups,
  total,
  idle,
  systemPrompt,
  requestTokens,
  estimator = 'gpt-tokenizer',
  warnings = {},
  loading = false,
  onSelect,
  children,
}: {
  groups: readonly ContextGroup[];
  total: number | null;
  idle: number;
  systemPrompt?: { stage: string; tokens: number } | null;
  /** Prompt plus active tool schemas, counted once. */
  requestTokens?: number;
  estimator?: string;
  warnings?: Readonly<Record<string, readonly ContextToolWarning[]>>;
  /** The session has not reported yet, so an empty composition is not known to be empty. */
  loading?: boolean;
  onSelect: (target: ItemTarget) => void;
  children?: ReactNode;
}) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [activeOnly, setActiveOnly] = useState(true);
  const filterLabel = t('webDashboard.activity.activeOnly', 'Active only');
  const query = search.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(query);
  // What one request carries: the prompt text plus the tool definitions sent beside it. The rows
  // below attribute parts of both to owners, so their sum is not added to this.
  const sent = requestTokens ?? total;
  const schemas =
    requestTokens === undefined || !systemPrompt ? null : Math.max(0, requestTokens - systemPrompt.tokens);
  const filteredGroups = activeOnly
    ? groups.flatMap((group) => {
        if (group.items.length === 0) return [group];
        const items = group.items.filter((item) => item.active);
        return items.length === 0 ? [] : [{ ...group, items }];
      })
    : groups;
  const visibleGroups = filteredGroups.filter(
    (group) => matches(group.label) || group.items.some((item) => matches(item.owner) || matches(item.name)),
  );
  return (
    <div data-testid="context-panel" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="shrink-0 space-y-3 p-3">
        <div className="flex items-center gap-3 rounded-lg border border-po-border-soft bg-po-panel p-3">
          <div
            className="min-w-0 flex-1"
            title={t(
              'webDashboard.activity.requestTitle',
              'System prompt plus the tool definitions sent with it, before any messages',
            )}
          >
            <div className="text-sm text-po-dim">{t('webDashboard.activity.activeContext', 'Active context')}</div>
            <div className="flex flex-wrap items-baseline gap-2">
              <span data-testid="context-total" className="text-3xl font-semibold text-po-hi tabular-nums">
                {tokens(sent)}
              </span>
              <span className="text-sm text-po-dim">{t('webDashboard.activity.tokens', 'tokens')}</span>
            </div>
          </div>
          {idle > 0 ? (
            <div className="shrink-0 border-l border-po-border pl-3">
              <div className="text-sm text-po-dim">{t('webDashboard.activity.inactive', 'Inactive')}</div>
              <span data-testid="context-inactive" className="text-lg font-medium text-po-dim tabular-nums">
                {`+${tokens(idle)}`}
              </span>
            </div>
          ) : null}
        </div>
        <div className="flex items-stretch gap-2">
          <div className="relative min-w-0 flex-1">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-po-dim"
            />
            <Input
              type="search"
              aria-label={t('webDashboard.activity.findInContext', 'Find in context')}
              placeholder={t('webDashboard.activity.findInContext', 'Find in context')}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="w-full pl-9 placeholder:text-po-dim"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="icon-md"
            aria-label={filterLabel}
            aria-pressed={activeOnly}
            title={filterLabel}
            onClick={() => setActiveOnly((value) => !value)}
            className="h-auto aria-pressed:border-po-edge-green aria-pressed:bg-po-tint-green aria-pressed:text-po-green"
          >
            <SlidersIcon aria-hidden className="size-4" />
          </Button>
        </div>
      </div>
      <div data-testid="context-scroll" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {children}
        {groups.length === 0 && loading ? (
          <LoadingState
            data-testid="context-loading"
            label={t('webDashboard.activity.loadingContext', 'Loading context')}
          />
        ) : groups.length === 0 ? (
          <EmptyState
            data-testid="context-empty"
            className="px-4 py-5"
            title={t('webDashboard.activity.noComposition', 'No composition yet')}
            description={t(
              'webDashboard.activity.noCompositionDescription',
              'The session reports its preset, modes, and domains once it has started.',
            )}
          />
        ) : filteredGroups.length === 0 ? (
          <EmptyState
            icon={<SlidersIcon />}
            title={t('webDashboard.activity.noActiveContextItems', 'No active tools or skills')}
            secondaryAction={{
              label: t('webDashboard.activity.showInactiveContextItems', 'Show inactive'),
              onAction: () => setActiveOnly(false),
            }}
          />
        ) : visibleGroups.length === 0 ? (
          <EmptyState
            icon={<SearchIcon />}
            title={t('webDashboard.activity.noMatches', 'No matches')}
            description={t('webDashboard.activity.noMatchesDescription', 'Try a mode, package, tool, or skill name.')}
            secondaryAction={{
              label: t('webDashboard.activity.clearSearch', 'Clear search'),
              onAction: () => setSearch(''),
            }}
          />
        ) : (
          <div className="overflow-hidden rounded-lg border border-po-border-soft">
            <div className="flex items-center justify-between gap-2 border-b border-po-border-soft px-3 py-3 text-sm text-po-dim">
              <span>{t('webDashboard.activity.loadedContext', 'Loaded context')}</span>
              <span>{t('webDashboard.activity.estTokens', 'Est. tokens')}</span>
            </div>
            {visibleGroups.map((group) => (
              <ContextGroupView
                key={`${group.kind}:${group.id}:${query ? 'search' : 'browse'}`}
                group={group}
                query={query}
                warnings={warnings}
                onSelect={onSelect}
              />
            ))}
          </div>
        )}
      </div>
      <div className="shrink-0 space-y-2 border-t border-po-border px-4 py-3">
        {/* System prompt plus tool definitions is the headline, so these two lines always add up to it. */}
        {systemPrompt ? (
          <Button
            variant="ghost"
            size="card"
            data-testid="context-system-prompt"
            title={t('webDashboard.activity.systemPromptTitle', 'Read the system prompt this session is running under')}
            onClick={() => onSelect({ itemKind: 'prompt', name: 'system', owner: 'session' })}
            className="flex-row items-center justify-between gap-2 px-0 py-1"
          >
            <span className="text-sm text-po-text">
              {systemPrompt.stage === 'base'
                ? t('webDashboard.activity.systemPromptBase', 'System prompt (base)')
                : t('webDashboard.activity.systemPrompt', 'System prompt')}
            </span>
            <span className="shrink-0 text-sm text-po-text tabular-nums">{tokens(systemPrompt.tokens)}</span>
          </Button>
        ) : null}
        {schemas === null ? null : (
          <div
            data-testid="context-tool-definitions"
            className="flex items-center justify-between gap-2 py-1 text-sm text-po-text"
          >
            <span>{t('webDashboard.activity.toolDefinitions', 'Tool definitions')}</span>
            <span className="shrink-0 tabular-nums">{tokens(schemas)}</span>
          </div>
        )}
        <p className="text-sm leading-relaxed text-po-dim">
          {t('webDashboard.activity.tokenEstimates', 'Token counts are estimates.')}
          <br />
          {t('webDashboard.activity.estimatorNote', '{estimator} BPE · Not a billed total', { estimator })}
        </p>
      </div>
    </div>
  );
}

function ContextGroupView({
  group,
  query,
  warnings,
  onSelect,
}: {
  group: ContextGroup;
  query: string;
  warnings: Readonly<Record<string, readonly ContextToolWarning[]>>;
  onSelect: (target: ItemTarget) => void;
}) {
  const t = useT();
  const groupActive = group.items.length === 0 || group.items.some((item) => item.active);
  const groupMatches = group.label.toLowerCase().includes(query);
  return (
    <details
      open
      data-testid={`context-group-${group.id}`}
      data-kind={group.kind}
      data-active={groupActive}
      className="group/mode border-b border-po-border-soft last:border-b-0"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-3 focus-visible:outline-2 focus-visible:outline-po-selected [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-po-dim group-open/mode:rotate-90" />
        <span
          className={`min-w-0 flex-1 truncate text-base font-semibold ${groupActive ? 'text-po-hi' : 'text-po-dim'}`}
        >
          {group.label}
        </span>
        <span className="rounded-md border border-po-border px-1.5 text-sm text-po-dim first-letter:uppercase">
          {group.kind}
        </span>
        <Spend
          active={groupActive}
          value={group.tokens}
          idle={group.inactiveTokens}
          testId={`context-subtotal-${group.id}`}
          className="font-semibold text-po-text"
        />
      </summary>
      {group.items.length === 0 ? (
        <p data-testid={`context-pending-${group.id}`} className="px-3 pb-3 text-sm text-po-dim">
          {group.detail || t('webDashboard.activity.noToolsReported', 'No tools or skills reported')}
        </p>
      ) : (
        ownersOf(group).map((owner) => {
          const ownerMatches = groupMatches || owner.owner.toLowerCase().includes(query);
          const items = owner.items.filter((item) => ownerMatches || item.name.toLowerCase().includes(query));
          if (items.length === 0) return null;
          const ownerActive = owner.items.some((item) => item.active);
          return (
            <details
              key={owner.owner}
              open={query ? true : owner.items.length > 1}
              className="group/owner border-t border-po-border-soft"
            >
              <summary
                data-testid={`context-owner-${owner.owner}`}
                data-active={ownerActive}
                title={`${owner.owner} (${owner.source})`}
                className="flex cursor-pointer list-none items-center gap-2 py-2.5 pr-3 pl-8 focus-visible:outline-2 focus-visible:outline-po-selected [&::-webkit-details-marker]:hidden"
              >
                <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-po-dim group-open/owner:rotate-90" />
                <span
                  className={`min-w-0 flex-1 truncate text-base font-semibold ${ownerActive ? 'text-po-hi' : 'text-po-dim'}`}
                >
                  {ownerLabel(owner.owner)}
                </span>
                {owner.source !== 'extension' ? <span className="text-sm text-po-dim">{owner.source}</span> : null}
                <Spend active={ownerActive} value={owner.tokens} idle={owner.inactiveTokens} className="text-po-dim" />
              </summary>
              <div className="mb-2 ml-9 border-l border-po-border pl-2">
                {items.map((item) => (
                  <Button
                    variant="ghost"
                    size="card"
                    key={`${item.itemKind}:${item.name}`}
                    data-testid={`context-row-${item.name}`}
                    data-active={item.active}
                    title={item.name}
                    onClick={() => onSelect({ itemKind: item.itemKind, name: item.name, owner: item.owner })}
                    className="flex-row items-center gap-2 rounded-md py-2 pr-3 pl-2"
                  >
                    <span
                      className={`shrink-0 rounded-md border px-1.5 text-sm text-po-dim first-letter:uppercase ${item.active ? 'border-po-border' : 'border-dashed border-po-border'}`}
                    >
                      {item.itemKind}
                    </span>
                    <span
                      className={`min-w-0 flex-1 truncate text-base ${item.active ? 'font-medium text-po-hi' : 'text-po-dim'}`}
                    >
                      {item.name}
                    </span>
                    {item.itemKind === 'tool' &&
                    Object.hasOwn(warnings, item.name) &&
                    (warnings[item.name]?.length ?? 0) > 0 ? (
                      <abbr
                        data-testid={`context-warning-${item.name}`}
                        aria-label={t('webDashboard.activity.hasWarnings', '{name} has warnings', { name: item.name })}
                        title={t('webDashboard.activity.warningsTitle', 'Warnings: open tool details for origins')}
                        className="shrink-0 text-sm font-semibold text-po-yellow no-underline"
                      >
                        !
                      </abbr>
                    ) : null}
                    <Spend active={item.active} value={item.tokens} idle={item.tokens} className="text-po-text" />
                  </Button>
                ))}
              </div>
            </details>
          );
        })
      )}
    </details>
  );
}
