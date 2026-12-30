import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { Badge, MessageItemBody, MessageItemStatus } from '@agimon-ai/po-web-components';

import {
  COMPUTER_ELEMENTS_PREVIEW,
  COMPUTER_LOGS_PREVIEW,
  COMPUTER_TOOL_COLLAPSED_LINES,
  type ComputerElementView,
  type ComputerFailureView,
  type ComputerObservationView,
  type ComputerResultView,
  type ComputerRunView,
  computerResultHidden,
  computerResultView,
} from '../_lib/computerToolView';

/** The parsed result, or none before the tool answers. */
export function computerResult(props: ToolMessageRenderProps): ComputerResultView | undefined {
  return props.result === null ? undefined : computerResultView(props.result.content);
}

/** Whether the card has rows to reveal: the header offers expand only then, and never on a failure. */
export function computerResultExpandable(props: ToolMessageRenderProps): boolean {
  const view = computerResult(props);
  return !props.isError && view !== undefined && computerResultHidden(view) > 0;
}

/**
 * The body the three computer tool cards share on web, laid out from the same
 * parsed view as the native body (ComputerResultBody.native.tsx): the window and
 * its elements, a script's figures, fields and logs, an action's outcome. A
 * preview shows while collapsed. A failure shows only its reason in red, with a
 * quiet note of any actions that already ran; the header already says it failed.
 */
export function ComputerResultBody({ props, expanded }: { props: ToolMessageRenderProps; expanded: boolean }) {
  const t = useT();
  const { toolName, output, running, isError } = props;
  const view = computerResult(props);
  const testID = `tool-result-${toolName}`;
  if (isError) {
    const failure: ComputerFailureView =
      view?.kind === 'failure'
        ? view.failure
        : {
            reason: view?.kind === 'text' ? view.lines.join('\n') : output.trim(),
            outcomeUncertain: false,
          };
    return failure.reason.length === 0 ? null : (
      <MessageItemBody data-testid={testID}>
        <FailureBlock failure={failure} />
      </MessageItemBody>
    );
  }
  if (view === undefined) {
    return running ? (
      <MessageItemBody data-testid={testID}>
        <MessageItemStatus tone="running">{t('computerUse.ui.running', 'running')}</MessageItemStatus>
      </MessageItemBody>
    ) : null;
  }
  if (view.kind === 'text' && view.lines.length === 0) return null;
  return (
    <MessageItemBody data-testid={testID} className="flex flex-col gap-2">
      {view.kind === 'observation' ? <ObservationBlock observation={view.observation} expanded={expanded} /> : null}
      {view.kind === 'run' ? <RunBlock run={view.run} expanded={expanded} /> : null}
      {view.kind === 'applied' ? (
        <span className="text-po-text">{t('computerUse.ui.actionCompleted', 'Action completed.')}</span>
      ) : null}
      {view.kind === 'launched' ? (
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 shrink truncate font-semibold text-po-text">
            {t('computerUse.ui.opened', 'Opened')} {view.applicationName}
          </span>
          <span className="min-w-0 truncate font-mono text-sm text-po-faint">{view.bundleId}</span>
        </div>
      ) : null}
      {view.kind === 'text' ? <TextLines lines={view.lines} expanded={expanded} /> : null}
      {running ? <MessageItemStatus tone="running">{t('computerUse.ui.running', 'running')}</MessageItemStatus> : null}
    </MessageItemBody>
  );
}

function FailureBlock({ failure }: { failure: ComputerFailureView }) {
  const t = useT();
  const done = failure.completedActions;
  const note = [
    done === undefined
      ? ''
      : done === 1
        ? t('computerUse.ui.actionsRanOne', '{count} action already ran', { count: done })
        : t('computerUse.ui.actionsRan', '{count} actions already ran', { count: done }),
    failure.outcomeUncertain ? t('computerUse.ui.theLastOutcomeIsUncertain', 'the last outcome is uncertain') : '',
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-1">
      <span className="whitespace-pre-wrap break-words text-po-red">{failure.reason}</span>
      {note.length > 0 ? <span className="text-sm text-po-faint">{note.join(', ')}.</span> : null}
    </div>
  );
}

function WindowLine({ observation, lead }: { observation: ComputerObservationView; lead?: string }) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="min-w-0 shrink truncate font-semibold text-po-text">
        {lead === undefined ? '' : `${lead} `}
        {observation.applicationName}
      </span>
      {observation.windowTitle.length > 0 ? (
        <span className="min-w-0 truncate text-po-dim">{observation.windowTitle}</span>
      ) : null}
    </div>
  );
}

function ElementRow({ element }: { element: ComputerElementView }) {
  const t = useT();
  // A secure field's role already says so (`secure text field`); the flag is named only when it does not.
  const secure = element.secure && !element.role.includes('secure');
  const traits = [
    element.role,
    element.enabled ? '' : t('computerUse.ui.disabled', 'disabled'),
    secure ? t('computerUse.ui.secure', 'secure') : '',
  ].filter(Boolean);
  return (
    <li className="contents">
      <span className={`min-w-0 truncate ${element.enabled ? 'text-po-text' : 'text-po-faint'}`}>
        {element.label.length > 0 ? element.label : element.role}
      </span>
      <span className="truncate text-sm text-po-faint">{traits.join(' · ')}</span>
      <span className="text-right font-mono text-sm text-po-faint">{element.ref}</span>
    </li>
  );
}

