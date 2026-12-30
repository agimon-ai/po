import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkEdgeExportParity } from '../../src/rules/edgePortable.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

describe('edge export parity', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-export-parity-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  it('accepts matching runtime and type exports', () => {
    write(
      'src/mod.ts',
      'export interface Opts { a: string }\nexport type Level = "info";\nexport function run(): void {}\n',
    );
    const edge = write(
      'src/mod.edge.ts',
      'export interface Opts { a: string }\nexport type Level = "info";\nexport function run(): void {}\n',
    );
    expect(checkEdgeExportParity(edge)).toBeNull();
  });

  it('rejects missing, extra, and value/type mismatched exports', () => {
    write(
      'src/mod.ts',
      'export interface Opts { a: string }\nexport const flag = true;\nexport function run(): void {}\n',
    );
    const edge = write('src/mod.edge.ts', 'export const Opts = {};\nexport function extraOnly(): void {}\n');
    const problem = checkEdgeExportParity(edge);
    expect(problem).toContain('value/type mismatch Opts');
    expect(problem).toContain('missing flag, run');
    expect(problem).toContain('extra extraOnly');
  });

  it('verifies every X.edge.ts(x) in packages/ and layers/ matches its sibling X.ts(x) runtime and type exports', () => {
    const edgeFiles = fs
      .globSync('{packages,layers}/*/*/{src/**/*.edge.{ts,tsx},*.edge.{ts,tsx}}', {
        cwd: REPO_ROOT,
        exclude: ['**/node_modules/**', '**/dist/**'],
      })
      .sort();

    expect(edgeFiles.length).toBeGreaterThan(0);

    const failures: string[] = [];
    for (const rel of edgeFiles) {
      const problem = checkEdgeExportParity(path.resolve(REPO_ROOT, rel));
      if (problem) failures.push(`${rel}: ${problem}`);
    }
    expect(failures).toEqual([]);
  });
});
