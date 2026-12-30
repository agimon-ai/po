import { describe, expect, it } from 'vitest';

import { PluginSettingsError } from '../../src/dataTypes/pluginSettingsErrors';

describe('po-domain error identity', () => {
  it('PluginSettingsError carries tag, name, status, message, and Error prototype', () => {
    const error = new PluginSettingsError({ message: 'Invalid domain.', status: 400 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PluginSettingsError);
    expect(error._tag).toBe('PluginSettingsError');
    expect(error.name).toBe('PluginSettingsError');
    expect(error.status).toBe(400);
    expect(error.message).toBe('Invalid domain.');
  });
});
