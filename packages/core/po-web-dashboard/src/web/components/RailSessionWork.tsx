import {
  railWorkState,
  useT,
  type RailWork,
  type RailWorkEntry,
  type RailWorkState,
  type WebTemplateRailSession,
} from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  cn,
  ForkIcon,
  LiveDuration,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';
import { useCallback, type ReactNode } from 'react';

import { useDashboardState } from '../stores/dashboardStateStore';

type Work = RailWork<WebTemplateRailSession>;
type Entry = RailWorkEntry<WebTemplateRailSession>;

/** Sessions whose workflows and sub sessions the person opened, shared by every view of the rail. */
const OPEN_KEY = 'rail/workflow-steps-expanded';

/** What the person opened. Nothing else opens or closes a list, so a closed one stays closed while work runs. */
export function useRailWorkOpen(): { isOpen: (id: string) => boolean; toggle: (id: string) => void } {
  const [open, setOpen] = useDashboardState<readonly string[]>(OPEN_KEY, []);
  const toggle = useCallback(
    (id: string) => setOpen((ids) => (ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id])),
    [setOpen],
  );
  return { isOpen: (id) => open.includes(id), toggle };
}

const TONE: Record<RailWorkState, string> = {
  waiting: 'text-po-magenta',
  failed: 'text-po-red',
  running: 'text-po-green',
  paused: 'text-po-blue',
  quiet: 'text-po-dim',
};

function useWorkCopy() {
  const t = useT();
  return {
    counts: ({ workflows, subSessions }: Work): string =>
      [
        workflows === 0
          ? ''
          : workflows === 1
            ? t('webDashboard.work.workflowOne', '1 workflow')
            : t('webDashboard.work.workflowMany', '{count} workflows', { count: workflows }),
        subSessions === 0
          ? ''
          : subSessions === 1
            ? t('webDashboard.work.subSessionOne', '1 sub session')
            : t('webDashboard.work.subSessionMany', '{count} sub sessions', { count: subSessions }),
      ]
        .filter(Boolean)
        .join(' · '),
    states: ({ waiting, failed, running }: Work): { state: RailWorkState; label: string }[] => [
      ...(waiting > 0
        ? [{ state: 'waiting' as const, label: t('webDashboard.work.waiting', '{count} waiting', { count: waiting }) }]
        : []),
      ...(failed > 0
        ? [{ state: 'failed' as const, label: t('webDashboard.work.failed', '{count} failed', { count: failed }) }]
        : []),
      ...(running > 0
        ? [{ state: 'running' as const, label: t('webDashboard.work.running', '{count} running', { count: running }) }]
        : []),
    ],
  };
}

function WorkStatus({ session }: { session: WebTemplateRailSession }) {
  const t = useT();
  const state = railWorkState(session);
  // The card's own menu takes this spot on hover, as it does over a session's age.
  const className = cn(
    'inline-block max-w-2/5 shrink-0 truncate text-sm font-normal transition-opacity first-letter:uppercase group-focus-within:opacity-0 group-hover:opacity-0 motion-reduce:transition-none pointer-coarse:opacity-100!',
    state === 'quiet' && session.clock ? 'text-po-yellow' : TONE[state],
  );
  const words: Partial<Record<RailWorkState, string>> = {
    waiting: t('webDashboard.work.waitingForYou', 'Waiting for you'),
    failed: t('webDashboard.work.stateFailed', 'Failed'),
    paused: t('webDashboard.work.statePaused', 'Paused'),
    running: t('webDashboard.work.stateRunning', 'Running'),
  };
  const word = words[state];
  if (session.clock && (state === 'running' || state === 'quiet'))
    return <LiveDuration className={className} label={word ?? session.clock.label} since={session.clock.since} />;
  return (
    <span className={className} title={word ? undefined : session.status}>
      {word ?? session.status}
    </span>
  );
}

/** One line of the list; the template's own card wraps it, so it keeps its menu, focus ring and hover. */
function WorkLine({ entry }: { entry: Entry }) {
  const t = useT();
  const workflow = entry.kind === 'workflow';
  const Icon = workflow ? WorkflowIcon : ForkIcon;
  // A workflow that runs commands has no step session, so its own status line says where it is.
  const detail =
    entry.current ??
    (workflow && entry.children.length === 0 && entry.state !== 'quiet' ? entry.session.status : undefined);
  return (
    <span className="flex w-full min-w-0 items-start gap-2.5 pointer-coarse:pr-9">
      <Icon
        aria-label={
          workflow ? t('webDashboard.work.workflow', 'Workflow') : t('webDashboard.work.subSession', 'Sub session')
        }
        className={cn('mt-0.5 size-4 shrink-0', entry.state === 'running' ? 'text-po-green' : 'text-po-dim')}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-3">
          <span
            title={entry.name}
            className={cn('min-w-0 flex-1 truncate text-base text-po-hi', workflow ? 'font-medium' : 'font-normal')}
          >
            {entry.name || t('webDashboard.work.untitled', 'Untitled')}
          </span>
          <WorkStatus session={entry.status} />
        </span>
        {detail ? (
          <span title={detail} className="truncate text-sm font-normal text-po-dim">
            {detail}
          </span>
        ) : null}
      </span>
    </span>
  );
}

