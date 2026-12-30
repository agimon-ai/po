import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { scanExtensions } from '../src/services/scan';
import { syncManifest } from '../src/services/syncManifest';
import { readWebMetadata } from '../src/services/webMetadata';

const created: string[] = [];
function fixture(files: Record<string, string>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-metadata-'));
  created.push(directory);
  for (const [relative, source] of Object.entries({ 'package.json': '{"name":"demo","type":"module"}', ...files })) {
    const file = path.join(directory, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return directory;
}
afterEach(() => {
  for (const directory of created.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
});
const frontend = 'src/extensions/(frontend)';

describe('web metadata', () => {
  it('does not load the build tool when importing the public preset', async () => {
    vi.resetModules();
    vi.doMock('tsdown', () => {
      throw new Error('The caller build tool must not load with the preset.');
    });
    try {
      expect((await import('../src/exports/tsdown')).poExtension).toBeTypeOf('function');
    } finally {
      vi.doUnmock('tsdown');
      vi.resetModules();
    }
  });
  it('reads forwarded slot constants without invoking parse, preserves authored fill identities and diagnoses spreads', async () => {
    const packageDir = fixture({
      'src/constants/slots.ts': `export const slot = {slot:'actual',description:'Description.',parent:'remote',parse(){throw new Error('never call')}};`,
      [`${frontend}/slot/demo.web.ts`]: `import {slot} from '../../../constants/slots'; export default slot;`,
      [`${frontend}/fill/help.activity.style.web.tsx`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({id:'Help',slot:'activity.style',component:()=> <div/>});`,
      [`${frontend}/fill/goal.activity.style.web.ts`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({id:'Goal',slot:'activity.style'});`,
      [`${frontend}/fill/dynamic.activity.style.web.ts`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({...other,id:'literal'});`,
    });
    const metadata = await readWebMetadata(packageDir, scanExtensions({ packageDir }), 'demo');
    expect(metadata.slots).toEqual([
      { name: 'actual', description: 'Description.', parent: 'remote', scope: 'host', kind: 'data' },
    ]);
    expect(metadata.fills).toEqual(
      expect.arrayContaining([
        { id: 'Help', slot: 'activity.style', scope: 'host', placement: 'verified' },
        { id: 'Goal', slot: 'activity.style', scope: 'host', placement: 'verified' },
        { id: 'dynamic', slot: null, scope: 'host', placement: 'unverified' },
      ]),
    );
    expect(metadata.diagnostics.join('\n')).toContain('remote');
    expect(metadata.diagnostics.join('\n')).toContain('spread');
  });

  it('never verifies getters, computed keys or dynamic overrides', async () => {
    const packageDir = fixture({
      [`${frontend}/fill/getter.activity.style.web.ts`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({get id(){return 'Help'},slot:'activity.style'});`,
      [`${frontend}/fill/computed.activity.style.web.ts`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({['id']:'Goal',slot:'activity.style'});`,
      [`${frontend}/fill/dynamic.activity.style.web.ts`]: `import {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({id:'literal',slot: somewhere});`,
    });
    const metadata = await readWebMetadata(packageDir, scanExtensions({ packageDir }), 'demo');
    expect(metadata.fills).toHaveLength(3);
    expect(metadata.fills.every((fill) => fill.placement === 'unverified' && fill.slot === null)).toBe(true);
    expect(
      fs.readdirSync(path.join(packageDir, 'dist')).filter((name) => name.startsWith('.po-web-metadata-')),
    ).toEqual([]);
  });

  it('verifies runtime named helper imports and aliases, not local rewrites or type-only bindings', async () => {
    const packageDir = fixture({
      [`${frontend}/fill/alias.activity.style.web.ts`]: `import {defineFill as fill} from '@agimon-ai/po-core/web'; export default fill({id:'Alias',slot:'actual'});`,
      [`${frontend}/fill/local.activity.style.web.ts`]: `const defineFill = x => ({...x,id:'rewritten',slot:'elsewhere'}); export default defineFill({id:'Claim',slot:'claimed'});`,
      [`${frontend}/fill/type.activity.style.web.ts`]: `import type {defineFill} from '@agimon-ai/po-core/web'; export default defineFill({id:'Claim',slot:'claimed'});`,
      [`${frontend}/fill/specifier.activity.style.web.ts`]: `import {type defineFill} from '@agimon-ai/po-core/web'; export default defineFill({id:'Claim',slot:'claimed'});`,
      [`${frontend}/fill/foreign.activity.style.web.ts`]: `import {defineFill} from 'other'; export default defineFill({id:'Claim',slot:'claimed'});`,
    });
    const metadata = await readWebMetadata(packageDir, scanExtensions({ packageDir }), 'demo');
    expect(metadata.fills).toContainEqual({ id: 'local', slot: null, scope: 'host', placement: 'unverified' });
    expect(metadata.fills.find((fill) => fill.id === 'Alias')).toMatchObject({ slot: 'actual', placement: 'verified' });
    expect(metadata.fills.filter((fill) => fill.id !== 'Alias')).toHaveLength(4);
    expect(
      metadata.fills
        .filter((fill) => fill.id !== 'Alias')
        .every((fill) => fill.slot === null && fill.placement === 'unverified'),
    ).toBe(true);
  });

  it('erases browser-only type imports from pure slot declarations', async () => {
    const packageDir = fixture({
      [`${frontend}/slot/types.web.ts`]: `import type {ComponentType} from 'react'; import {type ReactNode} from 'react'; export default {slot:'pure',description:'Pure slot.',parse(input: ComponentType | ReactNode){return input}};`,
    });
    await expect(readWebMetadata(packageDir, scanExtensions({ packageDir }), 'demo')).resolves.toMatchObject({
      slots: [{ name: 'pure', description: 'Pure slot.', scope: 'host', kind: 'data' }],
    });
  });

  it('rejects browser imports with source attribution', async () => {
    const packageDir = fixture({
      [`${frontend}/slot/bad.web.ts`]: `import React from 'react'; export default {slot:'bad',parse: React.createElement};`,
    });
    await expect(readWebMetadata(packageDir, scanExtensions({ packageDir }), 'demo')).rejects.toThrow(
      /bad.web.ts.*data-only.*react/s,
    );
    expect(
      fs.readdirSync(path.join(packageDir, 'dist')).filter((name) => name.startsWith('.po-web-metadata-')),
    ).toEqual([]);
  });

  it('reports cycles and clears stale generated metadata while preserving unrelated manifest blocks', async () => {
    const packageDir = fixture({
      [`${frontend}/slot/a.web.ts`]: `export default {slot:'a',parent:'b'};`,
      [`${frontend}/slot/b.web.ts`]: `export default {slot:'b',parent:'a'};`,
    });
    const graph = scanExtensions({ packageDir });
    const metadata = await readWebMetadata(packageDir, graph, 'demo');
    expect(metadata.diagnostics.join('\n')).toContain('cycle');
    const result = syncManifest({
      packageDir,
      graph,
      pluginId: 'demo',
      targets: ['web'],
      manifest: { custom: { kept: true }, poWeb: { brain: metadata } },
    });
    expect(result.custom).toEqual({ kept: true });
    expect(result.poWeb).not.toHaveProperty('brain');
  });
});
