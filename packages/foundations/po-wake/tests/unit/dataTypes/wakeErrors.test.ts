import { describe, expect, it } from 'vitest';

import { StaleEvaluatorSettingsError } from '../../../src/dataTypes/wakeDeadlineErrors';
import { WakeDispositionStoreUnavailableError } from '../../../src/dataTypes/wakeDispositionErrors';

describe('po-wake tagged errors', () => {
  it('StaleEvaluatorSettingsError preserves tag, name, message, and instanceof', () => {
    const err = new StaleEvaluatorSettingsError({ message: 'Stale evaluator.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StaleEvaluatorSettingsError);
    expect(err._tag).toBe('StaleEvaluatorSettingsError');
    expect(err.name).toBe('StaleEvaluatorSettingsError');
    expect(err.message).toBe('Stale evaluator.');
  });

  it('WakeDispositionStoreUnavailableError preserves tag, name, default message, and instanceof', () => {
    const err = new WakeDispositionStoreUnavailableError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(WakeDispositionStoreUnavailableError);
    expect(err._tag).toBe('WakeDispositionStoreUnavailableError');
    expect(err.name).toBe('WakeDispositionStoreUnavailableError');
    expect(err.message).toBe('Wake opportunity store is unavailable.');
  });
});
