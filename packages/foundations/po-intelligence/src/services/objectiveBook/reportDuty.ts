import type { PoPositionBlockersService, PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import { createDutyLoop } from './dutyLoop';
import { ORGANIZATION_ID } from './reference';
import type { ObjectiveReport } from './reports';
import { reportDue } from './reportSchedule';
import { readBlockers, teamBelow, teamNumber, type TeamRow, teamRows, visibleRows } from './team';
import type { ObjectiveBook } from './type';

/** A burst of results costs one look at the saved reports. */
const SETTLE = 60_000;

type Chart = Pick<PoPositionsService, 'list' | 'route' | 'registerInboxSource' | 'onChanged'>;

export interface ReportDutyOptions {
  readonly book: Pick<ObjectiveBook, 'list' | 'status' | 'rules' | 'rulesFor' | 'reports' | 'onChanged'>;
  readonly positions: () => Chart | undefined;
  readonly blockers: () => PoPositionBlockersService | undefined;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/**
 * Saves each position's report on the owner's schedule, with no assistant running and no model. Nothing is saved
 * without a schedule. After a pause only the newest report is built, never a backlog.
 */
export function createReportDuty(options: ReportDutyOptions) {
  const { book } = options;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  /** Newest report per position that its supervisor should see. */
  let ready: ReadonlyMap<string, number> = new Map();

  const build = async (chart: Chart, positionId: string, period: ObjectiveReport['period']) => {
    const below = teamBelow(chart, positionId);
    const position = chart.list().find(({ id }) => id === positionId);
    if (!position) return undefined;
    const members = [position, ...chart.list().filter(({ id }) => below.has(id))];
    const rows = await teamRows(book, members, await readBlockers(options.blockers()), period.end - 1);
    // A position with no numbers and no team has nothing to report.
    if (rows.length === 1 && rows[0]!.objectives.length === 0) return undefined;
    return book.reports.save({ positionId, period, rows: visibleRows(chart, positionId, rows) });
  };

  /** Only numbers whose own period had closed may still be corrected. Everything else stays as it was reported. */
  const correct = async (report: ObjectiveReport) => {
    let changed = false;
    const rows: TeamRow[] = [];
    for (const row of report.rows) {
      const objectives: TeamRow['objectives'][number][] = [];
      for (const saved of row.objectives) {
        const closed = saved.period.end <= report.period.end;
        const status = closed ? await book.status(saved.key, saved.period.end - 1) : undefined;
        const { value, state, unproven } = status ? teamNumber(status) : saved;
        if (value === saved.value && state === saved.state && unproven === saved.unproven) objectives.push(saved);
        else {
          changed = true;
          const { value: _, ...rest } = saved;
          const met = value !== undefined && value >= saved.target;
          objectives.push({ ...rest, ...(value === undefined ? {} : { value }), state, unproven, met });
        }
      }
      rows.push({ ...row, objectives });
    }
    if (changed) await book.reports.save({ positionId: report.positionId, period: report.period, rows });
  };

  const loop = createDutyLoop({
    onError: options.onError,
    now,
    async pass(stopped) {
      const chart = options.positions();
      if (!chart) return undefined;
      const { rules } = await book.rules({ scopeType: 'organization', scopeId: ORGANIZATION_ID });
      if (rules.paused) return undefined;
      const found = new Map<string, number>();
      let next: number | undefined;
      for (const position of chart.list()) {
        if (stopped()) return undefined;
        const { report: schedule, reportSince = 0 } = await book.rulesFor(position);
        if (!schedule) continue;
        const { period, dueAt, nextAt } = reportDue(schedule, now());
        next = Math.min(next ?? nextAt, nextAt);
        let report = await book.reports.read(position.id);
        if (report && report.period.end >= period.end) await correct(report);
        // A schedule starts with the next report time after the owner approved it.
        else if (dueAt >= reportSince) report = (await build(chart, position.id, period)) ?? report;
        if (report && schedule.to === 'supervisor') found.set(position.id, report.period.start);
      }
      if (stopped()) return undefined;
      const same = found.size === ready.size && [...found].every(([id, start]) => ready.get(id) === start);
      ready = found;
      if (!same) for (const listener of listeners) listener();
      return next;
    },
  });
  const stopBook = book.onChanged(() => loop.soon(SETTLE));
  loop.request();

  return {
    request: loop.request,
    idle: loop.idle,
    /** Follows one chart. The returned function stops following it. */
    follow(chart: Chart): () => void {
      const source = chart.registerInboxSource({
        id: 'objective-reports',
        async openFor(position) {
          await loop.idle();
          const reports = chart
            .list()
            .filter(({ id }) => ready.has(id) && teamBelow(chart, position.id).get(id)?.direct);
          return reports.map(({ id, title }) => ({
            id: ['report', id, ready.get(id)].join(':'),
            // A corrected report is not news by itself, so it keeps its revision and notifies nobody twice.
            revision: 1,
            kind: 'report' as const,
            title: 'Report from ' + title,
          }));
        },
      });
      const tell = () => source.changed();
      listeners.add(tell);
      const stopChart = chart.onChanged(() => loop.soon(SETTLE));
      loop.request();
      return () => {
        stopChart();
        listeners.delete(tell);
        source.dispose();
      };
    },
    dispose() {
      loop.dispose();
      stopBook();
    },
  };
}
