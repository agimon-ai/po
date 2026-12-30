import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SERVICES = path.join(import.meta.dirname, '../src/services');

function exportNames(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  return [...text.matchAll(/^export (?:async )?(?:function|const|class|type|interface) ([A-Za-z0-9_]+)/gmu)]
    .map((match) => match[1]!)
    .sort();
}

describe('edge variants', () => {
  const files = fs.readdirSync(SERVICES, { recursive: true, encoding: 'utf8' });
  const pairs = files
    .filter((file) => file.endsWith('.edge.ts'))
    .map((file) => [path.join(SERVICES, file), path.join(SERVICES, file.replace(/\.edge\.ts$/u, '.ts'))] as const)
    .filter(([, node]) => fs.existsSync(node));

  it('keeps config services free of synchronous filesystem variants', () => {
    expect(files.filter((file) => ['sync.ts', 'sync.edge.ts'].includes(path.basename(file)))).toEqual([]);
  });

  it.each(pairs.map(([edge, node]) => [path.relative(SERVICES, edge), edge, node]))(
    '%s exports exactly what its Node variant exports',
    (_name, edge, node) => {
      expect(exportNames(edge)).toEqual(exportNames(node));
    },
  );
});
