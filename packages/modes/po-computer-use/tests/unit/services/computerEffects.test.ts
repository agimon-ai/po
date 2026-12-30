import { PluginRetiredError } from '@agimon-ai/po-core/pluginAbi';
import { PoProtocolError, RELOADING } from '@agimon-ai/po-core/sessionProtocol';
import { describe, expect, it } from 'vitest';

import { isComputerRetired } from '../../../src/services/computerEffects';

describe('isComputerRetired', () => {
  it('recognizes typed reloading protocol errors', () => {
    expect(isComputerRetired(new PoProtocolError({ code: RELOADING, message: 'Plugin is reloading.' }))).toBe(true);
  });

  it('recognizes PluginRetiredError', () => {
    expect(isComputerRetired(new PluginRetiredError({ pluginId: '@agimon-ai/po-computer-use', generation: 1 }))).toBe(
      true,
    );
  });

  it('rejects unrelated errors and untyped code bags', () => {
    expect(isComputerRetired(new PoProtocolError({ code: 'unavailable', message: 'Unavailable.' }))).toBe(false);
    expect(isComputerRetired(Object.assign(new Error('reloading'), { code: RELOADING }))).toBe(false);
    expect(isComputerRetired(new Error('boom'))).toBe(false);
  });
});
