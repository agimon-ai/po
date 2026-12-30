import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { noRawThemeColor } from '../../src/rules/theming.js';

describe('No raw theme colour rule', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-theming-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function check(relativePath: string, source: string): string | null | undefined {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return noRawThemeColor.check?.(filePath, root);
  }

  it('accepts token classes and CSS custom properties', () => {
    const result = check(
      'src/web/features/session/ToolCard.tsx',
      [
        "const card = 'rounded-md border border-po-edge-red bg-po-tint-yellow text-po-hi';",
        "const shadow = 'var(--po-blue)';",
        'export const ToolCard = () => null;',
      ].join('\n'),
    );

    expect(result).toBeNull();
  });

  it('rejects a Tailwind arbitrary colour and names the token vocabulary', () => {
    const result = check(
      'src/web/features/session/ToolCard.tsx',
      "const card = 'rounded-md bg-[#312A1C] text-po-yellow';\nexport const ToolCard = () => null;\n",
    );

    expect(result).toContain("hardcodes 'rounded-md bg-[#312A1C] text-po-yellow'");
    expect(result).toContain('bg-po-tint-yellow');
  });

  it('rejects a bare colour string in a style value', () => {
    const result = check(
      'src/web/RunCard.tsx',
      "export const RunCard = () => <div style={{ backgroundColor: '#282c34' }} />;\n",
    );

    expect(result).toContain("hardcodes '#282c34'");
  });

  it('rejects rgb and hsl functions', () => {
    expect(check('src/components/Dot.tsx', "const fill = 'rgb(255 108 107)';\n")).toContain("'rgb(255 108 107)'");
    expect(check('src/components/Dot.tsx', "const fill = 'hsla(0, 100%, 50%, 0.4)';\n")).toContain('hardcodes');
  });

  it('covers a component colocated beside a routed browser surface', () => {
    const result = check(
      'src/extensions/workspaces/sessions/(frontend)/tool/_components/GrepToolMessage.tsx',
      "const row = 'rounded-md bg-[#312A1C]';\nexport const GrepToolMessage = () => null;\n",
    );

    expect(result).toContain("hardcodes 'rounded-md bg-[#312A1C]'");
  });

  it('covers a native routed file and its colocated helpers, naming the Unistyles theme', () => {
    const tool = check(
      'src/extensions/workspaces/sessions/(frontend)/tool/task.native.tsx',
      "const styles = { row: { backgroundColor: '#282c34' } };\n",
    );
    const helper = check(
      'src/extensions/workspaces/sessions/(frontend)/tool/_lib/TaskToolMessage.native.tsx',
      "const tint = 'rgb(255 108 107)';\n",
    );

    expect(tool).toContain("hardcodes '#282c34'");
    expect(tool).toContain('theme.colors');
    expect(tool).not.toContain('bg-po-panel');
    expect(helper).toContain("'rgb(255 108 107)'");
  });

  it('accepts a native file that reads colours from the theme', () => {
    const result = check(
      'src/extensions/workspaces/sessions/(frontend)/tool/task.native.tsx',
      'const styles = StyleSheet.create((theme) => ({ row: { backgroundColor: theme.colors.panel } }));\n',
    );

    expect(result).toBeNull();
  });

  it('leaves the backend side alone', () => {
    const overlay = check(
      'src/extensions/workspaces/sessions/(backend)/tool/taskStatus.server.ts',
      "const bg = '#282c34';\n",
    );
    const tool = check('src/extensions/workspaces/sessions/(backend)/tool/grep.server.ts', "const bg = '#282c34';\n");

    expect(overlay).toBeNull();
    expect(tool).toBeNull();
  });

  it('leaves the theme runtime, the theme configs and the tests alone', () => {
    expect(check('src/theme/builtinThemes.ts', "export const bg = '#282c34';\n")).toBeNull();
    expect(check('tests/theme/theme.test.ts', "expect(theme.tokens.bg).toBe('#282c34');\n")).toBeNull();
    expect(check('src/components/Dot.test.tsx', "const fill = '#282c34';\n")).toBeNull();
  });

  it('ignores server code and unreadable files', () => {
    expect(check('src/adapters/httpServer.ts', "const brand = '#282c34';\n")).toBeNull();
    expect(noRawThemeColor.check?.(path.join(root, 'src/web/missing.tsx'), root)).toBeNull();
  });
});
