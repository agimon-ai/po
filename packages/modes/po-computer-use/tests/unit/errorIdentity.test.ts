import { describe, expect, it } from 'vitest';

import { ComputerScriptExecutionError } from '../../src/dataTypes/computerScriptExecutionError';
import { MissingComputerUseApiError } from '../../src/dataTypes/missingComputerUseApiError';

describe('@agimon-ai/po-computer-use error identity', () => {
  it('preserves ComputerScriptExecutionError identity and fields', () => {
    const err = new ComputerScriptExecutionError({
      message: 'Script aborted mid-click.',
      completedActions: 3,
      outcomeUncertain: true,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ComputerScriptExecutionError);
    expect(err._tag).toBe('ComputerScriptExecutionError');
    expect(err.name).toBe('ComputerScriptExecutionError');
    expect(err.message).toBe('Script aborted mid-click.');
    expect(err.completedActions).toBe(3);
    expect(err.outcomeUncertain).toBe(true);
  });

  it('preserves MissingComputerUseApiError identity and message', () => {
    const err = new MissingComputerUseApiError({ message: 'No computer use API in this session.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(MissingComputerUseApiError);
    expect(err._tag).toBe('MissingComputerUseApiError');
    expect(err.name).toBe('MissingComputerUseApiError');
    expect(err.message).toBe('No computer use API in this session.');
  });
});