/**
 * The workflows and sub sessions of one session: a single toggle that counts them, then one flat list.
 * Only the toggle folds. A workflow's spawned jobs are always drawn under it, joined by a connector.
 */
export function RailSessionWork({
  session,
  work,
  open,
  onToggle,
  onOpen,
  renderRow,
  className,
  toggleClassName,
  listClassName,
}: {
  session: WebTemplateRailSession;
  work: Work | undefined;
  open: boolean;
  onToggle: (id: string) => void;
  /** Opens the launcher of a run that has no session of its own. */
  onOpen: (id: string) => void;
  /** Wraps a line in the template's own row, which opens `target` and offers its actions. */
  renderRow: (target: WebTemplateRailSession, line: ReactNode) => ReactNode;
  className?: string;
  toggleClassName?: string;
  listClassName?: string;
}) {
  const t = useT();
  const copy = useWorkCopy();
  if (work === undefined || work.entries.length === 0) return null;
  const counts = copy.counts(work);
  const states = open ? [] : copy.states(work);
  const summary = [counts, ...states.map(({ label }) => label)].join(' · ');
  const name = session.identity?.name || session.name || t('webDashboard.work.untitled', 'Untitled');
  const listId = `session-work-${session.id}`;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div data-testid={`session-work-${session.id}`} className={cn('flex min-w-0 flex-col', className)}>
      <Button
        variant="ghost"
        size="card"
        data-active={work.active && !open}
        data-testid={`session-work-toggle-${session.id}`}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={
          open
            ? t('webDashboard.work.hide', '{summary}, hide work of {name}', { summary, name })
            : t('webDashboard.work.show', '{summary}, show work of {name}', { summary, name })
        }
        onClick={() => onToggle(session.id)}
        onKeyDown={(event) => {
          if (event.key !== (open ? 'ArrowLeft' : 'ArrowRight')) return;
          event.preventDefault();
          onToggle(session.id);
        }}
        className={cn(
          'min-h-8 flex-row items-center gap-2 rounded-lg px-2 py-1 text-sm font-normal hover:bg-po-panel/50 hover:text-po-hi pointer-coarse:min-h-11',
          // A closed list still says the open session is inside it.
          work.active && !open ? 'font-medium text-po-hi' : 'text-po-dim',
          toggleClassName,
        )}
      >
        <Chevron aria-hidden className="size-4 shrink-0" />
        <span className="min-w-0 truncate">
          {counts}
          {states.map(({ state, label }) => (
            <span key={state}>
              {' · '}
              <span className={TONE[state]}>{label}</span>
            </span>
          ))}
        </span>
      </Button>
      {open ? (
        <ul id={listId} className={cn('flex min-w-0 flex-col', listClassName)}>
          {work.entries.map((entry) => (
            <li key={entry.key} data-testid={`session-work-entry-${entry.key}`} className={cn(entry.within && 'pl-5')}>
              {entry.run ? (
                <Button
                  variant="ghost"
                  size="card"
                  data-testid={`session-work-run-${entry.key}`}
                  onClick={() => onOpen(entry.session.id)}
                  className="w-full flex-row items-start rounded-lg px-2 py-1.5 hover:bg-po-panel/50"
                >
                  <WorkLine entry={entry} />
                </Button>
              ) : (
                renderRow(entry.session, <WorkLine entry={entry} />)
              )}
              {entry.children.length > 0 ? (
                <ul className="flex flex-col pl-4">
                  {entry.children.map((child, index) => (
                    <li key={child.key} className="relative pl-5">
                      <span
                        aria-hidden
                        className="absolute top-0 left-0 h-1/2 w-3.5 border-b border-l border-po-border"
                      />
                      {index < entry.children.length - 1 ? (
                        <span aria-hidden className="absolute inset-y-0 left-0 border-l border-po-border" />
                      ) : null}
                      {renderRow(
                        child.session,
                        <span className="flex w-full min-w-0 items-baseline gap-3 pointer-coarse:pr-9">
                          <span title={child.name} className="min-w-0 flex-1 truncate text-sm font-normal text-po-text">
                            {child.name}
                          </span>
                          <WorkStatus session={child.session} />
                        </span>,
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
