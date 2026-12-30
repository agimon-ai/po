import { contractFingerprint } from '@agimon-ai/po-contract';
import { Value } from 'typebox/value';
import { expect, it } from 'vitest';

import {
  PoSessionContract,
  PoSessionHistoryContract,
  PoSessionTranscriptContract,
} from '../../../src/schemas/protocolSessionContract';
import { transcriptPageQuery } from '../../../src/schemas/sessionProtocol';

it('keeps po.session@1 byte-identical so mixed-version holds still connect', () => {
  expect(contractFingerprint(PoSessionContract)).toBe('400711f56bfc01ca');
  expect(contractFingerprint(PoSessionTranscriptContract)).toBe('929a20d0eff1ad5f');
});

it('validates grouped page arguments', () => {
  const args = PoSessionTranscriptContract.spec.methods.readGroupedTranscriptPage.args;
  expect(Value.Check(args, {})).toBe(true);
  expect(Value.Check(args, { cursor: 'c', direction: 'older', limit: 100 })).toBe(true);
  expect(Value.Check(args, { limit: 0 })).toBe(false);
  expect(Value.Check(args, { limit: 101 })).toBe(false);
  expect(Value.Check(args, { limit: 1.5 })).toBe(false);
  expect(Value.Check(args, { direction: 'sideways' })).toBe(false);
  expect(Value.Check(args, { cursor: '' })).toBe(false);
  expect(Value.Check(args, { cursor: 7 })).toBe(false);
});

it('validates grouped page results', () => {
  const result = PoSessionTranscriptContract.spec.methods.readGroupedTranscriptPage.result;
  const page = {
    items: [
      { kind: 'entry', entry: { id: 'u1' } },
      {
        kind: 'activity',
        id: 'a1',
        records: [{ id: 'a1' }, { id: 'r1' }],
        calls: [{ toolCallId: 't1', callEntryId: 'a1', resultEntryId: 'r1' }, { toolCallId: 't2' }],
        continuesOlder: false,
        continuesNewer: true,
      },
    ],
    startCursor: 'a',
    endCursor: 'b',
    olderCursor: null,
    newerCursor: null,
    generation: 1,
    revision: 2,
    context: [],
  };
  expect(Value.Check(result, page)).toBe(true);
  expect(Value.Check(result, { ...page, items: [{ kind: 'activity', id: 'a1', records: [] }] })).toBe(false);
});

it('leaves flat transcript URLs unchanged unless grouped is asked for', () => {
  expect(transcriptPageQuery({ cursor: 'c', limit: 5 })).toBe('?cursor=c&limit=5');
  expect(transcriptPageQuery({ cursor: 'c', format: 'grouped-v1' })).toBe('?cursor=c&format=grouped-v1');
});

it('validates history item arguments', () => {
  const { readTranscriptItems, readActivityRun } = PoSessionHistoryContract.spec.methods;
  expect(Value.Check(readTranscriptItems.args, {})).toBe(true);
  expect(Value.Check(readTranscriptItems.args, { cursor: 'c', direction: 'newer', items: 50 })).toBe(true);
  expect(Value.Check(readTranscriptItems.args, { items: 0 })).toBe(false);
  expect(Value.Check(readTranscriptItems.args, { items: 51 })).toBe(false);
  expect(Value.Check(readActivityRun.args, { groupCursor: 'g', direction: 'older', limit: 100 })).toBe(true);
  expect(Value.Check(readActivityRun.args, {})).toBe(false);
  expect(Value.Check(readActivityRun.args, { groupCursor: '' })).toBe(false);
  expect(Value.Check(readActivityRun.args, { groupCursor: 'g', limit: 101 })).toBe(false);
});

it('validates history item pages with cut runs and turn heads', () => {
  const result = PoSessionHistoryContract.spec.methods.readTranscriptItems.result;
  const cut = {
    kind: 'activity',
    id: 'a1',
    head: [{ id: 'a1' }],
    gap: { groupCursor: 'g1', omittedCalls: 30 },
    records: [{ id: 'r9' }],
    calls: [{ toolCallId: 't9', resultEntryId: 'r9', ordinal: 38 }],
    ordinalBase: 'start',
    totals: { calls: 39, failed: 1, names: ['bash'], complete: true },
  };
  const page = {
    items: [{ kind: 'entry', entry: { id: 'u1' } }, cut],
    turnAligned: true,
    startCursor: 'a',
    endCursor: 'b',
    olderCursor: null,
    newerCursor: null,
    generation: 1,
    revision: 2,
    context: [],
  };
  expect(Value.Check(result, page)).toBe(true);
  expect(Value.Check(result, { ...page, turnHead: [{ kind: 'entry', entry: { id: 'u0' } }] })).toBe(true);
  expect(Value.Check(result, { ...page, turnAligned: false, turnHeadMissing: true })).toBe(true);
  expect(Value.Check(result, { ...page, turnAligned: undefined })).toBe(false);
  expect(Value.Check(result, { ...page, items: [{ ...cut, ordinalBase: 'maybe' }] })).toBe(false);
  expect(Value.Check(result, { ...page, items: [{ ...cut, calls: [{ toolCallId: 't', ordinal: -1 }] }] })).toBe(false);
  const run = PoSessionHistoryContract.spec.methods.readActivityRun.result;
  expect(Value.Check(run, { records: [], calls: [{ toolCallId: 't1' }], olderCursor: 'o', newerCursor: null })).toBe(
    true,
  );
});

it('asks for item pages by query', () => {
  expect(transcriptPageQuery({ cursor: 'c', items: 20, format: 'items-v1' })).toBe(
    '?cursor=c&items=20&format=items-v1',
  );
});
