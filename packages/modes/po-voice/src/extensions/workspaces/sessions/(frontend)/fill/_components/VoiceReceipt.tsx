import { t } from '@agimon-ai/po-core/web';

import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';

export function receiptCopy(kind: VoiceReceiptKind) {
  switch (kind) {
    case 'waiting_for_tool':
      return {
        title: t('voice.receipt.waiting', 'Waiting for current tool'),
        detail: t('voice.receipt.afterTool', 'Your message will guide this run after the tool finishes.'),
      };
    case 'queued':
      return {
        title: t('voice.receipt.queued', 'Queued for the next run'),
        detail: t('voice.receipt.afterRun', 'You chose to send this message after the current run ends.'),
      };
    case 'transfer':
      return {
        title: t('voice.receipt.transfer', 'Transfer on hold'),
        detail: t('voice.receipt.afterTransfer', 'Your message is waiting for the voice transfer to finish.'),
      };
    case 'approval':
      return {
        title: t('voice.receipt.approval', 'Approval required'),
        detail: t('voice.receipt.review', 'Review the pending action before work can continue.'),
      };
  }
}

export function VoiceReceipt({ kind }: { kind: VoiceReceiptKind }) {
  const { title, detail } = receiptCopy(kind);
  return (
    <output className="mt-3 block break-words text-sm">
      <p className="font-semibold text-po-hi">{title}</p>
      <p className="text-po-text">{detail}</p>
    </output>
  );
}
