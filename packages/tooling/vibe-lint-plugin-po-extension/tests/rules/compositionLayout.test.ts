import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { compositionLayout } from '../../src/rules/compositionLayout.js';

const roots: string[] = [];
function fixture(relative: string, source = "export { service } from '../services/example';", adopted = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'composition-layout-'));
  roots.push(root);
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      adopted
        ? {
            poServer: { entry: './src/extensions/server.ts' },
          }
        : {},
    ),
  );
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return { root, file };
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('composition layout path bans', () => {
  it.each([
    'adapters/pi/index.ts',
    'container/index.ts',
    'containers/runtime.ts',
    'commands/open.ts',
    'providers/status.ts',
  ])('rejects src/%s even when it only forwards exports', (relative) => {
    const { root, file } = fixture(`src/${relative}`);
    expect(compositionLayout.check?.(file, root)).toContain('Forbidden composition path');
  });
  it('rejects nested public entries', () => {
    const { root, file } = fixture('src/exports/extensions/web.ts');
    expect(compositionLayout.check?.(file, root)).toContain('Nested export path');
  });
  it.each(['export const plugin = {};', "import { plugin } from '../extensions/server'; export { plugin };", ''])(
    'rejects executable or empty public entries',
    (source) => {
      const { root, file } = fixture('src/exports/service.ts', source);
      expect(compositionLayout.check?.(file, root)).toContain('forward shared public APIs only');
    },
  );
  it('accepts flat forwarding exports', () => {
    const { root, file } = fixture('src/exports/service.ts');
    expect(compositionLayout.check?.(file, root)).toBeNull();
  });
  it('accepts only forwarding TypeScript templates without weakening their public contract', () => {
    const valid = fixture(
      'src/exports/service.ts.liquid',
      "export * from '../services/{{ topic | camelCase }}Api';\nexport type * from '../services/example/type';",
    );
    expect(compositionLayout.check?.(valid.file, valid.root)).toBeNull();
    for (const source of [
      'export const implementation = {};',
      'export { local };',
      "export * from '../extensions/server';",
      '',
    ]) {
      const invalid = fixture('src/exports/service.ts.liquid', source);
      expect(compositionLayout.check?.(invalid.file, invalid.root)).toContain('forward shared public APIs only');
    }
    const nested = fixture('src/exports/extensions/server.ts.liquid');
    expect(compositionLayout.check?.(nested.file, nested.root)).toContain('Nested export path');
    const nonTypeScript = fixture('src/exports/service.js.liquid');
    expect(compositionLayout.check?.(nonTypeScript.file, nonTypeScript.root)).toContain('TypeScript forwarding module');
    const local = fixture('src/exports/service.ts', 'export { local };');
    expect(compositionLayout.check?.(local.file, local.root)).toContain('forward shared public APIs only');
  });

  it('rejects redundant extension re-exports', () => {
    const { root, file } = fixture('src/exports/server.ts', "export { plugin } from '../extensions/server';");
    expect(compositionLayout.check?.(file, root)).toContain('move extension entries into src/extensions');
  });
  it('rejects forbidden paths without adoption metadata', () => {
    const { root, file } = fixture('src/adapters/server.ts', 'export const plugin = {};', false);
    expect(compositionLayout.check?.(file, root)).toContain('Forbidden composition path');
  });
  it.each([
    'controllers/author.ts',
    'services/catalog/index.ts',
    'models/session.ts',
    'tools/author.ts',
    'extensions/server.ts',
  ])('accepts src/%s', (relative) => {
    const { root, file } = fixture(`src/${relative}`, 'export const implementation = {};');
    expect(compositionLayout.check?.(file, root)).toBeNull();
  });
});

describe('saved session API exports', () => {
  const contracts = "export { apiContracts, default } from '../schemas/apiContracts';";
  const guard = "if (request.method !== 'GET') return new Response(null, { status: 405 });";
  const read = "const { read } = await import('../services/store'); return read(request);";
  function check(source: string) {
    const { file, root } = fixture('src/exports/apiContracts.ts', contracts + source);
    return compositionLayout.check?.(file, root);
  }
  function loader(body: string) {
    return 'export async function loadSavedSessionApi(input: Input) { const { request } = input;' + body + '}';
  }
  it('keeps saved reads optional for live-only contracts', () => {
    expect(check('')).toBeNull();
  });
  it('checks lazy readers in the extension scaffold before topic substitution', () => {
    const body =
      "const { create{{ topic | pascalCase }}Api } = await import('../services/{{ topic | camelCase }}Api'); return create{{ topic | pascalCase }}Api().fetch(request);";
    const { file, root } = fixture('src/exports/apiContracts.ts.liquid', contracts + loader(guard + body));
    expect(compositionLayout.check?.(file, root)).toBeNull();
    fs.writeFileSync(file, contracts + loader(body));
    expect(compositionLayout.check?.(file, root)).toContain('GET-only');
  });
  it('allows a guarded lazy reader with type-only imports', () => {
    expect(check("import type { Input } from '../types/input';" + loader(guard + read))).toBeNull();
  });
  it.each([
    '',
    guard.replace('GET', 'POST'),
    guard.replace('405', '200'),
    guard.replace('!==', '==='),
    '/*' + guard + '*/',
  ])('rejects missing or ineffective GET guards: %s', (invalid) => {
    expect(check(loader(invalid + read))).toContain('GET-only');
  });
  it.each([
    "import '../services/store';",
    "export * from '../services/store';",
    "const store = import('../services/store');",
  ])('rejects eager runtime loading: %s', (eager) => {
    expect(check(eager + loader(guard + read))).toContain('dynamically import');
  });
  it('requires runtime imports inside the loader after the guard', () => {
    expect(check(loader(guard + 'return read(request);'))).toContain('dynamically import');
    expect(check(loader("await import('../services/store');" + guard + read))).toContain('dynamically import');
    expect(check("export { loadSavedSessionApi } from '../services/store';")).toContain('dynamically import');
  });
});
