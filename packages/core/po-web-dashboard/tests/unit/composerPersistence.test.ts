import { expect, it } from 'vitest';

import { offlineComposerBlockReason } from '../../src/web/stores/composerPersistence';

it('only allows plain next-run assistant text offline', () => {
  const base = { message: 'hello', destination: 'assistant', intent: 'next_run' };
  expect(offlineComposerBlockReason(base)).toBeNull();
  for (const change of [
    { message: ' ' },
    { message: '  /compact' },
    { message: '> quoted' },
    { destination: 'people_only' },
    { destination: 'consult' },
    { intent: 'steer' },
    { targetProfileId: 'other' },
    { targetProfileVersion: 0 },
    { targetOperationId: 'active' },
    { hasContext: true },
    { attachments: [{}] },
    { stagedAttachments: [{}] },
    { pendingAttachments: 1 },
    { quotes: [{}] },
    { mentions: [{}] },
    { collaborative: true },
  ])
    expect(offlineComposerBlockReason({ ...base, ...change })).toBeTruthy();
});
