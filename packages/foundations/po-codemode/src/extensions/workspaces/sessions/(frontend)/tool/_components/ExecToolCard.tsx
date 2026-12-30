import { useT, t as translate } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps, ToolOutputDescriptor, ToolResultView } from '@agimon-ai/po-core/web';
import {
  Button,
  CodeBlock,
  LiveDuration,
  Markdown,
  markdownMediaReview,
  type MarkdownMediaReview,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  ToolPathLink,
  ViewableImage,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { scriptInspectorTab } from '../../_components/ScriptInspectorPanel';
import { ScriptStopButton } from '../../_components/ScriptStopButton';
import { activeRecentScripts, scriptStopUiState } from '../../_lib/backgroundScriptsFeed';
import { backgroundScripts, requestScriptStop } from '../../_lib/backgroundScriptsStore';
import {
  callArgsSummary,
  callErrorLine,
  execCalls,
  execCode,
  execErrorLine,
  execResultView,
  execState,
  execSummary,
  execToolName,
  readsAsDocument,
  returnSummary,
  runScriptToolName,
  type ExecCall,
  type ExecImage,
  type ExecNote,
  type ExecState,
} from '../_lib/execToolView';
import { ToolSection } from './ToolSection';

/** Draws another tool's own card for a nested call, or nothing when no package owns one. */
export type RenderNestedTool = NonNullable<ToolMessageRenderProps['renderTool']>;

export type ExecToolCardProps = ToolMessageRenderProps & { defaultExpanded?: boolean };

/** The tree's elbow: a short branch from the rail to the item it leads to. */
const BRANCH =
  'relative before:absolute before:top-[1.125rem] before:-left-2 before:w-1 before:border-t before:border-po-border-soft';

const SUMMARY =
  'flex min-h-6 cursor-pointer list-none items-center gap-x-2 gap-y-0.5 [&::-webkit-details-marker]:hidden';

const NOTE_INK: Readonly<Record<ExecNote['tone'], string>> = {
  accent: 'text-po-accent',
  info: 'text-po-dim',
  error: 'text-po-red',
};

/** The folding mark at the end of a summary; it turns when the section opens. */
function Chevron() {
  return (
    <span aria-hidden className="w-3 shrink-0 text-center text-po-dim transition-transform group-open:rotate-90">
      ›
    </span>
  );
}

/**
 * Pictures and documents stay on screen whether or not their section is open: they are the point of the call.
 * `review` is Author's annotate panel when Author is installed; without it the viewer only pans and zooms.
 */
function Visuals({
  text,
  images,
  label,
  review,
}: {
  text: string;
  images: readonly ExecImage[];
  label: string;
  review: MarkdownMediaReview | undefined;
}) {
  const t = useT();
  return (
    <>
      {readsAsDocument(text) ? (
        <div data-testid="tool-output-document" className="max-h-96 overflow-auto text-sm">
          <Markdown text={text} renderMediaReview={review} />
        </div>
      ) : null}
      {images.map((image, index) => (
        <ViewableImage
          key={`${image.mimeType}-${String(index)}`}
          src={`data:${image.mimeType};base64,${image.data}`}
          alt={t('codemode.ui.imageLabel', '{label} image {index}', { label, index: index + 1 })}
          renderReview={review}
          data-testid="tool-output-image"
          className="max-h-48 max-w-full rounded-md border border-po-border-soft"
        />
      ))}
    </>
  );
}

/** One call on the rail. It opens to its whole args and result; its pictures and documents show either way. */
function CallRow({
  call,
  review,
  suppressOutputs,
}: {
  call: ExecCall;
  review: MarkdownMediaReview | undefined;
  suppressOutputs?: boolean;
}) {
  const t = useT();
  const view = execResultView(call.result ?? null);
  const text = view.lines.join('\n');
  const printed = text !== '' && (!call.ok || !readsAsDocument(text));
  const opens = Object.keys(call.args).length > 0 || printed || call.error !== undefined;
  const head = (
    <>
      <span className="shrink-0 truncate font-mono font-semibold text-po-text max-sm:basis-full">{call.name}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-po-dim group-open:invisible">
        {callArgsSummary(call.args)}
      </span>
      <span aria-hidden className={`w-3 shrink-0 text-center ${call.ok ? 'text-po-green' : 'text-po-red'}`}>
        {call.ok ? '✓' : '✗'}
      </span>
      <span className="sr-only">
        {call.ok ? t('codemode.ui.completed', 'completed') : t('codemode.ui.failed', 'failed')}
      </span>
      <span className="w-16 shrink-0 text-right tabular-nums text-po-dim">
        {t('codemode.ui.durationMs', '{ms} ms', { ms: call.ms })}
      </span>
    </>
  );
  return (
    <div data-testid="exec-call" className="flex flex-col gap-2 py-1.5">
      {opens ? (
        <details className="group text-sm">
          <summary className={`${SUMMARY} flex-wrap`}>
            {head}
            <Chevron />
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            {Object.keys(call.args).length > 0 ? (
              <CodeBlock text={JSON.stringify(call.args, null, 2)} className="language-json" />
            ) : null}
            {printed ? (
              <pre
                data-testid="exec-call-output"
                className="max-h-72 overflow-auto font-mono text-sm break-words whitespace-pre-wrap text-po-text"
              >
                {text}
              </pre>
            ) : null}
            {call.error === undefined ? null : <p className="text-sm break-words text-po-red">{call.error}</p>}
          </div>
        </details>
      ) : (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">{head}</div>
      )}
      {/* Why a call failed is the first thing to know, so its first line shows folded too. */}
      {call.error === undefined ? null : (
        <p data-testid="exec-call-error" className="truncate text-sm text-po-red">
          {callErrorLine(call.error)}
        </p>
      )}
      {/* An outputs gallery lifts the pictures only; a printed document has no other place to be read. */}
      <Visuals
        text={call.ok ? text : ''}
        images={suppressOutputs ? [] : view.images}
        label={call.name}
        review={review}
      />
    </div>
  );
}

/** The script's outcome as the tree's last leaf: one line until opened, the whole text after; visuals always. */
function Returned({
  result,
  isError,
  stopped,
  review,
  suppressOutputs,
  onOpenLog,
}: {
  result: ExecToolCardProps['result'];
  isError: boolean;
  /** Stopped on purpose: a person's choice, not a failure, so it reads quiet, never red. */
  stopped: boolean;
  review: MarkdownMediaReview | undefined;
  suppressOutputs?: boolean;
  onOpenLog: ((path: string) => void) | undefined;
}) {
  const t = useT();
  const view = execResultView(result);
  const text = view.lines.join('\n');
  const label = stopped
    ? t('codemode.ui.stoppedLabel', 'Stopped')
    : isError
      ? t('codemode.ui.errorLabel', 'Error')
      : t('codemode.ui.returnedLabel', 'Returned');
  const ink = isError && !stopped ? 'text-po-red' : 'text-po-text';
  const log = view.log;
  return (
    <div data-testid={`tool-result-${execToolName}`} className="flex flex-col gap-2">
      {view.lines.length === 0 ? (
        <p className="text-sm text-po-dim">
          {isError
            ? t('codemode.ui.failedWithNoOutputLabel', 'Failed with no output.')
            : t('codemode.ui.returnedNothingLabel', 'Returned nothing.')}
        </p>
      ) : !isError && readsAsDocument(text) ? (
        <p className="text-sm font-semibold text-po-dim">{label}</p>
      ) : (
        <details className="group text-sm">
          <summary className={`${SUMMARY} text-po-dim hover:text-po-blue`}>
            <span className="shrink-0 font-semibold">{label}</span>
            <span className={`min-w-0 flex-1 truncate font-mono group-open:hidden ${ink}`}>
              {isError ? execErrorLine(result) : returnSummary(text)}
            </span>
            <Chevron />
          </summary>
          <pre
            data-testid="tool-output"
            className={`mt-1 max-h-72 overflow-auto font-mono text-sm break-words whitespace-pre-wrap ${ink}`}
          >
            {text}
          </pre>
        </details>
      )}
      {log === undefined ? null : (
        <p className="flex min-w-0 items-center gap-2 text-sm text-po-dim">
          <span className="shrink-0">{t('codemode.ui.fullLogLabel', 'Full log')}</span>
          <ToolPathLink
            path={log}
            data-testid="exec-log-path"
            className="min-w-0 truncate"
            {...(onOpenLog === undefined ? {} : { onOpen: () => onOpenLog(log) })}
          />
        </p>
      )}
      <Visuals
        text={isError ? '' : text}
        images={suppressOutputs ? [] : view.images}
        label={t('codemode.ui.scriptLabel', 'Script')}
        review={review}
      />
    </div>
  );
}

/** A call that went to the background: where the script is now, in place of a return it does not have yet. */
function Detached({
  detached,
  onOpenInspector,
}: {
  detached: NonNullable<ExecState['detached']>;
  onOpenInspector?: () => void;
}) {
  const t = useT();
  const script = detached.script;
  const recent = detached.recent;
  const note =
    script !== undefined
      ? script.status === 'reporting'
        ? t('codemode.ui.wrappingUpNote', 'Finished in the background, wrapping up.')
        : t('codemode.ui.runningInBackgroundNote', 'Running in the background.')
      : recent !== undefined
        ? recent.outcome === 'completed'
          ? t('codemode.ui.completedInBackgroundNote', 'Completed in the background.')
          : recent.outcome === 'stopped'
            ? t('codemode.ui.stoppedInBackgroundNote', 'Stopped in the background.')
            : recent.outcome === 'timed-out'
              ? t('codemode.ui.timedOutInBackgroundNote', 'Timed out in the background.')
              : recent.outcome === 'approval-pending'
                ? t('codemode.ui.approvalPendingInBackgroundNote', 'Waiting on approval in the background.')
                : recent.outcome === 'review-failed'
                  ? t('codemode.ui.reviewFailedInBackgroundNote', 'Failed review in the background.')
                  : recent.outcome === 'blocked'
                    ? t('codemode.ui.blockedInBackgroundNote', 'Blocked in the background.')
                    : t('codemode.ui.failedInBackgroundNote', 'Failed in the background.')
        : t('codemode.ui.movedToBackgroundNote', 'Moved to the background.');
  return (
    <div
      data-testid="exec-detached"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-po-dim"
    >
      <span>{note}</span>
      {script?.status === 'running' ? (
        <LiveDuration label={t('codemode.ui.up', 'up')} since={Date.parse(script.startedAt)} className="tabular-nums" />
      ) : null}
      {recent === undefined ? (
        <span>{t('codemode.ui.resultArrivesLater', 'Its result comes as a separate message.')}</span>
      ) : null}
      {onOpenInspector === undefined ? null : (
        <Button
          variant="outline"
          size="xs"
          data-testid="exec-open-inspector"
          onClick={onOpenInspector}
          className="shrink-0"
        >
          {t('codemode.ui.openInspectorLabel', 'Open inspector')}
        </Button>
      )}
    </div>
  );
}

/**
 * The exec tool's timeline item. The calls the script made hang under it as a
 * tree, each as the owning tool's own card when one exists, with the outcome
 * as the last leaf: what it returned, or where a background script is now.
 * Notes on blocked calls and approvals stay visible. Opening the item shows
 * the script itself, below the outcome.
 */
export function ExecToolCard(props: ExecToolCardProps) {
  const t = useT();
  const {
    args,
    result,
    running,
    isError,
    defaultExpanded = false,
    renderTool,
    suppressOutputs,
    sessionId,
    canInteract: rawCanInteract,
    toolName: rawToolName,
    sendSessionFrame,
    fileTabFor,
    openTransientTab,
  } = props;
  const canInteract = rawCanInteract === true;
  // exec and run_script share this card; each keeps its own name and test ids.
  const toolName = rawToolName === runScriptToolName ? runScriptToolName : execToolName;
  const review = markdownMediaReview(props);
  const session = useStore(backgroundScripts.store, (state) => backgroundScripts.select(state, sessionId));
  const recent = activeRecentScripts(session);
  const code = execCode(args);
  const summary = execSummary(args, t);
  const saved = execResultView(result).saved;
  const calls = execCalls(result?.details);
  const failed = calls.filter((call) => !call.ok).length;
  const settled = !running || result !== null;
  const state = execState(result, { running, isError, scripts: session.scripts, recent }, t);
  const detached = state.detached;
  const stoppable = sessionId !== null && canInteract && detached?.script?.status === 'running';
  const stopState = detached?.script ? scriptStopUiState(session, detached.script) : 'idle';
  const inspectable =
    sessionId !== null && (detached?.script?.inspectable === true || detached?.recent?.inspectable === true);
  const openInspector =
    inspectable && detached !== undefined
      ? () => openTransientTab(scriptInspectorTab({ id: detached.id, label: code || summary }))
      : undefined;
  const openLog = (path: string): void => {
    const tab = fileTabFor(path);
    if (tab !== undefined) openTransientTab(tab);
  };
  return (
    <MessageItem tone={state.tone} expandable={code !== '' || saved !== undefined} defaultExpanded={defaultExpanded}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName} {...(state.badge === undefined ? {} : { badge: state.badge })}>
            <span data-testid={`tool-call-${toolName}`} className="min-w-0 flex-1 truncate text-po-text">
              {summary}
            </span>
            {calls.length > 0 ? (
              <span className="shrink-0 text-sm text-po-dim">
                {calls.length === 1
                  ? t('codemode.ui.callCountOne', '{count} call', { count: calls.length })
                  : t('codemode.ui.callCount', '{count} calls', { count: calls.length })}
                {failed > 0 ? (
                  <span className="text-po-red">
                    {t('codemode.ui.failedCount', ', {count} failed', { count: failed })}
                  </span>
                ) : null}
              </span>
            ) : null}
            {stoppable && detached !== undefined ? (
              <ScriptStopButton
                name={summary}
                stopping={stopState === 'stopping'}
                retry={stopState === 'retry'}
                data-testid="exec-stop"
                onStop={() => requestScriptStop(sendSessionFrame, sessionId, detached.id)}
              />
            ) : null}
          </MessageItemHeader>
          {settled ? (
            <ol
              aria-label={t('codemode.ui.scriptCallsLabel', 'Script calls')}
              className="mx-4 mb-3 flex flex-col gap-2 border-l border-po-border-soft pl-2"
            >
              {calls.map((call, index) => {
                const card =
                  call.tool === undefined || renderTool === undefined
                    ? null
                    : renderTool({
                        toolName: call.tool,
                        args: call.args,
                        result: call.result ?? null,
                        isError: !call.ok,
                      });
                // ponytail: another tool's card folds as it likes, so its pictures are repeated under it and
                // may show twice while it is open; drop this once cards keep pictures visible when folded.
                return (
                  <li key={`${String(index)}-${call.name}`} className={`${BRANCH} flex flex-col gap-2`}>
                    {card === null ? (
                      <CallRow call={call} review={review} suppressOutputs={suppressOutputs} />
                    ) : (
                      <>
                        {card}
                        {!suppressOutputs ? (
                          <Visuals
                            text=""
                            images={execResultView(call.result ?? null).images}
                            label={call.name}
                            review={review}
                          />
                        ) : null}
                      </>
                    )}
                  </li>
                );
              })}
              {state.notes.map((note) => (
                <li key={note.text} data-testid="exec-note" className={`${BRANCH} text-sm ${NOTE_INK[note.tone]}`}>
                  {note.text}
                </li>
              ))}
              {/* A running script streams its finished calls; it has returned nothing yet. */}
              {running ? null : (
                <li className={BRANCH}>
                  {detached === undefined ? (
                    <Returned
                      result={result}
                      isError={isError}
                      stopped={state.stopped === true}
                      review={review}
                      suppressOutputs={suppressOutputs}
                      onOpenLog={openLog}
                    />
                  ) : (
                    <Detached
                      detached={detached}
                      {...(openInspector === undefined ? {} : { onOpenInspector: openInspector })}
                    />
                  )}
                </li>
              )}
            </ol>
          ) : null}
          {/* The outcome leads; the script that produced it is one toggle away. */}
          {expanded ? (
            <MessageItemBody className="flex flex-col gap-2">
              {code === '' ? null : (
                <ToolSection label={t('codemode.ui.codeLabel', 'Code')}>
                  <CodeBlock text={code} className="language-ts" />
                </ToolSection>
              )}
              {saved === undefined ? null : (
                <p className="flex min-w-0 items-center gap-2 text-sm text-po-dim" data-testid="exec-saved">
                  <span className="shrink-0">{t('codemode.ui.savedAs', 'Saved as {id}', { id: saved.id })}</span>
                  <ToolPathLink
                    path={saved.path}
                    data-testid="exec-saved-path"
                    className="min-w-0 truncate"
                    onOpen={() => openLog(saved.path)}
                  />
                </p>
              )}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

/** Exec's pictures and its nested tools' own outputs, such as MCP Apps. Printed text stays in the activity details. */
export function execToolOutputs(props: ToolMessageRenderProps): readonly ToolOutputDescriptor[] {
  const t = translate;
  const review = markdownMediaReview(props);
  const outputs: ToolOutputDescriptor[] = [];
  const calls = execCalls(props.result?.details);
  const collect = (result: ToolResultView | null, id: string, title: string): void => {
    (result?.content ?? []).forEach((block, index) => {
      if (block === null || typeof block !== 'object' || !('type' in block) || block.type !== 'image') return;
      outputs.push({
        id: `${id}:image:${String(index)}`,
        title: t('codemode.ui.imageLabel', '{label} image {index}', { label: title, index: index + 1 }),
        content: (
          <Visuals
            text=""
            images={execResultView({ content: [block], details: null }).images}
            label={title}
            review={review}
          />
        ),
      });
    });
  };
  calls.forEach((call, index) => {
    // A call another tool owns, such as an MCP App, is collected by that tool, as its card is drawn by it.
    const owned =
      call.tool === undefined
        ? []
        : (props.toolOutputs?.({
            toolName: call.tool,
            args: call.args,
            result: call.result ?? null,
            isError: !call.ok,
          }) ?? []);
    if (owned.length === 0) collect(call.result ?? null, `call:${String(index)}`, call.name);
    else for (const output of owned) outputs.push({ ...output, id: `call:${String(index)}:${output.id}` });
  });
  collect(props.result, 'returned', t('codemode.ui.scriptLabel', 'Script'));
  return outputs;
}
