import type { PoPosition } from '@agimon-ai/po-core/hubChannel';
import { poApiCallerFrom, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { Context, Effect, References } from 'effect';
import { Check } from 'typebox/value';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import { ObjectiveAnswerBodySchema } from '../../schemas/objectiveDecisions';
import { ViewCorrectionSchema } from '../../schemas/objectiveViews';
import type { ObjectiveAlert } from '../objectiveBook/alertDuty';
import type { TeamRow } from '../objectiveBook/team';
import type { ObjectiveBook } from '../objectiveBook/type';
import { viewDocument, viewPage } from '../objectiveBook/viewDocument';

const DECISION = /^\/decisions\/([^/]+)$/u;
const VIEW = /^\/views\/([^/]+)\/([^/]+)$/u;
const REPORT = /^\/reports\/([^/]+)\/(\d{1,15})$/u;
const CORRECTIONS = /^\/views\/([^/]+)\/([^/]+)\/corrections$/u;
/** `frame=host` asks for the page alone, for a client that draws it in a locked frame of its own. */
const VIEW_QUERY = /^(?:\?theme=(?:light|dark)(?:&frame=host)?)?$/u;
const REVIEWED = /^"([A-Za-z0-9_-]+)"$/u;

const respond = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

function idOf(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** Only what the approved report shows. Blocker text and record IDs stay here. */
const reportRow = ({ positionId, title, health, objectives }: TeamRow) => ({
  positionId,
  title,
  health,
  numbers: objectives.map(({ measure, unit, target, value }) => ({
    measure,
    unit,
    target,
    ...(value === undefined ? {} : { value }),
  })),
});

export interface OwnerBook extends Pick<ObjectiveBook, 'decisions' | 'views' | 'corrections' | 'reports' | 'rulesFor'> {
  readonly alerts: { read(): Promise<readonly ObjectiveAlert[] | undefined> };
}

/**
 * Decisions that wait for the host owner, and pages assistants made for them. They live here and not in a session, so a sleeping or missing assistant
 * never stalls one. Shared access, team members and voice cannot use it.
 */
export function createObjectivesApi(
  book: () => OwnerBook | undefined,
  positions: () => readonly PoPosition[] | undefined,
  sessionName: (sessionId: string, positionTitle: string) => string | undefined,
  teamNames: () => Promise<ReadonlyMap<string, string>> = async () => new Map(),
  runLog: (effect: Effect.Effect<void>) => void = Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info')),
): PoApiHandler {
  /** Names for the position IDs in a reply. A position that left the chart has none. Session IDs stay here. */
  const places = () =>
    (positions() ?? []).map(({ id, title, workspaceId, holderSessionId, tenure }) => {
      const name = holderSessionId === undefined ? undefined : sessionName(holderSessionId, title);
      return { id, title, workspaceId, ...(name === undefined ? {} : { holder: { name, tenure } }) };
    });
  const namedPlaces = async () => {
    const names = await teamNames();
    return places().map((place) => {
      const workspaceName = names.get(place.workspaceId);
      return workspaceName === undefined ? place : { ...place, workspaceName };
    });
  };
  /** Only reports the owner asked to receive. The others go to a supervisor. */
  const reportsToOwner = async (current: OwnerBook) => {
    const found = [];
    for (const position of positions() ?? []) {
      const { report: schedule } = await current.rulesFor(position);
      if (schedule?.to !== 'owner') continue;
      const report = await current.reports.read(position.id);
      if (report) found.push({ positionId: position.id, ...report.period, timeZone: schedule.timeZone });
    }
    return found;
  };
  const readReport = async (current: OwnerBook, positionId: string, start: number) => {
    const position = positions()?.find(({ id }) => id === positionId);
    const schedule = position && (await current.rulesFor(position)).report;
    if (schedule?.to !== 'owner') return undefined;
    const report = await current.reports.read(positionId, start);
    return (
      report && {
        report: { positionId, ...report.period, timeZone: schedule.timeZone },
        rows: report.rows.map(reportRow),
        positions: places(),
      }
    );
  };
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const match = DECISION.exec(url.pathname);
      const view = VIEW.exec(url.pathname);
      const correcting = CORRECTIONS.exec(url.pathname);
      const reporting = REPORT.exec(url.pathname);
      const theme = url.search.startsWith('?theme=dark') ? 'dark' : 'light';
      if (url.search && !(view && VIEW_QUERY.test(url.search))) return respond({ error: 'Not found.' }, 404);
      if (!['/decisions', '/views', '/overview'].includes(url.pathname) && !match && !view && !correcting && !reporting)
        return respond({ error: 'Not found.' }, 404);
      const answering = match !== null && request.method === 'POST';
      const writing = answering || (correcting !== null && request.method === 'POST');
      if (!writing && (correcting !== null || request.method !== 'GET'))
        return respond({ error: 'Method not allowed.' }, 405);
      const caller = poApiCallerFrom(request.headers);
      if (
        !caller ||
        caller.via ||
        caller.accountRelay ||
        request.headers.has('x-po-voice-actor') ||
        // A computer only its owner uses leaves paired devices unmarked. A shared one refuses unknown devices earlier.
        (caller.locality === 'remote' && caller.access !== 'owner' && (caller.access || caller.principal))
      )
        return respond({ error: 'Only the owner of this computer can do that.' }, 403);
      if (writing && caller.locality === 'remote' && caller.stepUp !== 'verified')
        return respond({ error: 'Verify your device before you ' + (correcting ? 'send this.' : 'decide.') }, 403);
      const current = book();
      if (!current) return respond({ error: 'Objectives are unavailable on this computer.' }, 503);
      const { decisions, views, corrections } = current;
      if (correcting) {
        const [positionId, viewId] = [idOf(correcting[1]!), idOf(correcting[2]!)];
        const body: unknown = await request.json().catch(() => undefined);
        if (positionId === undefined || viewId === undefined || !Check(ViewCorrectionSchema, body))
          return respond({ error: 'Invalid correction.' }, 400);
        try {
          return respond(await corrections.write(positionId, viewId, body));
        } catch (error) {
          if (!(error instanceof ObjectiveBookError))
            return respond({ error: 'The correction could not be saved.' }, 503);
          return respond({ error: error.message }, error.fault === 'view-missing' ? 404 : 409);
        }
      }
      if (reporting || url.pathname === '/overview') {
        try {
          if (reporting) {
            const positionId = idOf(reporting[1]!);
            const found = positionId && (await readReport(current, positionId, Number(reporting[2])));
            return found ? respond(found) : respond({ error: 'This report does not exist or was removed.' }, 404);
          }
          const alerts = await current.alerts.read();
          // Missing alerts would look like no alerts.
          if (!alerts) return respond({ error: 'Alerts could not be read.' }, 503);
          return respond({ alerts, reports: await reportsToOwner(current), positions: await namedPlaces() });
        } catch (error) {
          runLog(
            Effect.logWarning(
              '[po-intelligence] Alerts and reports could not be read.',
              error instanceof Error ? error.name : typeof error,
            ),
          );
          return respond({ error: 'Alerts and reports could not be read.' }, 503);
        }
      }
      if (view || url.pathname === '/views') {
        try {
          if (!view)
            return respond({
              views: (await views.list()).map(({ html: _html, objectives: _objectives, ...shown }) => shown),
              positions: places(),
            });
          const [positionId, viewId] = [idOf(view[1]!), idOf(view[2]!)];
          const found =
            positionId === undefined || viewId === undefined ? undefined : await views.read(positionId, viewId);
          if (!found) return respond({ error: 'This view does not exist or was removed.' }, 404);
          const { title, tenure, version, createdAt } = found;
          const draw = url.search.endsWith('&frame=host') ? viewPage : viewDocument;
          const document = draw(found, await views.data(found), theme);
          return respond({
            positionId,
            tenure,
            viewId,
            version,
            title,
            createdAt,
            document,
            corrections: await corrections.list(found.positionId, found.viewId),
            positions: places(),
          });
        } catch (error) {
          // The message may quote the page. Only the kind of failure is logged.
          runLog(
            Effect.logWarning(
              '[po-intelligence] A page could not be read.',
              error instanceof Error ? error.name : typeof error,
            ),
          );
          return respond({ error: 'The view could not be read.' }, 503);
        }
      }
      try {
        if (!match) return respond({ decisions: await decisions.waitingFor(), positions: places() });
        const decisionId = idOf(match[1]!);
        if (!answering) {
          // A client whose answer got lost reads here what became of it before it offers to try again.
          const decision = decisionId === undefined ? undefined : await decisions.read(decisionId);
          return decision
            ? respond({ decision, positions: places() })
            : respond({ error: 'This decision does not exist.' }, 404);
        }
        const reviewed = request.headers.get('if-match');
        if (reviewed === null) return respond({ error: 'Open the decision before you answer it.' }, 428);
        const digest = REVIEWED.exec(reviewed)?.[1];
        const body: unknown = await request.json().catch(() => undefined);
        if (decisionId === undefined || !Check(ObjectiveAnswerBodySchema, body))
          return respond({ error: 'Invalid answer.' }, 400);
        if (digest === undefined) return respond({ error: 'This decision changed. Open it again.' }, 412);
        const outcome = await decisions.decide('owner', { decisionId, digest, ...body });
        const status = outcome.state === 'replaced' ? 412 : outcome.state === 'closed' ? 409 : 200;
        return respond(outcome, status);
      } catch (error) {
        if (!(error instanceof ObjectiveBookError))
          return respond(
            { error: answering ? 'The decision could not be saved.' : 'Decisions could not be read.' },
            503,
          );
        const status = error.fault === 'decision-missing' ? 404 : error.fault === 'changed' ? 412 : 409;
        return respond({ error: error.message }, status);
      }
    },
    close: () => undefined,
  };
}
