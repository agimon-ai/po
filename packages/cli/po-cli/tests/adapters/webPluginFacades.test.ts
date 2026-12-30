import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseAst } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';

import { esModuleExportNames, renderWebPluginFacade } from '../../src/builders/web/webPluginVite';

let scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes the given files into a fresh directory and returns it. */
function files(contents: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-facade-names-'));
  scratch.push(dir);
  for (const [name, text] of Object.entries(contents)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe('shared-module facade export names', () => {
  it('follows relative and shared bare re-exports, resolving the shared one from the re-exporting file', async () => {
    const dir = files({
      'react-store/index.js': "export * from './hooks.js';\nexport * from '@tanstack/store';\nexport default 1;\n",
      'react-store/hooks.js': "export function useStore() {}\nexport * from './index.js';\n",
      'store/index.js': 'export class Store {}\nexport const { batch, derived: Derived } = {};\nexport default 2;\n',
    });
    const resolved: Array<[string, string]> = [];
    const names = await esModuleExportNames('@tanstack/react-store', path.join(dir, 'react-store/index.js'), {
      parse: (code) => parseAst(code),
      resolve: async (source, importer) => {
        resolved.push([source, importer]);
        return path.join(dir, 'store/index.js');
      },
    });
    expect([...names].sort()).toEqual(['Derived', 'Store', 'batch', 'default', 'useStore']);
    expect(resolved).toEqual([['@tanstack/store', path.join(dir, 'react-store/index.js')]]);
  });

  it('rejects a bare re-export of a module outside the shared set, naming both specifiers', async () => {
    const dir = files({ 'index.js': "export * from 'left-pad';\n" });
    await expect(
      esModuleExportNames('@agimon-ai/po-web-components', path.join(dir, 'index.js'), {
        parse: (code) => parseAst(code),
        resolve: async () => undefined,
      }),
    ).rejects.toThrow(/'@agimon-ai\/po-web-components'.*'left-pad'/);
  });

  it('rejects an unparseable module, naming its specifier', async () => {
    const dir = files({ 'index.js': 'export const = ;\n' });
    await expect(
      esModuleExportNames('@codemirror/view', path.join(dir, 'index.js'), {
        parse: (code) => parseAst(code),
        resolve: async () => undefined,
      }),
    ).rejects.toThrow(/'@codemirror\/view' cannot be parsed/);
  });

  it('renders a facade that reads each name from the page runtime', () => {
    expect(renderWebPluginFacade('react', ['useState', 'version'])).toBe(
      [
        'const runtime = globalThis.PoWebPluginRuntime.react;',
        'const _0 = runtime["useState"];',
        'const _1 = runtime["version"];',
        'export { _0 as useState, _1 as version };',
        'export default runtime;',
        '',
      ].join('\n'),
    );
  });
  it('retains destructured bindings, namespace exports, and quoted export names', async () => {
    const dir = files({
      'index.js': `export const [first,,...rest] = [];
export const { field = 1, nested: alias, ...other } = {};
export * as grouped from './child.js';
const value = 1; export { value as "odd-name" };`,
    });
    const names = await esModuleExportNames('@tanstack/store', path.join(dir, 'index.js'), {
      parse: (code) => parseAst(code),
      resolve: async () => undefined,
    });
    expect([...names].sort()).toEqual(['alias', 'field', 'first', 'grouped', 'odd-name', 'other', 'rest']);
    const facade = renderWebPluginFacade('@tanstack/store', [...names, 'default']);
    expect(facade).toContain('as "odd-name"');
    expect(facade).toContain('export default runtime["default"]');
    expect(renderWebPluginFacade('@tanstack/store', [])).toBe(
      'const runtime = globalThis.PoWebPluginRuntime.tanstackStore;\n',
    );
  });

  it('refuses a shared re-export whose host copy cannot be resolved', async () => {
    const dir = files({ 'index.js': "export * from '@tanstack/store';" });
    await expect(
      esModuleExportNames('@tanstack/react-store', path.join(dir, 'index.js'), {
        parse: (code) => parseAst(code),
        resolve: async () => undefined,
      }),
    ).rejects.toThrow("re-exports '@tanstack/store', which does not resolve");
  });
});
