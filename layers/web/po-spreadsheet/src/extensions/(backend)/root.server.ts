import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { BLANK_WORKBOOK_BASE64 } from '../../constants/blankWorkbook';
import { SPREADSHEET_SCAFFOLD_REGISTRY_CONTRACT } from '../../schemas/contracts';

const SCAFFOLD_YAML = `boilerplate:
  - name: blank-workbook
    description: Blank workbook
    destinations: [space, artifact, workspace]
    patterns: ["**/*.xlsx"]
    variables_schema:
      type: object
      properties:
        name:
          type: string
          description: Workbook name
          minLength: 1
      required: [name]
      additionalProperties: false
    includes:
      - blank.xlsx->{{ name | kebabCase }}.xlsx
features: []
`;

/** Offers the `spreadsheets` template set to po-scaffold's host registry while both are loaded. */
const createSpreadsheetTemplatesRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  if (host.scope !== 'host') return undefined;
  // The registry may bind after this package mounts; follow re-registers whenever it appears or changes.
  const stop = scope.follow(SPREADSHEET_SCAFFOLD_REGISTRY_CONTRACT, (registry) => {
    const registration = registry.register(
      {
        id: 'spreadsheets',
        label: 'Spreadsheets',
        description: 'Excel workbook templates',
        async readTemplate(file) {
          if (file === 'scaffold.yaml') return SCAFFOLD_YAML;
          if (file === 'blank.xlsx') return Uint8Array.from(atob(BLANK_WORKBOOK_BASE64), (byte) => byte.charCodeAt(0));
          return '';
        },
      },
      '@agimon-ai/po-spreadsheet',
    );
    return () => registration.dispose();
  });
  yield* Effect.addFinalizer(() => Effect.sync(stop));
  return undefined;
});

export default defineRoot(createSpreadsheetTemplatesRoot, { exclusive: false, id: '@agimon-ai/po-spreadsheet/host' });
