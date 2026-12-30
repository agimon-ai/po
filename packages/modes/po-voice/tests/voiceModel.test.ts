import { createModelTierService } from '@agimon-ai/po-core/modelTiers';
import { expect, it, vi } from 'vitest';

import { resolveVoiceModel } from '../src/services/voiceModel';

const FAST = 'openai-codex/fast';
const STANDARD = 'openai-codex/standard';
const STRONG = 'openai-codex/strong';
const OWN = 'provider/own';
const request = { systemPrompt: 'check', input: 'hello', maxTokens: 10 };

function setup(
  available: readonly string[],
  models: readonly string[] = [FAST],
  extraTiers: { standard?: readonly string[]; strong?: readonly string[] } = {},
) {
  const complete = vi.fn(async (reference: string) => reference);
  return {
    complete,
    completion: { available: (reference: string) => available.includes(reference), complete },
    tiers: createModelTierService({
      readTiers: async () => ({
        fast: { models: [...models] },
        ...(extraTiers.standard ? { standard: { models: [...extraTiers.standard] } } : {}),
        ...(extraTiers.strong ? { strong: { models: [...extraTiers.strong] } } : {}),
      }),
    }),
    assertActive: vi.fn(),
  };
}

it('uses the fast tier when Voice has no model', async () => {
  const model = await resolveVoiceModel({ reference: undefined, ...setup([FAST]) });
  await expect(model!.complete(request)).resolves.toBe(FAST);
});

it('uses its own model first, then the fast tier when that model runs out of credit', async () => {
  const h = setup([OWN, FAST]);
  const model = await resolveVoiceModel({ reference: OWN, ...h });
  await expect(model!.complete(request)).resolves.toBe(OWN);
  h.complete.mockRejectedValueOnce(new Error('insufficient credits'));
  await expect(model!.complete(request)).resolves.toBe(FAST);
});

it('uses the fast tier when its own model is not signed in', async () => {
  const model = await resolveVoiceModel({ reference: OWN, ...setup([FAST]) });
  await expect(model!.complete(request)).resolves.toBe(FAST);
});

it('keeps its own model on a host without tiers, and reports none when nothing can be called', async () => {
  const own = await resolveVoiceModel({ reference: OWN, ...setup([OWN]), tiers: undefined });
  await expect(own!.complete(request)).resolves.toBe(OWN);
  await expect(resolveVoiceModel({ reference: OWN, ...setup([]) })).resolves.toBeUndefined();
  await expect(
    resolveVoiceModel({ reference: undefined, ...setup([FAST]), completion: undefined }),
  ).resolves.toBeUndefined();
});

it('uses the requested tier when voice.autoCapture.model holds a tier name', async () => {
  const h = setup([FAST, STANDARD, STRONG], [FAST], { standard: [STANDARD], strong: [STRONG] });
  const standard = await resolveVoiceModel({ reference: 'standard', ...h });
  await expect(standard!.complete(request)).resolves.toBe(STANDARD);

  const strong = await resolveVoiceModel({ reference: 'strong', ...h });
  await expect(strong!.complete(request)).resolves.toBe(STRONG);

  // A tier name is never treated as an own pin when no tiers service is available.
  await expect(resolveVoiceModel({ reference: 'standard', ...h, tiers: undefined })).resolves.toBeUndefined();
});
