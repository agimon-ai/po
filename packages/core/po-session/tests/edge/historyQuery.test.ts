import { expect, it } from 'vitest';

import { buildSubagentEntryMetadata, searchSessionHistory, sliceLines } from '../../src/exports/historyQuery';
import { fakeSource, user } from '../unit/services/historyFixture';

it('runs the history engine with Worker-safe globals only', async () => {
  const metadata = buildSubagentEntryMetadata({ source: 'po-team', deliveryKind: 'inline', primaryResult: true });
  const { source } = fakeSource([
    { seq: 1, kind: 'pi.user', entries: [user('hello')] },
    { seq: 2, kind: 'po-team-run-result', entries: [user('done')], metadata },
  ]);
  const result = await searchSessionHistory(source, { tags: ['subagent:inline'], limit: 1 });
  expect(result.items.map((item) => item.entryId)).toEqual(['2']);
  expect(sliceLines('a\nb', { lineLimit: 1 }).nextLineOffset).toBe(1);
});
