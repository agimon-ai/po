import { describe, expect, it } from 'vitest';

import { PositionAssignmentError, PositionChartError, PositionRevisionError } from '../../src/dataTypes/positionErrors';
import { SessionGroupRevisionError } from '../../src/dataTypes/SessionGroupRevisionError';

describe('po-network error identity', () => {
  it('PositionRevisionError carries tag, name, current, message, and Error prototype', () => {
    const error = new PositionRevisionError({ current: 3 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PositionRevisionError);
    expect(error._tag).toBe('PositionRevisionError');
    expect(error.name).toBe('PositionRevisionError');
    expect(error.current).toBe(3);
    expect(error.message).toBe('The org chart changed since you opened it. Review the current chart and try again.');
  });

  it('PositionChartError carries tag, name, fault, message, and Error prototype', () => {
    const error = new PositionChartError({ fault: { kind: 'two-leads', workspaceId: 'ws-1' } });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PositionChartError);
    expect(error._tag).toBe('PositionChartError');
    expect(error.name).toBe('PositionChartError');
    expect(error.fault).toEqual({ kind: 'two-leads', workspaceId: 'ws-1' });
    expect(error.message).toBe('This workspace already has a lead position.');
  });

  it('PositionAssignmentError carries tag, name, message, and Error prototype', () => {
    const error = new PositionAssignmentError({ message: 'This session no longer exists.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PositionAssignmentError);
    expect(error._tag).toBe('PositionAssignmentError');
    expect(error.name).toBe('PositionAssignmentError');
    expect(error.message).toBe('This session no longer exists.');
  });

  it('SessionGroupRevisionError carries tag, name, fields, message, and Error prototype', () => {
    const error = new SessionGroupRevisionError({ groupId: 'grp-1', expected: 1, actual: 2 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SessionGroupRevisionError);
    expect(error._tag).toBe('SessionGroupRevisionError');
    expect(error.name).toBe('SessionGroupRevisionError');
    expect(error.groupId).toBe('grp-1');
    expect(error.expected).toBe(1);
    expect(error.actual).toBe(2);
    expect(error.message).toBe("Session group 'grp-1' revision conflict: expected 1, current 2.");
  });
});
