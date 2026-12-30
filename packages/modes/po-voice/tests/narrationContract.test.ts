import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import {
  createNarrationRequest,
  PO_NARRATION_CONTRACT,
  type PoNarrationService,
  MAX_NARRATION_TEXT_CHARACTERS,
  NarrationRequestSchema,
  normalizeNarrationText,
} from '@agimon-ai/po-session/narration';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

describe('Po narration contract', () => {
  it('normalizes whitespace and control characters into a validated request', () => {
    const request = createNarrationRequest('  Ready\n\tto speak.  ');
    expect(request).toEqual({ text: 'Ready to speak.' });
    expect(Check(NarrationRequestSchema, request)).toBe(true);
    expect(createNarrationRequest('\u0000\u007f')).toBeUndefined();
  });

  it('truncates without splitting Unicode characters', () => {
    const text = normalizeNarrationText('🙂'.repeat(MAX_NARRATION_TEXT_CHARACTERS));
    expect(text).toHaveLength(MAX_NARRATION_TEXT_CHARACTERS);
    expect(text?.endsWith('🙂')).toBe(true);
  });

  it('discovers the request service only while its provider binding is live', async () => {
    const root = await PoServerScope.open('session');
    const request = vi.fn();
    const service: PoNarrationService = { generation: 'narration-generation', request };
    const release = await root.bind(PO_NARRATION_CONTRACT, service);

    const narration = root.resolve(PO_NARRATION_CONTRACT)!;
    const payload = createNarrationRequest('Task list created.');
    expect(payload).toBeDefined();
    if (payload) await narration.request(payload);
    expect(request).toHaveBeenCalledWith({ text: 'Task list created.' });
    expect(root.resolve(PO_NARRATION_CONTRACT)).toBe(service);

    await release();
    expect(root.resolve(PO_NARRATION_CONTRACT)).toBeUndefined();
    await root.dispose();
  });
});
