import { expect, it } from 'vitest';

import {
  convertToLlm,
  humanInputProjection,
  piEntryRepresentation,
  projectDurableEntries,
} from '../src/exports/sessionFormat';
import type { EntryRecord } from '../src/services/session/types';

it('keeps admission metadata private while projecting numbered session entries', () => {
  const humanAuthor = { version: 1, profileId: 'u-abcdef123456', sessionId: 'session' };
  const message = { role: 'custom', customType: 'po-input', content: 'hello', display: true, timestamp: 0 };
  const input = { type: 'message', humanAuthor, message, operationActor: 'private', operationModelPrompt: 'private' };
  const records = [{ id: 7, kind: 'po.entry', data: input }] as unknown as EntryRecord[];
  const [projected] = projectDurableEntries(records, '6');
  expect(projected).toEqual({ type: 'message', id: '7', seq: 7, parentId: '6', timestamp: 0, humanAuthor, message });
  expect(piEntryRepresentation(projected!)).toEqual({ timestamp: '1970-01-01T00:00:00.000Z' });
  expect(humanInputProjection(input)).toEqual({ display: 'hello', model: '[author: u-abcdef123456]\nhello' });
  expect(humanInputProjection({ ...input, humanAuthor: undefined })).toBeUndefined();
  expect(convertToLlm([{ ...message, role: 'custom' }])).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 0 },
  ]);
});
