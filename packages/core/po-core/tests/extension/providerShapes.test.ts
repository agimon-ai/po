import type { JsonValue as ProviderJsonValue, PoThinkingLevel } from '@agimon-ai/po-provider';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import { describe, expectTypeOf, it } from 'vitest';

import type { JsonValue } from '../../src/schemas/sessionProtocol';

// po-provider keeps local copies so its root never imports po-core or Pi; these keep them equal.
describe('po-provider local shapes', () => {
  it('equal the po-core and Pi types they copy', () => {
    expectTypeOf<ProviderJsonValue>().toEqualTypeOf<JsonValue>();
    expectTypeOf<PoThinkingLevel>().toEqualTypeOf<ThinkingLevel>();
  });
});
