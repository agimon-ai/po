import { access, readdir, readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { helpGuidesFixtures } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/helpGuidesFixtures';
import { HELP_GUIDE_CATEGORIES, parseHelpGuideSet } from '../../src/types/helpGuides';

const owners = [
  'packages/modes/po-help',
  'packages/foundations/po-artifact',
  'layers/automation/po-calendar',
  'packages/modes/po-goal',
  'packages/foundations/po-author',
];
const root = new URL('../../../../../', import.meta.url);

describe('README-grounded help guide seeds', () => {
  for (const [index, fixture] of helpGuidesFixtures.entries()) {
    it(`publishes the approved ${fixture.id} wording on both platforms without optional-owner imports`, async () => {
      const { helpGuides }: { helpGuides: unknown } = await import(
        new URL(`${owners[index]}/src/extensions/workspaces/sessions/(frontend)/fill/_lib/helpGuides.ts`, root).href
      );
      const data = helpGuides;
      const fallbackOnly = (value: unknown): unknown =>
        JSON.parse(JSON.stringify(value), (key, item: unknown) =>
          ['labelKey', 'questionKey', 'answerKey'].includes(key) ? undefined : item,
        );
      expect(fallbackOnly(data)).toEqual(fixture.data);
      const parsed = parseHelpGuideSet(data);
      expect(fallbackOnly(parsed)).toEqual(fixture.data);
      expect(parsed?.guides.length ?? 0).toBeGreaterThanOrEqual(2);
      const directory = `${owners[index]}/src/extensions/workspaces/sessions/(frontend)/fill`;
      const shared = await readFile(new URL(`${directory}/_lib/helpGuides.ts`, root), 'utf8');
      expect(shared).not.toMatch(/\bimport\b/);
      for (const platform of ['web', 'native']) {
        const route = await readFile(new URL(`${directory}/${fixture.id}.help.guides.${platform}.ts`, root), 'utf8');
        expect(route).toContain(`import { defineFill } from '@agimon-ai/po-core/${platform}'`);
        expect(route).toContain("import { helpGuides } from './_lib/helpGuides'");
        expect(route).toContain("slot: 'help.guides'");
        expect(route).toContain(`id: '${fixture.id}'`);
        expect(route).toContain(`order: ${fixture.order}`);
        expect(route).toContain('data: helpGuides');
        expect(route).not.toMatch(/helpGuidesFixtures|@agimon-ai\/po-help/);
      }
    });
  }
});

// Packages a person never uses directly: agent-only tools, shared plumbing, and packs without a session.
const withoutGuides = new Set([
  'packages/default/po-edit',
  'packages/default/po-grep',
  'packages/default/po-read',
  'packages/foundations/po-builtin-tools',
  'packages/foundations/po-network',
  'packages/foundations/po-ui',
  'layers/lang/po-lang-vi',
  'layers/lang/po-lang-zh',
  'layers/ui/po-backdrop-bamboo',
]);
const exists = (url: URL) =>
  access(url).then(
    () => true,
    () => false,
  );

describe('human help guide coverage', () => {
  it('ships a valid guide set from every package with a web entry', async () => {
    const missing: string[] = [];
    for (const group of ['packages', 'layers']) {
      for (const scope of await readdir(new URL(`${group}/`, root))) {
        for (const name of await readdir(new URL(`${group}/${scope}/`, root)).catch(() => [])) {
          const owner = `${group}/${scope}/${name}`;
          if (withoutGuides.has(owner) || !(await exists(new URL(`${owner}/generated/web.ts`, root)))) continue;
          const fill = `${owner}/src/extensions/workspaces/sessions/(frontend)/fill`;
          const route = (await readdir(new URL(`${fill}/`, root)).catch(() => [])).find((file) =>
            file.endsWith('.help.guides.web.ts'),
          );
          if (route === undefined) {
            missing.push(owner);
            continue;
          }
          if (await exists(new URL(`${owner}/generated/native.ts`, root)))
            expect(await exists(new URL(`${fill}/${route.replace('.web.ts', '.native.ts')}`, root)), owner).toBe(true);
          const { helpGuides }: { helpGuides: unknown } = await import(
            new URL(`${fill}/_lib/helpGuides.ts`, root).href
          );
          const parsed = parseHelpGuideSet(helpGuides);
          expect(HELP_GUIDE_CATEGORIES, owner).toContain(parsed?.category);
          expect(parsed?.labelKey, owner).toBeTruthy();
          for (const guide of parsed?.guides ?? []) {
            expect(guide.questionKey, owner).toBeTruthy();
            expect(guide.answerKey, owner).toBeTruthy();
          }
          expect(parsed?.guides.length ?? 0, owner).toBeGreaterThanOrEqual(2);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
