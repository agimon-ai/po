import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  describeCronExpression as localizedDescribeCronExpression,
  describeIntervalSeconds as localizedDescribeIntervalSeconds,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarEditor';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const describeCronExpression = (value: string) => localizedDescribeCronExpression(value, 'en', english);
const describeIntervalSeconds = (value: string | number) => localizedDescribeIntervalSeconds(value, 'en', english);

describe('editor schedule previews', () => {
  it.each([
    ['0 9 * * 1-5', 'Every weekday at 09:00.'],
    ['30 7 * * *', 'Every day at 07:30.'],
    ['0 9 * * 1', 'Every Monday at 09:00.'],
    ['0 18 * * 0,6', 'Every weekend at 18:00.'],
    ['0 9 * * mon,wed,fri', 'Every Mon, Wed, Fri at 09:00.'],
    ['0 8 1 * *', 'Monthly on day 1 at 08:00.'],
    ['0 * * * *', 'Every hour on the hour.'],
    ['*/15 * * * *', 'Every 15 minutes.'],
    ['5 */2 * * *', 'Every 2 hours at :05.'],
    ['0 9 1 1 *', 'Custom cron schedule (minute hour day month weekday).'],
    ['0 9 *', 'Use 5 fields: minute hour day month weekday.'],
  ])('describes %s', (expr, text) => expect(describeCronExpression(expr)).toBe(text));

  it.each([
    [300, 'Every 5 minutes'],
    [3600, 'Every hour'],
    [45, 'Every 45 seconds'],
    [10, ''],
    ['abc', ''],
  ])('describes an interval of %s', (seconds, text) => expect(describeIntervalSeconds(seconds)).toBe(text));
});
