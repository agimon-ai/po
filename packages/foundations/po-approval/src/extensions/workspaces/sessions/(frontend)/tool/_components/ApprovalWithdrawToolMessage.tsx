import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-web-components';

import { approvalWithdrawView } from '../_lib/approvalWithdrawView';

/**
 * The approval_withdraw tool's timeline item: the approval id and whether it
 * was withdrawn in the header, and the tool's sentence (naming the operation
 * that will not run) once expanded. "Not pending" is a quiet outcome, not a
 * failure: there was simply nothing left to take back.
 */
export function ApprovalWithdrawToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const view = approvalWithdrawView(args, result, output);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          <MessageItemHeader title="approval_withdraw">
            <span data-testid="tool-call-approval_withdraw" className="flex min-w-0 flex-1 items-center gap-2">
              {/* The id is the fact the header exists for and stays whole; the outcome yields first. */}
              <span className="shrink-0 font-mono text-po-text">{view.approvalId}</span>
              {view.outcome !== undefined ? (
                <span className="truncate text-po-faint">
                  ·{' '}
                  {view.outcome === 'withdrawn'
                    ? t('approval.ui.withdrawn', 'withdrawn')
                    : t('approval.ui.notPending', 'not pending')}
                </span>
              ) : null}
            </span>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody data-testid="tool-result-approval_withdraw" className="flex flex-col">
              <span className="whitespace-pre-wrap break-words text-po-red">{view.message}</span>
            </MessageItemBody>
          ) : result === null || view.message.length === 0 ? null : (
            <MessageItemBody data-testid="tool-result-approval_withdraw">
              <span className="whitespace-pre-wrap break-words text-po-text">{view.message}</span>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}
