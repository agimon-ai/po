export const PROFILE_ACTIVITY_SERVICE = 'po/profile-activity';

/**
 * The source Calendar stamps on an assistant's check-in event (its `CALENDAR_ASSISTANT_FALLBACK_SOURCE`). When it fires, Calendar
 * checks without a model whether other work is due first, and only then wakes the assistant. Restated: Calendar depends on
 * this package.
 */
// po-assistant-terminology: ignore - persisted Calendar externalId
export const CALENDAR_CHECK_IN_SOURCE = { packageName: '@agimon-ai/po-calendar', externalId: 'bot-wake-fallback' };
