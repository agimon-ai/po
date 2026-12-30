import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/extractEn.mjs', import.meta.url));

describe('English catalog', () => {
  it('matches every extracted translation in the repository', () => {
    // Exits non-zero, with the fix in its message, when locales/en.json is stale or a key has two texts.
    expect(() => execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' })).not.toThrow();
  }, 20_000);

  it('checks package catalogs and warns about missing keys only for non-shipped locales', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        const { checkTranslations } = await import(process.argv[2]);
        const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const root = mkdtempSync(join(tmpdir(), 'po-locale-check-'));
        try {
          const packages = new Map();
          for (const name of ['first', 'second']) {
            const directory = join(root, name);
            mkdirSync(join(directory, 'locales'), { recursive: true });
            writeFileSync(join(directory, 'package.json'), JSON.stringify({ name }));
            packages.set(directory, new Map([['example.shared', 'Hello {name}'], ['example.missing', 'Missing']]));
            const messages = name === 'first' ? { 'example.shared': 'Hello {name}', 'example.stale': '' }
              : { 'example.shared': 'Other {wrong}', 'example.missing': 'Present' };
            writeFileSync(join(directory, 'locales/vi.json'), JSON.stringify(messages));
          }
          writeFileSync(join(root, 'first/locales/fr.json'), JSON.stringify({ 'example.shared': 'Bonjour {name}' }));
          console.log(JSON.stringify(checkTranslations(packages)));
        } finally { rmSync(root, { recursive: true, force: true }); }
      `,
        'fixture',
        script,
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual({
      errors: [
        'first zh-CN: missing catalog',
        'first vi example.missing: missing translation',
        'first vi example.stale: stale translation',
        'first vi example.stale: expected nonempty text',
        'second zh-CN: missing catalog',
        'second vi example.shared: placeholder mismatch',
        'second vi example.shared: conflicting translation in first',
      ],
      warnings: ['first fr example.missing: missing translation'],
    });
  });
  it('extracts literal panel and dashboard tile metadata with the owner used by each client', () => {
    const result: unknown = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { extract } = await import(process.argv[2]);
           const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
           const { tmpdir } = await import('node:os');
           const { join } = await import('node:path');
           const root = mkdtempSync(join(tmpdir(), 'po-panel-extract-'));
           try {
             const pkg = join(root, 'po-team');
             const setting = join(pkg, 'src/extensions/(frontend)/setting');
             mkdirSync(setting, { recursive: true });
             writeFileSync(join(pkg, 'package.json'), JSON.stringify({ poWeb: { pluginId: 'subagents' }, poNative: { pluginId: 'team-mobile' } }));
             const source = 'const unrelated = { label: "Ignore" }; export default defineSettingsPanel({ label: "Agent models", detail: \\u0060First line\\\\nSecond line\\u0060, component: () => null });';
             writeFileSync(join(setting, 'AgentModels.panel.web.tsx'), source);
             writeFileSync(join(setting, 'ignored.panel.native.tsx'), source);
             writeFileSync(join(setting, 'ignored.panel.web.test.tsx'), source);
             writeFileSync(join(setting, 'fields.web.ts'), source);
             writeFileSync(join(setting, 'translated.panel.web.tsx'), 'export default defineSettingsPanel({ label: t("existing.label", "Translated"), get detail() { return t("existing.detail", "Detail"); } });');
             writeFileSync(join(setting, 'override.panel.web.tsx'), 'export default defineSettingsPanel({ id: "explicit", "label": "Override", detail: dynamic });');
             const repository = join(pkg, 'src/extensions/workspaces/(frontend)/repository-settings-panel');
             mkdirSync(repository, { recursive: true });
             writeFileSync(join(repository, 'models.web.tsx'), 'export default defineRepositorySettingsPanel({ label: "Agent models", detail: "Repository model choices" });');
             const fill = join(pkg, 'src/extensions/workspaces/(frontend)/fill');
             mkdirSync(fill, { recursive: true });
             const tile = 'const skip = { title: "Ignored" }; export default defineFill({ id: "agents", slot: "dashboard-tiles", data: { title: "Your agents" } });';
             writeFileSync(join(fill, 'Agents.dashboard-tiles.web.tsx'), tile);
             writeFileSync(join(fill, 'Agents.dashboard-tiles.native.tsx'), tile);
             writeFileSync(join(fill, 'Other.home.web.tsx'), tile.replace('"agents"', '"other"'));
             const { packages, ...result } = extract([root]);
             console.log(JSON.stringify({ ...result, packages: [...packages].map(([directory, keys]) => [directory === pkg, Object.fromEntries(keys)]) }));
           } finally { rmSync(root, { recursive: true, force: true }); }`,
          'fixture',
          script,
        ],
        { encoding: 'utf8' },
      ),
    );
    const messages = {
      'existing.detail': 'Detail',
      'existing.label': 'Translated',
      'plugin.subagents.dashboardTiles.agents.label': 'Your agents',
      'plugin.team-mobile.dashboardTiles.agents.label': 'Your agents',
      'plugin.subagents.repositorySettings.panel.detail': 'Repository model choices',
      'plugin.subagents.repositorySettings.panel.label': 'Agent models',
      'plugin.subagents.settingsPanels.agent-models.detail': 'First line\nSecond line',
      'plugin.subagents.settingsPanels.agent-models.label': 'Agent models',
      'plugin.subagents.settingsPanels.explicit.label': 'Override',
    };
    expect(result).toEqual({ messages, conflicts: [], invalid: [], packages: [[true, messages]] });
  });

  it('reads only literal messages, decoding escapes and ignoring comments', () => {
    const source = [
      '// t("example.comment", "Do not include this")',
      'const sample = \'t("example.sample", "Do not include this")\';',
      't("example.welcome", "Welcome, {name}\\u2026", { name });',
      'cliText("cli.help.example", `First line\\nSecond line`);',
      't("example.badFallback", `Welcome, ${name}`);',
      't(`example.${name}`, "Welcome");',
      'cliText(key, fallback);',
      't(`plugin.${id}.label`, contribution.label);',
      'scope.resolve(PO_LANG_CONTRACT)?.t(deviceLocale, "server.notice.body", "Notice for {name}", { name });',
      'translate("example.alias", "Open {name}", { name });',
      'translate("example.badAlias", `Open ${name}`);',
    ].join('\n');
    const result: unknown = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'const { extractSource } = await import(process.argv[2]); console.log(JSON.stringify(extractSource("example.ts", process.argv[3])));',
          'fixture',
          script,
          source,
        ],
        { encoding: 'utf8' },
      ),
    );
    expect(result).toEqual({
      entries: [
        ['example.alias', 'Open {name}'],
        ['server.notice.body', 'Notice for {name}'],
        ['cli.help.example', 'First line\nSecond line'],
        ['example.welcome', 'Welcome, {name}…'],
      ],
      invalid: [
        expect.stringContaining('example.ts:11:'),
        expect.stringContaining('example.ts:7:'),
        expect.stringContaining('example.ts:6:'),
        expect.stringContaining('example.ts:5:'),
      ],
    });
  });
  it('collects literal notification title and body descriptors, not unrelated fallback pairs', () => {
    const source = [
      'const example = { key: "other.example", fallback: "Not displayed" };',
      'execution.client.notify({ title, body, localization: {',
      '  title: { key: "notice.ready.title", fallback: "Ready" },',
      '  body: ready ? { key: "notice.ready.body", fallback: "Ready, {name}", vars: { name } } : { key: "notice.wait.body", fallback: "Waiting" },',
      '} });',
    ].join('\n');
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'const { extractSource } = await import(process.argv[2]); console.log(JSON.stringify(extractSource("notice.ts", process.argv[3])));',
        'fixture',
        script,
        source,
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual({
      entries: [
        ['notice.ready.title', 'Ready'],
        ['notice.ready.body', 'Ready, {name}'],
        ['notice.wait.body', 'Waiting'],
      ],
      invalid: [],
    });
  });

  it('extracts keyed Help guide copy only from Help guide declarations', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { extractSource } = await import(process.argv[2]);
         const source = 'export const helpGuides = { labelKey: "author.help.label", label: "Author", guides: [{ questionKey: "author.help.question", question: "What is Author?", answerKey: "author.help.answer", answer: "Review documents." }] }';
         console.log(JSON.stringify([
           extractSource('src/extensions/(frontend)/fill/_lib/helpGuides.ts', source).entries,
           extractSource('src/model.ts', source).entries,
         ]));`,
        'fixture',
        script,
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual([
      [
        ['author.help.label', 'Author'],
        ['author.help.question', 'What is Author?'],
        ['author.help.answer', 'Review documents.'],
      ],
      [],
    ]);
  });

  it('extracts producer-owned mode labels and descriptions without including unrelated metadata', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { extractSource } = await import(process.argv[2]);
         const source = 'registerMode({ labelKey: "mode.plan.label", label: "Plan", actions: [{ labelKey: "mode.plan.start", label: "Start", descriptionKey: "mode.plan.startDetail", description: "Start a plan", command: "plan" }] });';
         console.log(JSON.stringify([
           extractSource('packages/modes/po-plan/src/services/planServerSession/index.ts', source),
           extractSource('packages/foundations/po-mode/src/services/model/index.ts', source),
         ]));`,
        'fixture',
        script,
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual([
      {
        entries: [
          ['mode.plan.label', 'Plan'],
          ['mode.plan.start', 'Start'],
          ['mode.plan.startDetail', 'Start a plan'],
        ],
        invalid: [],
      },
      { entries: [], invalid: [] },
    ]);
  });
});
