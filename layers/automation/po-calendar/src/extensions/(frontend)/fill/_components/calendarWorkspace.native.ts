// The native entry, not `/web`: only the native calendar panel bundles this file.
import {
  applyPathParams,
  t,
  type ApiCallInit,
  type ApiMethod,
  type ApiResult,
  type ApiTransport,
  type FederationPartialResult,
} from '@agimon-ai/po-core/native';

import type { api } from '../../../../../generated/client';
import type { CalendarEvent } from '../../../../types/calendar';
import type { CalendarHistoryView, CalendarListView } from '../../../../types/calendarApi';
import { calendarReference, type CalendarPartial } from './calendarFederation';

// ponytail: mirrors Part B's POST /api/network/workspaces/:workspaceId/calendar/:op
// in po-core services/hubFederation. Upgrade to a host contract entry when one exists.
const CALENDAR_WORKSPACE_PATH = '/api/network/workspaces/:workspaceId/calendar/:op';
const CALENDAR_OPERATIONS = ['list', 'get', 'create', 'update', 'action', 'history'] as const;
type CalendarOperation = (typeof CALENDAR_OPERATIONS)[number];

/** C8 is a host route, not a package mount. The transport stays bound to the workspace home. */
export function calendarWorkspaceClient(
  client: ReturnType<typeof api.workspace>,
  workspaceId: string,
  request: ApiTransport,
  onResults: (results: CalendarPartial[]) => void,
) {
  const records = new Map<string, CalendarEvent>();
  async function call<T>(op: CalendarOperation, input: object, destinationHostId?: string): Promise<ApiResult<T[]>> {
    if (!CALENDAR_OPERATIONS.includes(op)) throw new Error('Unknown calendar operation.');
    const response = await request(applyPathParams(CALENDAR_WORKSPACE_PATH, { workspaceId, op }), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input, ...(destinationHostId ? { destinationHostId } : {}) }),
    });
    if (!response.ok)
      return {
        ok: false,
        status: response.status,
        error: t('calendar.native.loadShared', 'This host could not load shared calendar events.'),
        data: undefined,
        response,
      };
    const value: unknown = await response.json();
    const results = value as FederationPartialResult<T>[];
    if (
      !Array.isArray(results) ||
      results.some(
        (row) =>
          !row ||
          typeof row.hostId !== 'string' ||
          typeof row.fetchedAt !== 'number' ||
          !Number.isFinite(row.fetchedAt) ||
          !Array.isArray(row.items) ||
          !['ok', 'denied', 'unavailable', 'error'].includes(row.status),
      )
    )
      throw new Error(t('calendar.native.invalidResult', 'This host returned an invalid calendar result.'));
    if (op === 'list') onResults(results as CalendarPartial[]);
    const selected = destinationHostId ? results.filter((row) => row.hostId === destinationHostId) : results;
    if (destinationHostId && selected.length === 0)
      throw new Error(
        t('calendar.native.providerMissing', 'The named provider did not answer. Your saved events are unchanged.'),
      );
    const failed = selected.find((row) => row.status !== 'ok');
    if (op !== 'list' && failed)
      return {
        ok: false,
        status: failed.status === 'denied' ? 403 : 503,
        error:
          failed.status === 'unavailable' && failed.message === 'Host unreachable'
            ? t('calendar.native.hostUnreachable', 'Host unreachable')
            : failed.status === 'error' && failed.message === 'Invalid provider response'
              ? t('calendar.native.invalidProvider', 'Invalid provider response')
              : failed.message ||
                t(
                  'calendar.native.providerUnavailable',
                  'This provider is unavailable. Your saved events are unchanged.',
                ),
        data: undefined,
        response,
      };
    return {
      ok: true,
      status: response.status,
      data: selected.flatMap((row) => (row.status === 'ok' ? row.items : [])),
      response,
    };
  }
  const idOf = (init?: ApiCallInit) => String(init?.params?.id ?? '');
  function record(init?: ApiCallInit) {
    const event = records.get(idOf(init));
    if (!event) throw new Error(t('calendar.native.reload', 'Reload this calendar before changing the event.'));
    return event;
  }
  const one = async (op: CalendarOperation, input: object, destination: string): Promise<ApiResult<CalendarEvent>> => {
    const result = await call<CalendarEvent>(op, input, destination);
    if (!result.ok) return result;
    if (!result.data[0]) throw new Error(t('calendar.native.noEvent', 'The provider did not return the event.'));
    return { ...result, data: result.data[0] };
  };
  const action = (name: string, method: ApiMethod<CalendarEvent>) =>
    Object.assign(async (init?: ApiCallInit) => {
      const event = record(init);
      return one('action', { id: event.id, action: name }, event.homeHostId);
    }, method);
  return {
    ...client,
    list: Object.assign(async (init?: ApiCallInit): Promise<ApiResult<CalendarListView>> => {
      const result = await call<CalendarEvent>('list', { query: init?.query ?? {} });
      if (!result.ok) return result;
      records.clear();
      for (const event of result.data) records.set(calendarReference(event), event);
      const events = [...records].map(([id, event]) => ({ ...event, id }));
      return { ...result, data: { events, total: events.length, matched: events.length } };
    }, client.list),
    create: Object.assign(async (init?: ApiCallInit) => {
      const body = init?.body as Record<string, unknown> | undefined;
      const destination = body?.destinationHostId;
      if (typeof destination !== 'string' || !destination)
        throw new Error(t('calendar.native.chooseDestination', 'Choose a destination host before saving this event.'));
      return one('create', { event: body }, destination);
    }, client.create),
    update: Object.assign(async (init?: ApiCallInit) => {
      const event = record(init);
      return one('update', { id: event.id, patch: init?.body }, event.homeHostId);
    }, client.update),
    pause: action('pause', client.pause),
    resume: action('resume', client.resume),
    runNow: action('run-now', client.runNow),
    cancel: action('cancel', client.cancel),
    history: Object.assign(async (init?: ApiCallInit) => {
      const event = record(init);
      const result = await call<CalendarHistoryView>(
        'history',
        { id: event.id, ...(init?.query?.cursor ? { cursor: init.query.cursor } : {}) },
        event.homeHostId,
      );
      if (!result.ok) return result;
      const page = result.data[0];
      if (!page || !Array.isArray(page.occurrences))
        throw new Error(t('calendar.native.invalidHistory', 'This host returned an invalid history page.'));
      return { ...result, data: page };
    }, client.history),
  };
}
