import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { type Static, Type } from 'typebox';
import { Check } from 'typebox/value';

/** Provider-owned service for caller-authored narration requests. */
export const PO_NARRATION_SERVICE = 'po/narration';
export const MAX_NARRATION_TEXT_CHARACTERS = 4_096;

export const NarrationRequestSchema = Type.Object(
  {
    text: Type.String({ minLength: 1, maxLength: MAX_NARRATION_TEXT_CHARACTERS }),
  },
  { additionalProperties: false },
);

export type NarrationRequest = Static<typeof NarrationRequestSchema>;

/** Generic outbound speech seam. The provider owns delivery and lifecycle. */
export interface PoNarrationService {
  readonly generation: string;
  request(request: NarrationRequest): void | Promise<void>;
}

// No provider binds po/narration yet; session scope inferred from its use by the po-workflow session runtime.
export const PO_NARRATION_CONTRACT = defineServiceContract<PoNarrationService>()(PO_NARRATION_SERVICE, {
  scope: 'session',
  description: 'Ask the active narration provider to speak or show caller-authored narration.',
});

function replaceControlCharacters(text: string): string {
  return Array.from(text, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f) ? ' ' : character;
  }).join('');
}

/** Normalize caller-owned speech while preserving Unicode-safe truncation. */
export function normalizeNarrationText(text: string): string | undefined {
  const normalized = replaceControlCharacters(text).replace(/\s+/gu, ' ').trim();
  if (!normalized) return undefined;

  let truncated = '';
  for (const character of normalized) {
    if (truncated.length + character.length > MAX_NARRATION_TEXT_CHARACTERS) break;
    truncated += character;
  }
  return truncated;
}

/** Builds the validated request value consumers pass to the injected service. */
export function createNarrationRequest(text: string): NarrationRequest | undefined {
  const normalized = normalizeNarrationText(text);
  return normalized === undefined ? undefined : Object.freeze({ text: normalized });
}

export function isNarrationRequest(value: unknown): value is NarrationRequest {
  return Check(NarrationRequestSchema, value);
}
