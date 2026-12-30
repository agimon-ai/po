// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** Code-mode guides are pinned: listed in the system prompt, outside the searchable skill catalog. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-spreadsheet',
  description:
    'Read and edit .xlsx workbooks through the spreadsheet namespace, with the same save, protection and consent rules as the canvas. Use when the person asks to change or inspect a workbook.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-spreadsheet/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-spreadsheet/SKILL.md'),
}));
