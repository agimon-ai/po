import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyNotificationAlert,
  createPoNotificationEntryData,
  PO_APPROVAL_REF_KIND,
  PO_FEEDBACK_REF_KIND,
  PO_IDLE_FEEDBACK_REF_KIND,
  PO_NOTIFICATION_ENTRY_TYPE,
  PO_NOTIFICATION_ENTRY_VERSION,
  PO_NOTIFICATION_CONTRACT,
  type PoNotificationService,
  isPoNotificationEntryData,
  isPoNotificationRequest,
  MAX_PO_NOTIFICATION_BODY_CHARACTERS,
  normalizePoNotificationRequest,
} from '../../src/exports/notification';
import * as internalNotification from '../../src/schemas/notification';
import { PoServerScope } from '../../src/server/serverScope';

const NOW = 1_700_000_000_000;

describe('Po notification contract', () => {
  // Entry data carries its creation time so the transcript can place it; pin the clock for exact shapes.
  beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(NOW));
  afterEach(() => vi.restoreAllMocks());
  it('normalizes a bounded request into complete versioned entry data', () => {
    const request = normalizePoNotificationRequest({
      title: '  Build\nresult ',
      subtitle: '\tWorkspace ',
      body: '  Ready\u0000 to review.  ',
      level: 'warning',
    });
    expect(request).toEqual({
      title: 'Build result',
      subtitle: 'Workspace',
      body: 'Ready to review.',
      level: 'warning',
    });
    expect(isPoNotificationRequest(request)).toBe(true);
    expect(createPoNotificationEntryData(request!)).toEqual({
      version: PO_NOTIFICATION_ENTRY_VERSION,
      title: 'Build result',
      subtitle: 'Workspace',
      body: 'Ready to review.',
      level: 'warning',
      timestamp: NOW,
    });
  });

  it('validates and copies delivery-time localization without changing fallback fields', () => {
    const localization = { title: { key: 'notice.title', fallback: 'Notice {name}', vars: { name: 'Po' } } };
    const entry = createPoNotificationEntryData({ title: 'Notice Po', body: 'Ready', localization });
    expect(entry).toMatchObject({ title: 'Notice Po' });
    expect(entry).not.toHaveProperty('localization');
    const normalized = normalizePoNotificationRequest({ title: 'Notice Po', body: 'Ready', localization });
    localization.title.vars.name = 'Changed';
    expect(normalized?.localization?.title?.vars?.name).toBe('Po');
    expect(isPoNotificationEntryData(entry)).toBe(true);
    expect(
      createPoNotificationEntryData({ body: 'Ready', localization: { title: { key: '', fallback: 'x' } } }),
    ).toBeUndefined();
    expect(
      createPoNotificationEntryData({
        body: 'Ready',
        localization: { title: { key: 'x', fallback: 'x', vars: { x: {} } } },
      }),
    ).toBeUndefined();
  });

  it('carries a ref through to entry data', () => {
    const ref = { kind: 'approval', id: 'a-1' };
    expect(createPoNotificationEntryData({ body: 'Calendar request', ref })).toMatchObject({ ref });
    expect(normalizePoNotificationRequest({ body: 'x', ref: { kind: 'approval' } })).toBeUndefined();
  });
  it('defaults optional entry fields and rejects malformed contract data', () => {
    const entry = createPoNotificationEntryData({ body: 'Saved.' });
    expect(entry).toEqual({ version: 1, title: '', subtitle: '', body: 'Saved.', level: 'info', timestamp: NOW });
    expect(isPoNotificationEntryData(entry)).toBe(true);
    expect(isPoNotificationEntryData({ ...entry, version: 2 })).toBe(false);
    expect(isPoNotificationRequest({ body: '', level: 'success' })).toBe(false);
    expect(normalizePoNotificationRequest({ body: '\u0000\u007f' })).toBeUndefined();
  });

  it('omits optional text that normalizes to empty', () => {
    expect(
      normalizePoNotificationRequest({
        title: '',
        subtitle: ' \n\t ',
        body: 'Saved\u007f successfully',
      }),
    ).toEqual({ body: 'Saved successfully' });
    expect(createPoNotificationEntryData({ title: ' ', subtitle: '', body: 'Saved.' })).toEqual({
      version: 1,
      title: '',
      subtitle: '',
      body: 'Saved.',
      level: 'info',
      timestamp: NOW,
    });
  });

  it.each([null, [], 'Saved.', {}, { body: 42 }, { body: 'Saved.', title: false }, { body: 'Saved.', subtitle: [] }])(
    'rejects malformed runtime request shape %#',
    (request) => {
      expect(normalizePoNotificationRequest(request)).toBeUndefined();
      expect(createPoNotificationEntryData(request)).toBeUndefined();
    },
  );

  it('rejects unknown request fields and invalid levels instead of normalizing them away', () => {
    expect(normalizePoNotificationRequest({ body: 'Saved.', source: 'untyped' })).toBeUndefined();
    expect(normalizePoNotificationRequest({ body: 'Saved.', level: 'success' })).toBeUndefined();
    expect(createPoNotificationEntryData({ body: 'Saved.', level: 1 })).toBeUndefined();
  });

  it('carries the opt-in attention flag and rejects any other value', () => {
    const entry = createPoNotificationEntryData({ body: 'Run tests', attention: true });
    expect(entry).toEqual({
      version: 1,
      title: '',
      subtitle: '',
      body: 'Run tests',
      level: 'info',
      attention: true,
      timestamp: NOW,
    });
    expect(isPoNotificationEntryData(entry)).toBe(true);
    expect(normalizePoNotificationRequest({ body: 'Run tests', attention: false })).toBeUndefined();
    expect(createPoNotificationEntryData({ body: 'Saved.' })).not.toHaveProperty('attention');
  });

  it('truncates body text without splitting Unicode characters', () => {
    const request = normalizePoNotificationRequest({ body: '🙂'.repeat(MAX_PO_NOTIFICATION_BODY_CHARACTERS) });
    expect(request?.body).toHaveLength(MAX_PO_NOTIFICATION_BODY_CHARACTERS);
    expect(request?.body.endsWith('🙂')).toBe(true);
  });

  it('discovers the request service only while its provider binding is live', async () => {
    expect(PO_NOTIFICATION_ENTRY_TYPE).toBe('po-notification');
    const root = await PoServerScope.open('session');
    const request = vi.fn();
    const service: PoNotificationService = { generation: 'notification-generation', request };
    const release = await root.bind(PO_NOTIFICATION_CONTRACT, service);

    await root.resolve(PO_NOTIFICATION_CONTRACT)!.request({ body: 'Task list created.' });
    expect(request).toHaveBeenCalledWith({ body: 'Task list created.' });
    expect(root.resolve(PO_NOTIFICATION_CONTRACT)).toBe(service);

    await release();
    expect(root.resolve(PO_NOTIFICATION_CONTRACT)).toBeUndefined();
    await root.dispose();
  });

  it('keeps the internal schema implementation aligned with the public notification export', async () => {
    const complete = internalNotification.normalizePoNotificationRequest({
      title: ' Title ',
      subtitle: ' Subtitle ',
      body: ` ${'x'.repeat(MAX_PO_NOTIFICATION_BODY_CHARACTERS + 1)} `,
      level: 'error',
    });
    expect(complete).toMatchObject({ title: 'Title', subtitle: 'Subtitle', level: 'error' });
    expect(complete?.body).toHaveLength(MAX_PO_NOTIFICATION_BODY_CHARACTERS);
    expect(internalNotification.normalizePoNotificationRequest({ body: '\u0000\u007f' })).toBeUndefined();
    expect(internalNotification.normalizePoNotificationRequest(null)).toBeUndefined();
    expect(internalNotification.createPoNotificationEntryData({ body: 'Saved.' })).toEqual({
      version: 1,
      title: '',
      subtitle: '',
      body: 'Saved.',
      level: 'info',
      timestamp: NOW,
    });
    expect(internalNotification.createPoNotificationEntryData({ body: 1 })).toBeUndefined();
    expect(internalNotification.isPoNotificationRequest({ body: 'Saved.' })).toBe(true);
    expect(internalNotification.isPoNotificationRequest({ body: '' })).toBe(false);
    expect(
      internalNotification.isPoNotificationEntryData({
        version: 1,
        title: '',
        subtitle: '',
        body: 'Saved.',
        level: 'info',
      }),
    ).toBe(true);

    const root = await PoServerScope.open('session');
    expect(internalNotification.PO_NOTIFICATION_CONTRACT).toBe(PO_NOTIFICATION_CONTRACT);
    expect(root.resolve(internalNotification.PO_NOTIFICATION_CONTRACT)).toBeUndefined();
    const service: PoNotificationService = { generation: 'internal', request: vi.fn() };
    await root.bind(PO_NOTIFICATION_CONTRACT, service);
    expect(root.resolve(internalNotification.PO_NOTIFICATION_CONTRACT)).toBe(service);
    await root.dispose();
  });

  it('classifies alerts with attention-first precedence without matching text', () => {
    expect(
      classifyNotificationAlert({
        source: 'entry',
        entry: { attention: true, ref: { kind: PO_APPROVAL_REF_KIND, id: 'a-1' } },
      }),
    ).toBe('approvals');
    // Non-attention entry ALWAYS returns 'none' even when carrying an approval ref.
    expect(
      classifyNotificationAlert({
        source: 'entry',
        entry: { ref: { kind: PO_APPROVAL_REF_KIND, id: 'a-2' } },
      }),
    ).toBe('none');
    expect(
      classifyNotificationAlert({
        source: 'entry',
        entry: { attention: true, ref: { kind: PO_FEEDBACK_REF_KIND, id: 'f-1' } },
      }),
    ).toBe('input');
    expect(
      classifyNotificationAlert({
        source: 'entry',
        entry: { attention: true, ref: { kind: PO_IDLE_FEEDBACK_REF_KIND, id: 'ep-1' } },
      }),
    ).toBe('input');
    expect(classifyNotificationAlert({ source: 'entry', entry: { attention: true } })).toBe('input');
    expect(classifyNotificationAlert({ source: 'entry', entry: {} })).toBe('none');
    expect(classifyNotificationAlert({ source: 'dialog', eligible: true })).toBe('input');
    expect(classifyNotificationAlert({ source: 'dialog', eligible: false })).toBe('none');
    expect(classifyNotificationAlert({ source: 'finished' })).toBe('finished');
  });
});
