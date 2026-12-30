import type { ToolResultView } from '@agimon-ai/po-core/web';

export interface ApprovalWithdrawView {
  readonly approvalId: string;
  /** `withdrawn` or `not pending` once the result arrives; undefined while running or failed. */
  readonly outcome: string | undefined;
  /** The tool's own sentence, which names the operation that will not run. */
  readonly message: string;
}

/** What the approval_withdraw card shows, read from its arguments and result details. */
export function approvalWithdrawView(
  args: Readonly<Record<string, unknown>>,
  result: ToolResultView | null,
  output: string,
): ApprovalWithdrawView {
  const approvalId = typeof args.id === 'string' ? args.id : '';
  const details =
    typeof result?.details === 'object' && result.details !== null ? (result.details as Record<string, unknown>) : {};
  const outcome =
    typeof details.withdrawn === 'boolean' ? (details.withdrawn ? 'withdrawn' : 'not pending') : undefined;
  const message =
    result === null
      ? output
      : result.content
          .flatMap((block) => {
            const record =
              typeof block === 'object' && block !== null ? (block as { type?: unknown; text?: unknown }) : {};
            return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
          })
          .join('\n');
  return { approvalId, outcome, message };
}
