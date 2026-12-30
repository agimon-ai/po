import { describe, expect, it } from 'vitest';

import { OversizedBody } from '../../src/dataTypes/planApiErrors';
import { PlanModesError } from '../../src/dataTypes/planModesErrors';

describe('@agimon-ai/po-plan error identity', () => {
  it('preserves OversizedBody identity', () => {
    const err = new OversizedBody();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(OversizedBody);
    expect(err._tag).toBe('OversizedBody');
    expect(err.name).toBe('OversizedBody');
  });

  it('preserves PlanModesError identity, message, and status', () => {
    const err = new PlanModesError({ message: 'Send a JSON body.', status: 400 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PlanModesError);
    expect(err._tag).toBe('PlanModesError');
    expect(err.name).toBe('PlanModesError');
    expect(err.message).toBe('Send a JSON body.');
    expect(err.status).toBe(400);
  });
});
