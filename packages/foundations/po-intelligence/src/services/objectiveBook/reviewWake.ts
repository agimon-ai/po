import type { WakeProvider, WakeRecord } from '@agimon-ai/po-wake/wakeRecords';

import { clockTime } from './reportSchedule';
import type { ReviewTask } from './reviews';

const SOURCE = '@agimon-ai/po-intelligence';
/** The second time is for a review that was interrupted. A finished one is never offered again. */
const OFFERS = ['17:00', '21:00'] as const;

/** Offers today's review near the end of the position's day. Being offered or delivered never finishes it. */
export function createReviewWake(today: () => Promise<ReviewTask | undefined>): WakeProvider {
  return {
    source: SOURCE,
    async records(at) {
      const task = await today();
      if (!task || task.done || at >= task.closesAt) return [];
      const times = OFFERS.map((time) => clockTime(task.opensAt, time, task.timeZone));
      const offer = times.findLastIndex((time) => at >= time);
      const due = offer >= 0;
      const record: WakeRecord = {
        source: SOURCE,
        title: 'Daily review ' + task.day,
        covers: false,
        due,
        dueSince: task.opensAt,
        dueAt: times[offer + 1] ?? task.closesAt,
        progress: task.day + ' open',
        line: '- Daily review of your position for ' + task.day + (due ? ' (due today)' : ' (later today)'),
        ...(due
          ? {
              deliveryKey: JSON.stringify([task.positionId, task.tenure, task.day, offer]),
              prompt:
                'Do the daily review of your position for ' +
                task.day +
                ': read objectives.review(), then save one lesson or "no change" with objectives.finishReview().',
              isCurrent: async () => {
                const now = await today();
                return now?.day === task.day && now.tenure === task.tenure && !now.done;
              },
            }
          : {}),
      };
      return [record];
    },
  };
}
