import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { collectDoctorReport } from '../../src/cli/commands/doctor';

describe('po doctor retired names', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function tree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-doctor-retired-'));
    roots.push(root);
    const repo = path.join(root, 'repo');
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
    fs.mkdirSync(home);
    return { repo, home };
  }

  it('reports a leftover modes.yaml with the rename', async () => {
    const { repo, home } = tree();
    fs.writeFileSync(path.join(repo, '.po', 'modes.yaml'), 'majorMode:\n  copilot: []\n');

    const report = await collectDoctorReport({ HOME: home, PO_ROOT: repo }, repo);

    expect(report.sections.find((section) => section.label === 'presets.yaml')?.problems).toEqual([
      expect.stringContaining(`${path.join(repo, '.po', 'modes.yaml')} was renamed to presets.yaml.`),
    ]);
  });

  it('reports a leftover PO_MAJOR_MODE', async () => {
    const { repo, home } = tree();

    const report = await collectDoctorReport({ HOME: home, PO_ROOT: repo, PO_MAJOR_MODE: 'copilot' }, repo);

    expect(report.sections.find((section) => section.label === 'environment')?.problems).toEqual([
      'PO_MAJOR_MODE was replaced by PO_PRESET',
    ]);
  });

  it('reports a PO_MODE that names a retired output mode', async () => {
    const { repo, home } = tree();

    const report = await collectDoctorReport({ HOME: home, PO_ROOT: repo, PO_MODE: 'rpc' }, repo);

    expect(report.sections.find((section) => section.label === 'environment')?.problems).toEqual([
      'PO_MODE selects modes; rpc is not a mode. Use ids such as --mode plan,help.',
    ]);
  });
});
