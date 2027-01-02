import { useT } from '@agimon-ai/po-core/web';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  AgentAvatar,
  Badge,
  Button,
  Dot,
  Panel,
} from '@agimon-ai/po-web-components';

import {
  personSelection,
  reportingPath,
  selectsPerson,
  type ReportingPerson,
  type ReportingTree,
} from '../../lib/reportingTree';
import { ProgressLine, resultText } from './AssistantProgressView';
import type { OrgCanvasSelection } from './OrgChartCanvas';

export interface ReportingLinesProps {
  tree: ReportingTree;
  /** Sessions the surrounding page is about. The first one on the chart is marked until something is selected. */
  sessionIds?: readonly string[];
  imageFor?: (sessionId: string) => string | undefined;
  selection?: OrgCanvasSelection;
  onSelect: (selection: OrgCanvasSelection) => void;
  /** Last confirmed chart from a stale host: drawn dimmed and still selectable. */
  dimmed?: boolean;
}

const focusRing = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green';
const card =
  'flex h-18 w-full min-w-0 flex-row items-center justify-start gap-3 rounded-lg border px-3 text-left @2xl:w-52 @2xl:shrink-0';
/** The middle of a card inside its row, where the outline's branch meets it. */
const branchTop = 'top-10.5 @2xl:top-1/2';

/**
 * People and who they report to. Wide containers read left to right, one column per level, so a large team grows
 * downward instead of shrinking the chart. Narrow ones fold into an indented outline. It is a nested list, so a
 * screen reader hears the same hierarchy the lines draw.
 */
