import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { noUntranslatedJsx, noUntranslatedSurfaceCopy } from '../../src/rules/i18n.js';

describe('Untranslated UI copy', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-i18n-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function check(relativePath: string, source: string, rule = noUntranslatedJsx): string | null | undefined {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return rule.check?.(filePath, root);
  }

  it.each([
    'src/web/features/settings/Language.tsx',
    'src/components/Language.tsx',
    'src/screens/Language.tsx',
    'src/extensions/(frontend)/setting/_components/Language.native.tsx',
    'packages/clients/po-native/src/app/Language.tsx',
  ])('covers production web and native JSX at %s', (filePath) => {
    expect(check(filePath, 'export const P = () => <Text>Choose language</Text>;')).toContain('1: "Choose language"');
  });

  it('reports the visible line after JSX whitespace, including non-Latin text', () => {
    expect(check('src/components/Panel.tsx', 'const P = () => <Text>\n  选择语言\n</Text>;')).toContain(
      '2: "选择语言"',
    );
  });

  it('checks direct string children and static template children', () => {
    const result = check('src/components/Panel.tsx', 'const P = () => <>{"Save"}<Text>{`Cancel`}</Text></>;');
    expect(result).toContain('"Save"');
    expect(result).toContain('"Cancel"');
  });

  it('checks rendered branches and template text without treating conditions as copy', () => {
    const result = check(
      'src/components/Panel.tsx',
      `const P = () => <Text aria-label={detail ?? \`Remote access is \${status}\`}>
        {status === 'ready' && ('Manage')}
        {busy ? 'Submitting…' : t('owner.submit', 'Submit')}
        {name || 'Temporary browser'}
        {'Paired: ' + count}
      </Text>;`,
    );
    for (const copy of ['Remote access is {…}', 'Manage', 'Submitting…', 'Temporary browser', 'Paired:']) {
      expect(result).toContain(JSON.stringify(copy));
    }
    for (const condition of ['ready', 'owner.submit', 'Submit'])
      expect(result).not.toContain(JSON.stringify(condition));
  });

  it.each(['web', 'native'])('requires an explicit, translated %s activity heading', (platform) => {
    const file = `src/extensions/workspaces/sessions/(frontend)/activity-group/tasks.${platform}.ts`;
    expect(check(file, `export default defineActivityGroup({ keys: 't l' });`)).toContain(
      'Missing activity group label',
    );
    expect(check(file, `export default defineActivityGroup({ label: 'Tasks', keys: 't l' });`)).toContain('"Tasks"');
    expect(check(file, `export default defineActivityGroup({ label: () => 'Tasks', keys: 't l' });`)).toContain(
      '"Tasks"',
    );
    expect(
      check(file, `export default defineActivityGroup({ label: (t) => t('task.ui.tasks', 'Tasks'), keys: 't l' });`),
    ).toBeNull();
  });

  it('keeps a reasoned product name literal in a group label', () => {
    expect(
      check(
        'src/extensions/(frontend)/activity-group/ios.web.ts',
        `export default defineActivityGroup({
        // no-untranslated-jsx: ignore - iOS is a product name
        label: 'iOS',
        keys: 'g i',
      });`,
      ),
    ).toBeNull();
  });
  it.each([
    'title',
    'label',
    'description',
    'placeholder',
    'alt',
    'aria-label',
    'aria-description',
    'aria-roledescription',
    'accessibilityLabel',
    'accessibilityHint',
  ])('checks literal and expression %s attributes', (attribute) => {
    expect(check('src/components/Panel.tsx', `const P = () => <Input ${attribute}="Search" />;`)).toContain('"Search"');
    expect(check('src/components/Panel.tsx', `const P = () => <Input ${attribute}={'Search'} />;`)).toContain(
      '"Search"',
    );
  });

  it('leaves translations, raw data, technical attributes and nonwords alone', () => {
    expect(
      check(
        'src/components/Panel.tsx',
        `
      const labels = { raw: 'Shared helper data is outside this rule' };
      const P = () => <div id="panel" role="button" className="flex" data-label="Raw">
        {t('owner.save', 'Save')} {data} {123} {'...'}
        <Input placeholder={t('owner.search', 'Search')} accessibilityLabel={labels.raw} />
      </div>;
    `,
      ),
    ).toBeNull();
  });

  it.each([
    'tests/Panel.tsx',
    'src/__tests__/Panel.tsx',
    'src/__mocks__/Panel.tsx',
    'src/components/Panel.test.tsx',
    'src/components/Panel.spec.tsx',
    'src/components/Panel.stories.tsx',
    'src/components/Panel.story.tsx',
    'src/components/Panel.fixture.tsx',
    'src/fixtures/Panel.tsx',
    'src/__fixtures__/Panel.tsx',
    'src/generated/Panel.tsx',
    'src/__generated__/Panel.tsx',
    'src/components/Panel.gen.tsx',
    'src/components/Panel.generated.tsx',
    'dist/src/Panel.tsx',
    'src/extensions/(backend)/Panel.tsx',
    'src/components/Panel.server.tsx',
    'src/extensions/(frontend)/tool/Panel.mcp.tsx',
    'src/components/Panel.ts',
  ])('excludes nonproduction and nonclient source %s', (filePath) => {
    expect(check(filePath, 'const P = () => <Text>Ignore me</Text>;')).toBeNull();
  });

  it('allows a local reasoned exception, without hiding later copy', () => {
    const result = check(
      'src/components/Panel.tsx',
      `
      // no-untranslated-jsx: ignore - Po is the product name
      const Brand = () => <Text>Po</Text>;
      const Action = () => <Text>Save</Text>;
    `,
    );
    expect(result).not.toContain('"Po"');
    expect(result).toContain('"Save"');
  });

  it('allows JSX comment exceptions and same-line trailing comments', () => {
    expect(
      check(
        'src/components/Panel.tsx',
        `
      const P = () => <>
        {/* no-untranslated-jsx: ignore - keyboard shortcut */}
        <kbd>Esc</kbd>
        <Text>Po</Text> {/* no-untranslated-jsx: ignore - product name */}
      </>;
    `,
      ),
    ).toBeNull();
  });

  it('preserves local exceptions after regex and template continuations', () => {
    const result = check(
      'src/components/Panel.tsx',
      `const P = () => <>
        <Text>{/\\/\\//u.test(asset) && \`· \${asset}\`}</Text>
        <Input placeholder={/* no-untranslated-jsx: ignore - example path */ '~/.po/config.yaml'} />

        <Text>Save</Text>
      </>;`,
    );
    expect(result).not.toContain('config.yaml');
    expect(result).toContain('"Save"');
  });
  it('does not accept an empty reason or a directive in a string', () => {
    expect(
      check(
        'src/components/Panel.tsx',
        `
      // no-untranslated-jsx: ignore
      const P = () => <Text>Save</Text>;
    `,
      ),
    ).toContain('"Save"');
    expect(
      check(
        'src/components/Panel.tsx',
        `
      const marker = '// no-untranslated-jsx: ignore - not a comment';
      const P = () => <Text>Save</Text>;
    `,
      ),
    ).toContain('"Save"');
  });

  it('stays inside the configured root and tolerates missing source files', () => {
    expect(noUntranslatedJsx.check?.(path.join(root, '..', 'src', 'Elsewhere.tsx'), root)).toBeNull();
    expect(noUntranslatedJsx.check?.(path.join(root, 'src', 'Missing.tsx'), root)).toBeNull();
  });
  it('checks only visible MCP widget title and tuple label literals', () => {
    const result = check(
      'src/extensions/(frontend)/tool/read.mcp.tsx',
      `const View = () => (
      <McpToolFrame title="Read file">
        <McpToolFields fields={[
          ['Path', 'argument value'],
          [t('read.field.limit', 'Limit'), 10],
        ]} />
      </McpToolFrame>
    );`,
      noUntranslatedSurfaceCopy,
    );
    expect(result).toContain('"Read file"');
    expect(result).toContain('"Path"');
    expect(result).not.toContain('argument value');
    expect(result).not.toContain('"Limit"');
  });

  it('checks notification copy without flagging unrelated backend objects or localized fallback data', () => {
    const result = check(
      'src/extensions/(backend)/notify.server.ts',
      `
      events.notify({ body: 'Internal event' });
      const tool = { description: 'Model instructions' };
      execution.client.notify({
        // no-untranslated-surface-copy: ignore - Po is the product name
        title: 'Po',
        body: \`Ready for \${name}\`,
        subtitle: t('notice.details', 'Details'),
        localization: { body: { key: 'notice.ready', fallback: 'Fallback data' } },
      });`,
      noUntranslatedSurfaceCopy,
    );
    expect(result).toContain('"Ready for {…}"');
    expect(result).not.toMatch(/Po"|Internal event|Model instructions|Details|Fallback data/);
    expect(
      check('src/notify.test.ts', `execution.client.notify({ body: 'Fixture' });`, noUntranslatedSurfaceCopy),
    ).toBeNull();
  });
});
