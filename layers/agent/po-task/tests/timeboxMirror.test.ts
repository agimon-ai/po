import { describe, expect, it } from 'vitest';

import {
  groupTasks,
  parseTasksPayload,
  timeboxBucket as mirrorBucket,
  timeboxLabel,
  timeboxWindow as mirrorWindow,
} from '../src/extensions/workspaces/sessions/(frontend)/channel/_lib/tasksModel';
import { type Timebox, timeboxBucket, timeboxWindow } from '../src/models/timebox';
import type { WebTask } from '../src/types/webTasks';

const ANCHOR = '2026-03-06T22:00:00.000Z';
const HOUR = 3600_000;

describe('frontend timebox mirror', () => {
  it.each(['UTC', 'Australia/Sydney', 'America/New_York'])(
    'matches server windows and buckets for every form and roll in %s',
    (zone) => {
      const windows = ['30m', '2h', '1d', '1w', '17:00', '08:00', '2026-03-09', '2026-03-07T10:00:00.000Z'];
      for (const window of windows)
        for (const extra of [{}, { target: 2 }, { shift: '3h' }]) {
          if ('target' in extra && window === '30m') continue;
          const box: Timebox = { window, anchor: ANCHOR, zone, ...extra };
          for (let hours = 0; hours < 24 * 10; hours += 7) {
            const now = Date.parse(ANCHOR) + hours * HOUR;
            const server = timeboxWindow(box, now);
            expect(mirrorWindow(box, now), `${window} ${zone} ${JSON.stringify(extra)} +${hours}h`).toEqual(server);
            expect(mirrorBucket(box, server, now)).toBe(timeboxBucket(box, server, now));
          }
        }
    },
  );

  it('parses the payload, groups standing work and labels without a countdown', () => {
    const now = Date.parse('2026-03-07T12:00:00.000Z');
    const payload = parseTasksPayload({
      rev: 1,
      tasks: [
        {
          id: 1,
          subject: 'Ship',
          status: 'pending',
          timebox: { window: '2026-03-07T10:00:00.000Z', anchor: ANCHOR, zone: 'UTC' },
        },
        {
          id: 2,
          subject: 'Inbox',
          status: 'pending',
          timebox: { window: '1d', target: 3, anchor: ANCHOR, zone: 'UTC' },
          runs: { total: 4, lastDoneAt: '2026-03-07T09:00:00.000Z', window: 2, count: 1 },
        },
        { id: 3, subject: 'Bad', status: 'pending', timebox: { window: 4 } },
      ],
    })!;
    const [ship, inbox, bad] = payload.tasks as [WebTask, WebTask, WebTask];
    expect(bad.timebox).toBeUndefined();
    expect(groupTasks(payload.tasks).standing.map((task) => task.id)).toEqual([2]);
    expect(timeboxLabel(ship, now)).toEqual({ text: 'Timebox #3, overrun, ends 14:00', past: true });
    expect(timeboxLabel(inbox, now)).toEqual({ text: 'Window ends tonight', past: false });
  });
});
