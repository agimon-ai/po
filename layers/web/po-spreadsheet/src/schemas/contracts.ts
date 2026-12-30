import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoScaffoldRegistry } from '@agimon-ai/po-scaffold';

import type { SpreadsheetEngine } from '../services/spreadsheetEngine/type';

/** A host-supplied engine, such as the edge's engine Worker; without it the package builds its own. */
export const SPREADSHEET_ENGINE_CONTRACT = defineServiceContract<SpreadsheetEngine>()('po/spreadsheet-engine', {
  scope: 'session',
  description: 'Open .xlsx workbooks and run GridCraft calls on them for this session.',
});

/**
 * po-scaffold's host registry (`po/scaffold`), keyed locally by the slice this package writes into.
 * Swap to po-scaffold's `SCAFFOLD_REGISTRY_CONTRACT` once its build exports it.
 */
export const SPREADSHEET_SCAFFOLD_REGISTRY_CONTRACT = defineServiceContract<Pick<PoScaffoldRegistry, 'register'>>()(
  'po/scaffold',
  {
    scope: 'host',
    description: 'Register template sets that the scaffold namespace and the Templates settings pages offer.',
  },
);