function ObservationBlock({ observation, expanded }: { observation: ComputerObservationView; expanded: boolean }) {
  const t = useT();
  const { elements } = observation;
  const shown = expanded ? elements : elements.slice(0, COMPUTER_ELEMENTS_PREVIEW);
  const hidden = elements.length - shown.length;
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
        <WindowLine observation={observation} />
        <div className="flex flex-wrap gap-1.5">
          <Badge size="xs">
            {elements.length === 1
              ? t('computerUse.ui.elementCountOne', '{count} element', { count: elements.length })
              : t('computerUse.ui.elementCount', '{count} elements', { count: elements.length })}
          </Badge>
          {observation.truncated ? (
            <Badge size="xs" tone="yellow">
              {observation.nextOffset === undefined
                ? t('computerUse.ui.moreNotShown', 'more not shown')
                : t('computerUse.ui.moreFromOffset', 'more from offset {offset}', { offset: observation.nextOffset })}
            </Badge>
          ) : null}
        </div>
      </div>
      {shown.length > 0 ? (
        <ul
          aria-label={t('computerUse.ui.elements', 'Elements')}
          className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto] items-baseline gap-x-4 gap-y-1"
        >
          {shown.map((element) => (
            <ElementRow key={element.ref} element={element} />
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreElementsOne', '{count} more element', { count: hidden })
            : t('computerUse.ui.moreElements', '{count} more elements', { count: hidden })}
        </MessageItemStatus>
      ) : null}
      {observation.screenshotArtifact === undefined ? null : (
        <span className="break-all text-sm text-po-faint">
          {t('computerUse.ui.screenshotSaved', 'Screenshot saved to {path}', { path: observation.screenshotArtifact })}
        </span>
      )}
    </>
  );
}

function RunBlock({ run, expanded }: { run: ComputerRunView; expanded: boolean }) {
  const t = useT();
  const figures = [
    run.actions === undefined
      ? ''
      : run.actions === 1
        ? t('computerUse.ui.actionCountOne', '{count} action', { count: run.actions })
        : t('computerUse.ui.actionCount', '{count} actions', { count: run.actions }),
    run.observations === undefined
      ? ''
      : run.observations === 1
        ? t('computerUse.ui.observationCountOne', '{count} observation', { count: run.observations })
        : t('computerUse.ui.observationCount', '{count} observations', { count: run.observations }),
    run.duration ?? '',
  ].filter(Boolean);
  const logs = expanded ? run.logs : run.logs.slice(0, COMPUTER_LOGS_PREVIEW);
  const hidden = run.logs.length - logs.length;
  return (
    <>
      {figures.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {figures.map((figure) => (
            <Badge key={figure} size="xs">
              {figure}
            </Badge>
          ))}
        </div>
      ) : null}
      {run.fields.length > 0 ? (
        <dl
          aria-label={t('computerUse.ui.result', 'Result')}
          className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1"
        >
          {run.fields.map((field) => (
            <div key={field.key} className="contents">
              <dt className="max-w-48 truncate text-sm text-po-faint">{field.key}</dt>
              <dd className="min-w-0 truncate text-po-text">{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {logs.length > 0 ? (
        <ul aria-label={t('computerUse.ui.logs', 'Logs')} className="flex flex-col gap-0.5">
          {logs.map((line, index) => (
            <li key={`${String(index)}-${line}`} className="min-w-0 truncate font-mono text-sm text-po-dim">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreLogLinesOne', '{count} more log line', { count: hidden })
            : t('computerUse.ui.moreLogLines', '{count} more log lines', { count: hidden })}
        </MessageItemStatus>
      ) : null}
      {run.observation === undefined ? null : (
        <WindowLine observation={run.observation} lead={t('computerUse.ui.endedOn', 'Ended on')} />
      )}
    </>
  );
}

function TextLines({ lines, expanded }: { lines: readonly string[]; expanded: boolean }) {
  const t = useT();
  const shown = expanded ? lines : lines.slice(0, COMPUTER_TOOL_COLLAPSED_LINES);
  const hidden = lines.length - shown.length;
  return (
    <>
      <div className="flex flex-col gap-0.5">
        {shown.map((line, index) => (
          <span key={`${String(index)}-${line}`} className="whitespace-pre-wrap break-words text-po-dim">
            {line}
          </span>
        ))}
      </div>
      {hidden > 0 ? (
        <MessageItemStatus expands>
          {hidden === 1
            ? t('computerUse.ui.moreLinesOne', '{count} more line', { count: hidden })
            : t('computerUse.ui.moreLines', '{count} more lines', { count: hidden })}
        </MessageItemStatus>
      ) : null}
    </>
  );
}
