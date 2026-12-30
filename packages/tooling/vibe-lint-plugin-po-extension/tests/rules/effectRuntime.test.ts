import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { effectRuntimeOnly } from '../../src/rules/effectRuntime.js';

describe('effect-runtime-only', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-effect-runtime-'));
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo' }));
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

  function check(filePath: string): string | null {
    return effectRuntimeOnly.check?.(filePath, root) ?? null;
  }

  it('rejects Cordis, inversify, and reflect-metadata declared in the manifest', () => {
    const manifest = write(
      'package.json',
      JSON.stringify({
        name: '@agimon-ai/po-team',
        dependencies: { '@deepseek-ai/cordis': '1.0.0', inversify: '7.10.4' },
        devDependencies: { 'reflect-metadata': '0.2.2' },
      }),
    );
    const message = check(manifest);
    expect(message).toContain('@deepseek-ai/cordis, inversify, reflect-metadata');
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-team', dependencies: { effect: '4.2.1' } }));
    expect(check(manifest)).toBeNull();
  });

  it('rejects retired container and extensionFile imports anywhere in the package, tests included', () => {
    const source = write(
      'src/services/team/index.ts',
      [
        "import 'reflect-metadata';",
        "import { Container } from 'inversify';",
        "import { Context } from '@deepseek-ai/cordis';",
        "import { defineRoot } from '@agimon-ai/po-core/extensionFile';",
        "const lazy = () => import('@deepseek-ai/cordis/lib');",
        'export { Container, Context, defineRoot, lazy };',
      ].join('\n'),
    );
    const message = check(source);
    expect(message).toContain('reflect-metadata import');
    expect(message).toContain('inversify import');
    expect(message).toContain('@deepseek-ai/cordis import');
    expect(message).toContain('@deepseek-ai/cordis/lib import');
    expect(message).toContain('@agimon-ai/po-core/extensionFile import (import from @agimon-ai/po-core/pluginAbi)');

    const test = write('tests/team.test.ts', "import { Context } from '@deepseek-ai/cordis';\nexport { Context };\n");
    expect(check(test)).toContain('@deepseek-ai/cordis import');
  });

  it('rejects Context.Tag, ServiceMap, LayerMap, LayerRef, and Runtime<R> from effect', () => {
    const named = write(
      'src/schemas/notes.ts',
      [
        "import { Context, LayerMap, ServiceMap } from 'effect';",
        "import type { Runtime } from 'effect';",
        "export class Notes extends Context.Tag('po/notes')<Notes, object>() {}",
        'export type R = Runtime.Runtime<never>;',
        'export { LayerMap, ServiceMap };',
      ].join('\n'),
    );
    const message = check(named);
    expect(message).toContain('Context.Tag (use Context.Service)');
    expect(message).toContain('effect LayerMap');
    expect(message).toContain('effect ServiceMap');
    expect(message).toContain('Runtime<R>');

    const modules = write(
      'src/schemas/modules.ts',
      [
        "import * as LayerRef from 'effect/LayerRef';",
        "import * as Context from 'effect/Context';",
        "import { Runtime } from 'effect/Runtime';",
        "import * as E from 'effect';",
        "export const Tag = Context.Tag('po/x');",
        'export type R = Runtime<never>;',
        'export const map = E.LayerMap;',
        'export { LayerRef };',
      ].join('\n'),
    );
    const moduleMessage = check(modules);
    expect(moduleMessage).toContain('effect LayerRef');
    expect(moduleMessage).toContain('Context.Tag');
    expect(moduleMessage).toContain('Runtime<R>');
    expect(moduleMessage).toContain('effect LayerMap');
  });

  it('accepts Context.Service, the plugin ABI, and unrelated Tag or Runtime names', () => {
    const source = write(
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
      [
        "import { defineRoot } from '@agimon-ai/po-core/pluginAbi';",
        "import { Context, Effect } from 'effect';",
        "import { Tag, type Runtime } from './local';",
        "export class Notes extends Context.Service<Notes, object>()('po/notes') {}",
        'export type R = Runtime<never>;',
        'export const t = Tag;',
        'export default defineRoot(Effect.succeed({}), { id: "demo" });',
      ].join('\n'),
    );
    expect(check(source)).toBeNull();
    const built = write('dist/index.mjs', "import { Context } from '@deepseek-ai/cordis';");
    expect(check(built)).toBeNull();
  });
});
