import { SpreadsheetEngineStopped } from '@agimon-ai/po-spreadsheet/spreadsheetEngine';

import { remoteSpreadsheetEngine } from '../../../src/composition/spreadsheetEngine';
import type { SpreadsheetEngineObject } from '../../../src/composition/spreadsheetEngineObject';

export { SpreadsheetEngineObject } from '../../../src/composition/spreadsheetEngineObject';

export const worker = {
  async fetch(request: Request, env: { SPREADSHEETS: DurableObjectNamespace<SpreadsheetEngineObject> }) {
    // The session side of the engine Worker, as a session object uses it.
    const engine = remoteSpreadsheetEngine(env.SPREADSHEETS, 'session');
    const bytes = new Uint8Array(await request.arrayBuffer());
    const book = await engine.open(bytes);
    const before = JSON.parse(await book.call('view', 'Open', 0, 1, 2));
    await book.call('set_cell', 'Open', 'A1', '7');
    const saved = await book.call('save');
    book.free();
    const reopened = await engine.open(saved);
    const after = JSON.parse(await reopened.call('view', 'Open', 0, 1, 2));
    // Closing drops every workbook the object holds, as an eviction does; the next call reports a stopped engine.
    await engine.close();
    const isStopped = (call: Promise<unknown>) =>
      call.then(
        () => false,
        (error: unknown) => error instanceof SpreadsheetEngineStopped,
      );
    const stopped = await isStopped(reopened.call('view', 'Open', 0, 1, 2));
    // One lost workbook stops them all: the object is closed too, so its other workbooks leave no orphan copy.
    const lone = remoteSpreadsheetEngine(env.SPREADSHEETS, 'lone');
    const [first, second] = [await lone.open(bytes), await lone.open(bytes)];
    first.free();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const loneFirst = await isStopped(first.call('view', 'Open', 0, 1, 2));
    const loneSecond = await isStopped(second.call('view', 'Open', 0, 1, 2));
    // Past its cap an object lets its oldest workbook go.
    const capped = remoteSpreadsheetEngine(env.SPREADSHEETS, 'capped');
    const books = [];
    for (let index = 0; index < 9; index++) books.push(await capped.open(bytes));
    const newest = await isStopped(books[8]!.call('view', 'Open', 0, 1, 2));
    const oldest = await isStopped(books[0]!.call('view', 'Open', 0, 1, 2));
    return Response.json({
      before,
      after,
      savedBytes: saved.length,
      stopped,
      lone: [loneFirst, loneSecond],
      capped: { newest, oldest },
    });
  },
};
export default worker;
