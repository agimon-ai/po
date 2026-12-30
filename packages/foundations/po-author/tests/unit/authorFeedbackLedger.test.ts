import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { parseAuthorCaptureText, parseResolveAnnotationsInput } from '../../src/schemas/captureLedger';
import {
  AUTHOR_OPEN_ANNOTATIONS_MESSAGE_TYPE,
  authorFeedbackLedgerHooks,
  createAuthorFeedbackLedger,
} from '../../src/services/authorFeedbackLedger';
import { createWebmcpNamespace } from '../../src/services/webmcpNamespace';

const prompt = [
  'Fix these please.',
  '',
  'Referenced context "2 annotations · notes.md":',
  '',
  'Author document: notes.md (canvas review)',
  'Mutation fences: {"expectedRevision":2}',
  '(1) make this bold [line 1]',
  'regionId: "r1"',
  'Quoted text: hello',
  '',
  '(2) remove',
  'this line [line 3]',
  'regionId: "r2"',
].join('\n');

function execution(admit = vi.fn(async () => undefined)) {
  return { admit, context: { session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext };
}

describe('Author feedback ledger', () => {
  it('parses capture blocks from a person message', () => {
    expect(parseAuthorCaptureText(prompt)).toEqual([
      {
        path: 'notes.md',
        alias: 'review',
        annotations: [
          { regionId: 'r1', ordinal: 1, comment: 'make this bold' },
          { regionId: 'r2', ordinal: 2, comment: 'remove\nthis line' },
        ],
      },
    ]);
    expect(parseAuthorCaptureText('no captures here')).toEqual([]);
  });

  it('records once, resolves with notes, and reports what remains', () => {
    const ledger = createAuthorFeedbackLedger(() => 5);
    const listener = vi.fn();
    ledger.subscribe(listener);
    const [captureId] = ledger.observe(prompt);
    expect(ledger.observe(prompt)).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ledger.pending()).toMatchObject({
      openCount: 2,
      captures: [{ captureId, path: 'notes.md', receivedAt: 5 }],
    });
    const result = ledger.resolve(
      parseResolveAnnotationsInput({
        captureId,
        resolutions: [{ regionId: 'r1', status: 'addressed', note: 'Bolded.', evidenceRef: 'revision 3' }],
      }),
    );
    expect(result).toEqual({ captureId, resolved: 1, remaining: ['r2'] });
    expect(ledger.openRegionIds()).toEqual(['r2']);
    expect(ledger.snapshot()[0]!.annotations[0]).toMatchObject({ status: 'addressed', note: 'Bolded.', resolvedAt: 5 });
    expect(() => ledger.resolve({ captureId: 'cap-x', resolutions: [] })).toThrow('Unknown captureId');
    expect(() =>
      ledger.resolve({ captureId: captureId!, resolutions: [{ regionId: 'nope', status: 'unclear', note: 'n' }] }),
    ).toThrow('no region nope');
  });

  it('rejects invalid resolutions', () => {
    const resolution = { regionId: 'r1', status: 'addressed', note: 'done' };
    expect(() =>
      parseResolveAnnotationsInput({ captureId: 'c', resolutions: [{ ...resolution, status: 'open' }] }),
    ).toThrow('status');
    expect(() => parseResolveAnnotationsInput({ captureId: 'c', resolutions: [{ ...resolution, note: ' ' }] })).toThrow(
      'note',
    );
    expect(() => parseResolveAnnotationsInput({ captureId: 'c', resolutions: [resolution, resolution] })).toThrow(
      'twice',
    );
    expect(() => parseResolveAnnotationsInput({ captureId: 'c', resolutions: [], extra: 1 })).toThrow();
  });

  it('feeds from person messages and warns on settle once per open set', async () => {
    const ledger = createAuthorFeedbackLedger();
    const [record, settle] = authorFeedbackLedgerHooks(ledger);
    const { admit, context } = execution();
    await record.handle({ message: { role: 'assistant', content: prompt } }, context);
    expect(ledger.openRegionIds()).toEqual([]);
    await record.handle({ message: { role: 'user', content: [{ type: 'text', text: prompt }] } }, context);
    expect(ledger.openRegionIds()).toEqual(['r1', 'r2']);
    await settle.handle({}, context);
    await settle.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);
    const [message, delivery] = admit.mock.calls[0] as unknown as [{ type: string; text: string }, string];
    expect(message.type).toBe(AUTHOR_OPEN_ANNOTATIONS_MESSAGE_TYPE);
    expect(message.text).toContain('"r1"');
    expect(delivery).toBe('followUp');
    const captureId = ledger.pending().captures[0]!.captureId;
    ledger.resolve({
      captureId,
      resolutions: [{ regionId: 'r1', status: 'impossible', note: 'No bold in plain text.' }],
    });
    await settle.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(2);
    ledger.resolve({ captureId, resolutions: [{ regionId: 'r2', status: 'addressed', note: 'Removed.' }] });
    await settle.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it('exposes pendingAnnotations and main-only resolveAnnotations on webmcp', async () => {
    const ledger = createAuthorFeedbackLedger();
    ledger.observe(prompt);
    const catalog = { open: vi.fn(), describe: vi.fn(), execute: vi.fn() };
    const namespace = createWebmcpNamespace(catalog as never, 'session', () => undefined, ledger);
    expect(namespace.declarations).toContain('pendingAnnotations');
    const run = { sessionId: 'session', signal: new AbortController().signal, onDispose: () => undefined };
    const members = namespace.bind({ ...run, caller: 'main' }) as Record<string, (input?: unknown) => Promise<unknown>>;
    const pending = (await members.pendingAnnotations!()) as { captures: { captureId: string }[] };
    const captureId = pending.captures[0]!.captureId;
    const child = namespace.bind({ ...run, caller: 'child' }) as typeof members;
    const input = { captureId, resolutions: [{ regionId: 'r1', status: 'addressed', note: 'ok' }] };
    await expect(child.resolveAnnotations!(input)).rejects.toThrow('main agent');
    await expect(members.resolveAnnotations!(input)).resolves.toMatchObject({ remaining: ['r2'] });
  });
});
