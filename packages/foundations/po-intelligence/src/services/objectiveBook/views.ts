import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { ScopedPoDbNamespace, ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { and, desc, eq, sql } from 'drizzle-orm';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import type { ObjectiveViewInput } from '../../schemas/objectiveViews';
import { store, trimViews } from '../storage';
import { ownsObjective } from './reviews';
import { readObjective } from './rows';
import { effectiveRules } from './rules';
import { teamBelow } from './team';
import type { BookCaller, ObjectiveBookStatus, ObjectiveKey } from './type';

/** A page an assistant made for the owner. Po stores the HTML as given and never prescribes its layout. */
export interface ObjectiveView {
  readonly positionId: string;
  readonly viewId: string;
  readonly version: number;
  readonly tenure: number;
  readonly title: string;
  readonly html: string;
  /** Objectives whose current status the host hands to the page. The page cannot ask for others. */
  readonly objectives: readonly ObjectiveKey[];
  readonly createdAt: number;
}

export interface ObjectiveViewData {
  readonly at: number;
  readonly objectives: readonly ObjectiveBookStatus[];
  /** Objectives this position may no longer see, or that are gone. Unknown, never zero. */
  readonly unavailable: readonly ObjectiveKey[];
}

export interface ObjectiveViews {
  /** Adds a version for the position the caller fills now. The same content again adds nothing. */
  publish(caller: BookCaller, input: ObjectiveViewInput): Promise<ObjectiveView>;
  /** Hides a view of the caller's position. Returns false when there was nothing to hide. */
  remove(caller: BookCaller, viewId: string): Promise<boolean>;
  /** The newest version of every view that was not removed. */
  list(positionId?: string): Promise<readonly ObjectiveView[]>;
  read(positionId: string, viewId: string): Promise<ObjectiveView | undefined>;
  /** Current numbers for a view. The chart is checked again, so a page never outlives its author's rights. */
  data(view: ObjectiveView): Promise<ObjectiveViewData>;
}

export const MAX_VIEWS = 20;
/** Older versions are dropped, so a page that is republished daily does not grow the book forever. */
export const KEPT_VERSIONS = 20;

interface ViewRow {
  position_id: string;
  view_id: string;
  version: number;
  tenure: number;
  title: string;
  html: string;
  objectives_json: string;
  removed: number;
  created_at: number;
}

const toView = (row: ViewRow): ObjectiveView => ({
  positionId: row.position_id,
  viewId: row.view_id,
  version: Number(row.version),
  tenure: Number(row.tenure),
  title: row.title,
  html: row.html,
  objectives: JSON.parse(row.objectives_json) as readonly ObjectiveKey[],
  createdAt: Number(row.created_at),
});

/** Its own objectives, its workspace's when it leads one, and those of everyone below it. */
function maySee(chart: Pick<PoPositionsService, 'list' | 'route'>, position: PoPosition, key: ObjectiveKey): boolean {
  if (key.ownerType === 'position' && teamBelow(chart, position.id).has(key.ownerId)) return true;
  return ownsObjective(chart, position, key);
}

export function createViews(options: {
  readonly connection: ScopedPoDbNamespace;
  readonly positions: () => PoPositionsService;
  readonly now: () => number;
  readonly holder: (caller: BookCaller) => PoPosition;
  readonly status: (key: ObjectiveKey) => Promise<ObjectiveBookStatus>;
  readonly changed: () => void;
}): ObjectiveViews {
  const { connection, positions, now, holder, status, changed } = options;
  const newest = (db: ScopedPoDbTransaction, positionId: string, viewId: string) =>
    store(db).first('views', (t) => ({
      where: and(eq(t.position_id, positionId), eq(t.view_id, viewId)),
      order: [desc(t.version)],
    }));
  const add = async (tx: ScopedPoDbTransaction, view: ObjectiveView, removed: boolean) => {
    await store(tx).insert('views', {
      position_id: view.positionId,
      view_id: view.viewId,
      version: view.version,
      tenure: view.tenure,
      title: view.title,
      html: view.html,
      objectives_json: JSON.stringify(view.objectives),
      removed: removed ? 1 : 0,
      created_at: view.createdAt,
    });
    await trimViews(tx, view.positionId, view.viewId, view.version - KEPT_VERSIONS);
  };
  const listed = async (db: ScopedPoDbTransaction, positionId?: string) => {
    const rows = await store(db).list('views', (t) => ({
      where: and(
        eq(
          t.version,
          sql`(select max(n.version) from ${t} n where n.position_id=${t.position_id} and n.view_id=${t.view_id})`,
        ),
        eq(t.removed, 0),
        positionId === undefined ? undefined : eq(t.position_id, positionId),
      ),
      order: [desc(t.created_at), t.position_id, t.view_id],
    }));
    return rows.map(toView);
  };
  return {
    async publish(caller, input) {
      const { view, added } = await connection.transaction(async (tx) => {
        const position = holder(caller);
        if ((await effectiveRules(tx, position)).paused) throw new ObjectiveBookError({ fault: 'paused' });
        for (const key of input.objectives) {
          if (!maySee(positions(), position, key)) throw new ObjectiveBookError({ fault: 'not-allowed' });
          if (!(await readObjective(tx, key))) throw new ObjectiveBookError({ fault: 'missing' });
        }
        const last = await newest(tx, position.id, input.viewId);
        if (
          last &&
          Number(last.removed) === 0 &&
          last.title === input.title &&
          last.html === input.html &&
          last.objectives_json === JSON.stringify(input.objectives)
        )
          return { view: toView(last), added: false };
        if ((!last || Number(last.removed) === 1) && (await listed(tx, position.id)).length >= MAX_VIEWS)
          throw new ObjectiveBookError({ fault: 'too-many-views' });
        const next: ObjectiveView = {
          ...input,
          positionId: position.id,
          tenure: position.tenure,
          version: Number(last?.version ?? 0) + 1,
          createdAt: now(),
        };
        await add(tx, next, false);
        return { view: next, added: true };
      });
      if (added) changed();
      return view;
    },
    async remove(caller, viewId) {
      const removed = await connection.transaction(async (tx) => {
        const position = holder(caller);
        const last = await newest(tx, position.id, viewId);
        if (!last || Number(last.removed) === 1) return false;
        const next = { ...toView(last), version: Number(last.version) + 1, tenure: position.tenure, createdAt: now() };
        await add(tx, next, true);
        return true;
      });
      if (removed) changed();
      return removed;
    },
    list: (positionId) => listed(connection, positionId),
    async read(positionId, viewId) {
      const row = await newest(connection, positionId, viewId);
      return row && Number(row.removed) === 0 ? toView(row) : undefined;
    },
    async data(view) {
      const chart = positions();
      const position = chart.list().find(({ id }) => id === view.positionId);
      const objectives: ObjectiveBookStatus[] = [];
      const unavailable: ObjectiveKey[] = [];
      for (const key of view.objectives) {
        if (position && maySee(chart, position, key) && (await readObjective(connection, key)))
          objectives.push(await status(key));
        else unavailable.push(key);
      }
      return { at: now(), objectives, unavailable };
    },
  };
}
