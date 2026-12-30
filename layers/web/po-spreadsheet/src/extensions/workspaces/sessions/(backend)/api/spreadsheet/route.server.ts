import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import spreadsheetSessionRoot from '../../root.server';

/** Serves the session's spreadsheet API, which the root owns and shares with the `spreadsheet` namespace. */
export default defineRoute(
  Effect.map(spreadsheetSessionRoot.tag, ({ fetch }) => ({
    basePath: 'spreadsheet',
    start() {
      // One server hosts many sessions, so its own directory is never a session's workspace.
      if (fetch === undefined) throw new Error('Spreadsheets need the session working directory.');
      // The root closes the API with the session; the route only stops serving it.
      return { fetch, close: async () => undefined };
    },
  })),
);
