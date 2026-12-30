import { useT } from '@agimon-ai/po-core/web';
import { CodeBlock, Dot, ToolPathLink } from '@agimon-ai/po-web-components';

import type {
  InspectApprovalView,
  InspectFailureView,
  InspectRecordedCall,
  InspectRejectionView,
} from '../../../../../types/backgroundScripts';
import { callArgsSummary, callErrorLine } from '../tool/_lib/execToolView';

const SUMMARY_CLASS =
  'flex min-h-6 cursor-pointer list-none items-center gap-x-2 gap-y-0.5 [&::-webkit-details-marker]:hidden';

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Recorded namespace calls list shared by the background script inspector. */
export function ExecInspectCallsSection({
  calls,
  totalCalls,
  omittedCallsCount,
  callsTruncated,
}: {
  calls: readonly InspectRecordedCall[];
  totalCalls: number;
  omittedCallsCount: number;
  callsTruncated: boolean;
}) {
  const t = useT();
  const hiddenCount = Math.max(omittedCallsCount, Math.max(0, totalCalls - calls.length));
  return (
    <section data-testid="script-inspector-calls" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          {t('codemode.ui.callsHeading', 'Calls ({count})', { count: totalCalls })}
        </span>
        {callsTruncated || hiddenCount > 0 ? (
          <span data-testid="script-inspector-calls-truncated" className="text-xs text-po-dim">
            {t('codemode.ui.callsTruncatedHint', 'Showing {shown} of {total} ({omitted} omitted)', {
              shown: calls.length,
              total: totalCalls,
              omitted: hiddenCount,
            })}
          </span>
        ) : null}
      </div>
      {calls.length === 0 ? (
        <p className="text-sm text-po-dim">{t('codemode.ui.noCallsRecordedYet', 'No namespace calls recorded yet.')}</p>
      ) : (
        <div className="divide-y divide-po-border-soft rounded-md border border-po-border-soft bg-po-panel">
          {calls.map((call, index) => {
            const args = asRecord(call.args);
            const hasArgs = Object.keys(args).length > 0;
            const hasOutput = typeof call.resultText === 'string' && call.resultText !== '';
            const opens = hasArgs || hasOutput || call.error !== undefined;
            const head = (
              <>
                <Dot tone={call.ok ? 'green' : 'red'} size="xs" />
                <span className="shrink-0 truncate font-mono text-sm font-semibold text-po-hi">{call.name}</span>
                {hasArgs ? (
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-po-dim">{callArgsSummary(args)}</span>
                ) : (
                  <span className="flex-1" />
                )}
                <span className="shrink-0 tabular-nums text-xs text-po-dim">
                  {t('codemode.ui.durationMs', '{ms} ms', { ms: call.ms })}
                </span>
              </>
            );
            return (
              <div key={`${String(index)}-${call.name}`} data-testid="script-inspector-call" className="px-3 py-2">
                {opens ? (
                  <details className="group">
                    <summary className={SUMMARY_CLASS}>{head}</summary>
                    <div className="mt-2 flex flex-col gap-2 pl-3">
                      {hasArgs ? <CodeBlock text={JSON.stringify(args, null, 2)} className="language-json" /> : null}
                      {hasOutput ? (
                        <pre className="max-h-56 overflow-auto rounded bg-po-deep p-2 font-mono text-xs break-words whitespace-pre-wrap text-po-text">
                          {call.resultText}
                        </pre>
                      ) : null}
                      {call.resultTruncated ? (
                        <p className="text-xs text-po-dim">
                          {t('codemode.ui.callOutputTruncated', 'Call output trimmed to fit the inspector budget.')}
                        </p>
                      ) : null}
                      {call.imageCount && call.imageCount > 0 ? (
                        <p className="text-xs text-po-dim">
                          {t('codemode.ui.callImagesOmitted', '{count} image(s) omitted; view in transcript.', {
                            count: call.imageCount,
                          })}
                        </p>
                      ) : null}
                      {call.error ? <p className="text-xs break-words text-po-red">{call.error}</p> : null}
                    </div>
                  </details>
                ) : (
                  <div className="flex min-h-6 items-center gap-2">{head}</div>
                )}
                {call.error ? (
                  <p className="mt-0.5 truncate pl-3 text-xs text-po-red">{callErrorLine(call.error)}</p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** Approvals, policy rejections, and failure details for a background script. */
export function ExecInspectNotesSection({
  approvals,
  omittedApprovalsCount,
  rejections,
  omittedRejectionsCount,
  failure,
}: {
  approvals?: readonly InspectApprovalView[];
  omittedApprovalsCount?: number;
  rejections?: readonly InspectRejectionView[];
  omittedRejectionsCount?: number;
  failure?: InspectFailureView;
}) {
  const t = useT();
  const hasApprovals = (approvals?.length ?? 0) > 0 || (omittedApprovalsCount ?? 0) > 0;
  const hasRejections = (rejections?.length ?? 0) > 0 || (omittedRejectionsCount ?? 0) > 0;
  if (!hasApprovals && !hasRejections && failure === undefined) return null;

  return (
    <section
      data-testid="script-inspector-notes"
      className="flex flex-col gap-1.5 rounded-md border border-po-border-soft bg-po-panel px-3 py-2.5 text-sm"
    >
      {approvals?.map((entry) => (
        <p key={entry.approvalId} className="text-po-accent">
          {t('codemode.ui.inspectorApprovalNote', 'Waiting on approval for {name} ({id})', {
            name: entry.name,
            id: entry.approvalId,
          })}
          {entry.reason ? ` · ${entry.reason}` : ''}
        </p>
      ))}
      {omittedApprovalsCount && omittedApprovalsCount > 0 ? (
        <p className="text-xs text-po-dim">
          {t('codemode.ui.omittedApprovals', '{count} more approval(s) omitted.', { count: omittedApprovalsCount })}
        </p>
      ) : null}
      {rejections?.map((entry, idx) => (
        <p key={`${entry.operation}-${String(idx)}`} className={entry.ran ? 'text-po-red' : 'text-po-dim'}>
          {entry.ran
            ? t('codemode.ui.inspectorReviewFailed', 'Failed review after running: {operation}', {
                operation: entry.operation,
              })
            : t('codemode.ui.inspectorBlocked', 'Blocked before running: {operation}', {
                operation: entry.operation,
              })}
        </p>
      ))}
      {omittedRejectionsCount && omittedRejectionsCount > 0 ? (
        <p className="text-xs text-po-dim">
          {t('codemode.ui.omittedRejections', '{count} more policy note(s) omitted.', {
            count: omittedRejectionsCount,
          })}
        </p>
      ) : null}
      {failure ? (
        <p className="text-po-red">
          {t('codemode.ui.inspectorFailure', 'Failure ({kind}): {reason}', {
            kind: failure.kind,
            reason: failure.reason,
          })}
        </p>
      ) : null}
    </section>
  );
}

/** Console tail (while live) or terminal output (once finished), with full-log link and image notice. */
export function ExecInspectOutputSection({
  phase,
  consoleTail,
  outputText,
  outputTruncated,
  imageCount,
  logPath,
  onOpenLog,
}: {
  phase: 'live' | 'terminal';
  consoleTail?: readonly string[];
  outputText?: string;
  outputTruncated: boolean;
  imageCount: number;
  logPath?: string;
  onOpenLog?: (path: string) => void;
}) {
  const t = useT();
  const bodyText = phase === 'live' ? (consoleTail ?? []).join('\n') : (outputText ?? '');
  return (
    <section data-testid="script-inspector-output" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-po-dim uppercase">
          {phase === 'live' ? t('codemode.ui.consoleHeading', 'Console') : t('codemode.ui.outputHeading', 'Output')}
        </span>
        {outputTruncated ? (
          <span className="text-xs text-po-dim">{t('codemode.ui.outputTrimmed', 'Trimmed to fit budget')}</span>
        ) : null}
      </div>
      {bodyText === '' ? (
        <p className="text-sm text-po-dim">
          {phase === 'live'
            ? t('codemode.ui.noConsoleOutputYet', 'No console output yet.')
            : t('codemode.ui.noOutputReturned', 'No text output.')}
        </p>
      ) : (
        <pre className="max-h-72 overflow-auto rounded-md bg-po-deep p-3 font-mono text-xs break-words whitespace-pre-wrap text-po-text">
          {bodyText}
        </pre>
      )}
      {imageCount > 0 ? (
        <p data-testid="script-inspector-images-note" className="text-xs text-po-dim">
          {imageCount === 1
            ? t('codemode.ui.oneImageInTranscript', '1 image emitted; view it in the transcript.')
            : t('codemode.ui.manyImagesInTranscript', '{count} images emitted; view them in the transcript.', {
                count: imageCount,
              })}
        </p>
      ) : null}
      {logPath ? (
        <p className="flex min-w-0 items-center gap-2 text-xs text-po-dim">
          <span className="shrink-0">{t('codemode.ui.fullLogLabel', 'Full log')}</span>
          <ToolPathLink
            path={logPath}
            data-testid="script-inspector-log-path"
            className="min-w-0 truncate"
            {...(onOpenLog === undefined ? {} : { onOpen: () => onOpenLog(logPath) })}
          />
        </p>
      ) : null}
    </section>
  );
}

/** Collapsible script source block (collapsed by default so calls and output lead). */
export function ExecInspectSourceSection({ code, codeTruncated }: { code: string; codeTruncated: boolean }) {
  const t = useT();
  if (code === '') return null;
  return (
    <details
      data-testid="script-inspector-source"
      className="group rounded-md border border-po-border-soft bg-po-panel px-3 py-2"
    >
      <summary className={`${SUMMARY_CLASS} text-xs font-medium text-po-dim`}>
        <span aria-hidden className="w-3 shrink-0 text-center transition-transform group-open:rotate-90">
          ›
        </span>
        <span>{t('codemode.ui.sourceCodeLabel', 'Source code')}</span>
        {codeTruncated ? (
          <span className="ml-auto text-xs text-po-dim">{t('codemode.ui.sourceTrimmed', 'Trimmed')}</span>
        ) : null}
      </summary>
      <div className="mt-2">
        <CodeBlock text={code} className="language-ts" />
      </div>
    </details>
  );
}
