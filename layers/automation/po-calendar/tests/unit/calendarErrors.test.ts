import { describe, expect, it } from 'vitest';

import { CalendarReadError as FederationCalendarReadError } from '../../src/dataTypes/calendarFederationErrors';
import { CalendarRequestError } from '../../src/dataTypes/calendarScopeErrors';
import { CalendarReadError as UseCalendarReadError } from '../../src/dataTypes/useCalendarErrors';

describe('po-calendar tagged errors', () => {
  it('preserves federation CalendarReadError identity and fields', () => {
    const error = new FederationCalendarReadError({ message: 'Denied', status: 403 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(FederationCalendarReadError);
    expect(error._tag).toBe('CalendarReadError');
    expect(error.name).toBe('CalendarReadError');
    expect(error.message).toBe('Denied');
    expect(error.status).toBe(403);
  });

  it('preserves useCalendar CalendarReadError identity and fields', () => {
    const error = new UseCalendarReadError({ message: 'Calendar could not load.', status: 401 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(UseCalendarReadError);
    expect(error._tag).toBe('CalendarReadError');
    expect(error.name).toBe('CalendarReadError');
    expect(error.message).toBe('Calendar could not load.');
    expect(error.status).toBe(401);
  });

  it('preserves CalendarRequestError identity and fields', () => {
    const error = new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CalendarRequestError);
    expect(error._tag).toBe('CalendarRequestError');
    expect(error.name).toBe('CalendarRequestError');
    expect(error.message).toBe('Calendar event was not found.');
    expect(error.status).toBe(404);
  });
});
