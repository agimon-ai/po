import type { WakeProvider } from '@agimon-ai/po-wake/wakeRecords';

import type { ViewCorrection } from './corrections';

const SOURCE = '@agimon-ai/po-intelligence/corrections';

export interface OpenCorrections {
  readonly tenure: number;
  readonly corrections: readonly ViewCorrection[];
}

/** Offers each unanswered correction once to every assistant that fills the position. Delivery never closes it. */
export function createCorrectionWake(open: () => Promise<OpenCorrections | undefined>): WakeProvider {
  return {
    source: SOURCE,
    async records() {
      const found = await open();
      if (!found) return [];
      return found.corrections.map(({ correctionId, positionId, title, writtenAt }) => ({
        source: SOURCE,
        title: 'Correction on ' + title,
        covers: false,
        due: true,
        dueAt: writtenAt,
        progress: 'unanswered',
        line: '- The owner corrected your page "' + title + '" (unanswered)',
        deliveryKey: JSON.stringify([positionId, found.tenure, correctionId]),
        prompt:
          'The owner corrected a page of your position. Read objectives.corrections(), fix what is wrong, then answer ' +
          correctionId +
          ' with objectives.answerCorrection().',
        isCurrent: async () => {
          const now = await open();
          return now?.tenure === found.tenure && now.corrections.some((item) => item.correctionId === correctionId);
        },
      }));
    },
  };
}