export function ReportingLines({
  tree,
  sessionIds = [],
  imageFor,
  selection,
  onSelect,
  dimmed = false,
}: ReportingLinesProps) {
  const t = useT();
  const selected = selectsPerson(selection);
  const path = reportingPath(
    tree.roots,
    selection === undefined ? ({ sessionId }) => sessionId !== undefined && sessionIds.includes(sessionId) : selected,
  );
  const current = path.at(-1);

  const stateText = (person: ReportingPerson): string =>
    [
      person.state === 'live'
        ? t('webDashboard.orgChart.canvas.live', 'Live')
        : person.state === 'dormant'
          ? t('webDashboard.orgChart.canvas.dormant', 'Dormant')
          : person.state === 'filled'
            ? t('webDashboard.orgChart.reporting.filled', 'Filled')
            : undefined,
      person.paused ? t('webDashboard.orgChart.reporting.paused', 'Line paused') : undefined,
      person.supervisorHidden
        ? t('webDashboard.orgChart.reporting.supervisorHidden', 'Supervisor not visible to you')
        : undefined,
      resultText(person.result, t),
    ]
      .filter(Boolean)
      .join(' · ');

  const face = (person: ReportingPerson) => {
    const vacant = person.state === 'vacant';
    const heading = vacant ? t('webDashboard.orgChart.reporting.vacant', 'Vacant') : (person.name ?? person.title);
    const detail = stateText(person);
    return (
      <>
        {vacant ? (
          <span aria-hidden className="size-10 shrink-0 rounded-full border border-dashed border-po-dim" />
        ) : (
          <AgentAvatar
            name={heading ?? ''}
            image={person.sessionId === undefined ? undefined : imageFor?.(person.sessionId)}
            dormant={person.state === 'dormant'}
            size="lg"
          />
        )}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-semibold text-po-hi">{heading}</span>
          {heading === person.title || person.title === undefined ? null : (
            <span className="truncate text-xs text-po-text" title={person.title}>
              {person.title}
            </span>
          )}
          <ProgressLine progress={person.progress} />
          {detail ? (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-po-dim" title={detail}>
              {person.state === 'live' ? <Dot tone="green" /> : null}
              <span className="truncate">{detail}</span>
            </span>
          ) : null}
        </span>
        {person.pendingReviewCount > 0 ? (
          <Badge tone="magenta" size="xs" className="shrink-0">
            {t('webDashboard.orgChart.canvas.reviewShort', 'Review')}
          </Badge>
        ) : null}
      </>
    );
  };

  const row = (person: ReportingPerson, index: number, siblings: number, root: boolean) => {
    const target = personSelection(person);
    const onPath = path.includes(person);
    const tone =
      person === current
        ? 'border-2 border-po-selected bg-po-tint-green'
        : onPath
          ? 'border-po-edge-green'
          : 'border-po-border';
    const surface =
      person.state === 'vacant' ? 'border-dashed bg-transparent' : person === current ? '' : 'bg-po-panel';
    const line = onPath ? 'border-po-selected' : 'border-po-dim';
    const first = index === 0;
    const last = index === siblings - 1;
    return (
      <li
        key={person.id}
        className={`relative py-1.5 @2xl:flex @2xl:items-center ${root ? '' : 'pl-6'}`}
        aria-current={person === current ? 'true' : undefined}
      >
        {root ? null : (
          <>
            {/* The trunk belongs to the supervisor, so it stays neutral unless this is the only report. */}
            <span
              aria-hidden
              className={`absolute left-0 border-l ${siblings === 1 ? line : 'border-po-dim'} ${
                last ? 'top-0 h-10.5' : 'inset-y-0'
              } ${
                siblings === 1
                  ? '@2xl:hidden'
                  : first
                    ? '@2xl:top-1/2 @2xl:bottom-0 @2xl:h-auto'
                    : last
                      ? '@2xl:h-1/2'
                      : ''
              }`}
            />
            <span
              aria-hidden
              data-line={person.paused ? 'paused' : 'active'}
              className={`absolute left-0 w-6 border-t ${branchTop} ${line} ${person.paused ? 'border-dashed' : ''}`}
            />
          </>
        )}
        {target === undefined ? (
          <div className={`${card} ${tone} ${surface}`}>{face(person)}</div>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="card"
            aria-pressed={selected(person)}
            className={`${card} ${tone} ${surface} transition-colors hover:border-po-edge-green motion-reduce:transition-none ${focusRing}`}
            onClick={() => onSelect(target)}
          >
            {face(person)}
          </Button>
        )}
        {person.reports.length > 0 ? (
          <>
            <span
              aria-hidden
              className={`hidden -mb-px w-4 shrink-0 border-t @2xl:block ${
                person.reports.some((report) => path.includes(report)) ? 'border-po-selected' : 'border-po-dim'
              }`}
            />
            <ul
              className="ml-6 @2xl:ml-0"
              aria-label={t('webDashboard.orgChart.reporting.reportsOf', 'Reports to {name}', {
                name: person.name ?? person.title ?? '',
              })}
            >
              {person.reports.map((report, at) => row(report, at, person.reports.length, false))}
            </ul>
          </>
        ) : null}
      </li>
    );
  };

  const unplacedText = (entry: ReportingTree['unplaced'][number]) =>
    [
      entry.coordinator,
      entry.placed || entry.coordinator || entry.assistants.length > 0
        ? undefined
        : t('webDashboard.orgChart.reporting.noAssistants', 'No assistants yet'),
      entry.assistants.length > 0 ? entry.assistants.map(({ name }) => name).join(', ') : undefined,
    ]
      .filter(Boolean)
      .join(', ');

  return (
    <Panel
      role="region"
      aria-label={t('webDashboard.orgChart.reporting.title', 'Reporting lines')}
      className="@container min-w-0 overflow-hidden"
    >
      <header className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 px-4 pt-4">
        <h2 className="text-base font-semibold text-po-hi">
          {t('webDashboard.orgChart.reporting.title', 'Reporting lines')}
        </h2>
        <span aria-hidden className="text-sm text-po-dim">
          ·
        </span>
        <p className="text-sm text-po-dim">
          {[
            tree.positions === 1
              ? t('webDashboard.orgChart.reporting.onePosition', '1 position')
              : t('webDashboard.orgChart.reporting.positions', '{count} positions', { count: tree.positions }),
            tree.vacant > 0
              ? t('webDashboard.orgChart.canvas.vacantCount', '{count} vacant', { count: tree.vacant })
              : undefined,
          ]
            .filter(Boolean)
            .join(', ')}
        </p>
      </header>
      <div className={`overflow-x-auto px-4 py-3 ${dimmed ? 'opacity-70' : ''}`}>
        <ul className="@2xl:w-max">{tree.roots.map((person, at) => row(person, at, tree.roots.length, true))}</ul>
      </div>
      {tree.unplaced.length > 0 ? (
        <Accordion type="single" collapsible className="border-t border-po-border-soft px-4">
          <AccordionItem value="unplaced">
            <AccordionTrigger className="min-h-11">
              <span className="flex flex-wrap items-baseline gap-x-3">
                <span className="text-sm font-semibold text-po-hi">
                  {t('webDashboard.orgChart.reporting.unplaced', 'Not on the chart')}
                </span>
                <span className="text-sm font-normal text-po-dim">
                  {tree.unplaced.length === 1
                    ? t('webDashboard.orgChart.reporting.oneUnplaced', '1 workspace')
                    : t('webDashboard.orgChart.reporting.unplacedCount', '{count} workspaces', {
                        count: tree.unplaced.length,
                      })}
                </span>
              </span>
            </AccordionTrigger>
            <AccordionContent>
              <ul className="grid gap-1 pb-3 @2xl:grid-cols-2">
                {tree.unplaced.map((entry) => (
                  <li key={entry.nodeId} className="min-w-0">
                    <Button
                      type="button"
                      variant="ghost"
                      size="card"
                      aria-pressed={selection?.nodeId === entry.nodeId && current === undefined}
                      className={`flex min-h-11 w-full min-w-0 flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-po-deep ${focusRing}`}
                      onClick={() =>
                        onSelect(
                          entry.placed && entry.assistants[0]
                            ? { nodeId: entry.nodeId, sessionId: entry.assistants[0].sessionId }
                            : { nodeId: entry.nodeId },
                        )
                      }
                    >
                      <span className="max-w-full truncate text-sm text-po-hi">
                        {entry.home ? t('webDashboard.orgChart.canvas.homeShort', 'Home') : entry.name}
                      </span>
                      <span className="max-w-full truncate text-xs text-po-dim">{unplacedText(entry)}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
    </Panel>
  );
}
