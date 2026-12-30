import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkDesignTarget, verifyDesignReport, type DesignTargetManifest } from '../../src/exports';
import { checkDesignTargetEffect, verifyDesignReportEffect } from '../../src/services/designCheck';
import { extractStoryExports } from '../../src/services/storyPreview';
import { nodeDesignCheckFiles } from '../helpers/nodeHost';

describe('bounded design checks', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-design-check-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('discovers exact named exports without evaluating comments or string literals', () => {
    expect(
      extractStoryExports(
        "const note = 'export const Fake = {}'; // export const Comment = {};\n/* export const Block = {}; */\nexport default {}; export const Primary = { name: 'Primary label' }; export { Primary as Alias };",
      ),
    ).toEqual([{ exportName: 'Primary', label: 'Primary label' }, { exportName: 'Alias' }]);
    expect(extractStoryExports('/* unterminated comment\nexport const Hidden = {};')).toEqual([]);
  });

  it('reports raw classes, dynamic expressions, remote imports, and executable style directives', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src/Button.stories.tsx'),
      '/* <span className="bg-red-500" /> */\nexport default {}; export const Playground = {}; export function View(){return <><div className={tone} /><span className="bg-red-500" /></>} import \'./missing.css\';',
    );
    fs.writeFileSync(
      path.join(root, 'styles.css'),
      '/* var(--po-missing) */\n@import "https://example.test/theme.css";\n@plugin "bad";',
    );
    const target: DesignTargetManifest = {
      version: 1,
      appPath: '.',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Playground',
      sourceRoots: ['src'],
      styleFiles: ['styles.css'],
    };

    const report = await checkDesignTarget(target, root, nodeDesignCheckFiles, path);

    expect(report.status).toBe('not-ready');
    expect(report.violations.map(({ code }) => code)).toEqual([
      'executable-style-directive',
      'remote-import',
      'raw-theme-color',
    ]);
    expect(report.unresolved.map(({ code }) => code)).toEqual(['missing-import', 'dynamic-class-expression']);
  });

  it('evaluates conditions that choose whole class literals and keeps variables dynamic', async () => {
    fs.writeFileSync(
      path.join(root, 'View.stories.tsx'),
      [
        'export default {}; export const Playground = {};',
        "export const a = <div className={`flex ${open ? 'gap-2' : 'bg-red-500'}`} />;",
        "export const b = <div className={cn('flex', tone === 'error' ? 'text-po-red' : 'text-po-dim', on && 'p-2')} />;",
        "export const c = <div className={open ? 'size-4' : 'size-5'} />;",
        'export const d = <div className={`flex ${height}`} />;',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(root, 'styles.css'), ':root { --po-red: red; }');

    const report = await checkDesignTarget(
      {
        version: 1,
        appPath: '.',
        storyPath: 'View.stories.tsx',
        storyExport: 'Playground',
        sourceRoots: ['.'],
        styleFiles: ['styles.css'],
      },
      root,
      nodeDesignCheckFiles,
      path,
    );

    expect(report.violations.map(({ code, value }) => [code, value])).toEqual([['raw-theme-color', 'bg-red-500']]);
    expect(report.unresolved.map(({ code, value }) => [code, value])).toEqual([
      ['dynamic-class-expression', '`flex ${height}`'],
    ]);
    const values = report.recognized.map(({ value }) => value);
    expect(values).toEqual(expect.arrayContaining(['gap-2', 'text-po-red', 'text-po-dim', 'p-2', 'size-4', 'size-5']));
    expect(values).not.toContain('error');
  });

  it('keeps readiness incomplete when style or component coverage is absent', async () => {
    fs.writeFileSync(path.join(root, 'Button.stories.tsx'), 'export default {}; export const Playground = {};');

    const report = await checkDesignTarget(
      { version: 1, appPath: '.', storyPath: 'Button.stories.tsx', storyExport: 'Playground' },
      root,
      nodeDesignCheckFiles,
      path,
    );

    expect(report.status).toBe('incomplete');
    expect(report.unresolved.map(({ code }) => code)).toEqual([
      'style-context-not-declared',
      'source-roots-not-declared',
    ]);
  });

  it('shares probes only within one inspection and retains ordered findings', async () => {
    const names = Array.from({ length: 12 }, (_, i) => String(i).padStart(2, '0') + '.stories.tsx');
    for (const name of names) fs.writeFileSync(path.join(root, name), "import './shared'; export const Primary = {};");
    let probes = 0;
    const check = checkDesignTargetEffect(
      { version: 1, appPath: '.', storyPath: names[0]!, storyExport: 'Primary', sourceRoots: ['.'] },
      root,
      {
        ...nodeDesignCheckFiles,
        realpath(file) {
          if (path.basename(file) === 'shared') probes++;
          return nodeDesignCheckFiles.realpath(file);
        },
      },
      path,
    );
    const report = await Effect.runPromise(check);
    expect(probes).toBe(1);
    expect(report.unresolved.filter((item) => item.code === 'missing-import').map((item) => item.filePath)).toEqual(
      names,
    );
    fs.writeFileSync(path.join(root, 'shared.ts'), '');
    const refreshed = await Effect.runPromise(check);
    expect(probes).toBe(2);
    expect(refreshed.unresolved.some((item) => item.code === 'missing-import')).toBe(false);
  });

  it('bounds verification probes and retains stale paths in report order', async () => {
    const storyPath = 'A.stories.tsx';
    fs.writeFileSync(path.join(root, storyPath), 'export const Primary = {};');
    const report = await checkDesignTarget(
      { version: 1, appPath: '.', storyPath, storyExport: 'Primary' },
      root,
      nodeDesignCheckFiles,
      path,
    );
    const reportPath = path.join(root, 'report.json');
    const names = Array.from({ length: 16 }, (_, i) => 'missing' + i);
    fs.writeFileSync(reportPath, JSON.stringify({ ...report, fingerprints: names.map((path) => ({ path })) }));
    let active = 0,
      peak = 0;
    const result = await Effect.runPromise(
      verifyDesignReportEffect(
        reportPath,
        root,
        {
          ...nodeDesignCheckFiles,
          async realpath(file) {
            peak = Math.max(peak, ++active);
            try {
              return await nodeDesignCheckFiles.realpath(file);
            } finally {
              active--;
            }
          },
        },
        path,
      ),
    );
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(result.stalePaths).toEqual([...names, '[check]']);
  });

  it('marks evidence stale after an admitted source changes', async () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/Button.stories.tsx'), 'export default {}; export const Playground = {};');
    fs.writeFileSync(path.join(root, 'styles.css'), ':root { --po-bg: #fff; } .x { color: var(--po-bg); }');
    const target: DesignTargetManifest = {
      version: 1,
      appPath: '.',
      storyPath: 'src/Button.stories.tsx',
      storyExport: 'Playground',
      sourceRoots: ['src'],
      styleFiles: ['styles.css'],
      managedTokens: ['--po-bg'],
    };
    const report = await checkDesignTarget(target, root, nodeDesignCheckFiles, path);
    const reportPath = path.join(root, 'design-check.json');
    fs.writeFileSync(reportPath, JSON.stringify(report));

    await expect(verifyDesignReport(reportPath, root, nodeDesignCheckFiles, path)).resolves.toMatchObject({
      current: true,
      stalePaths: [],
    });
    fs.appendFileSync(path.join(root, 'styles.css'), '\n/* changed */');
    const verification = await verifyDesignReport(reportPath, root, nodeDesignCheckFiles, path);
    expect(verification.current).toBe(false);
    expect(verification.stalePaths).toContain('styles.css');
  });
});
