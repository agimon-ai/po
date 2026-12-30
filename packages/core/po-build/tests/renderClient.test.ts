import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { generateExtension } from '../src/services/generate';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ROUTE_LEAF = 'export default defineRoute(api);\n';
const ROUTE_TABLE = 'export const routes = {};\n';
/** A browser half, which is what makes a client worth emitting at all. */
const FRONTEND = 'export default {};\n';

function packageWith(files: Readonly<Record<string, string>>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-client-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@agimon-ai/po-file-edit' }));
  for (const relative of Object.keys(files)) {
    const absolute = path.join(dir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, files[relative] as string);
  }
  return dir;
}

const generatedOf = (dir: string, name: string): string | undefined => {
  const file = path.join(dir, `generated/${name}.ts`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
};
const clientOf = (dir: string): string | undefined => generatedOf(dir, 'client');
const nativeClientOf = (dir: string): string | undefined => generatedOf(dir, 'client.native');

describe('the generated client', () => {
  it('injects the base path and the scope the folder tree declares', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(backend)/api/file-edits/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    const client = clientOf(dir) as string;

    expect(client).toContain("export const apiScopes = ['session'] as const;");
    expect(client).toContain("basePath: 'file-edits',");
    expect(client).toContain("import { routes } from '../src/types/apiRoutes';");
  });

  it('cascades a host mount down, because a server plugin serves every scope below it', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/(backend)/api/log/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toContain("export const apiScopes = ['host', 'workspace', 'session'] as const;");
  });

  it('gives a package with several mounts one client each, named from the folder', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/(backend)/api/voice-client-settings/route.server.ts': ROUTE_LEAF,
      'src/extensions/workspaces/sessions/(backend)/api/voice-media/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    const client = clientOf(dir) as string;

    expect(client).toContain('export const voiceClientSettings = createApiClient(routes, {');
    expect(client).toContain("basePath: 'voice-client-settings',");
    expect(client).toContain('export const voiceMedia = createApiClient(routes, {');
    expect(client).toContain("basePath: 'voice-media',");
  });

  it('emits nothing for a package with no route table', () => {
    const dir = packageWith({
      'src/extensions/workspaces/sessions/(backend)/api/file-edits/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBeUndefined();
  });

  /**
   * Ten packages still hold the flat `api/route.server.ts`, whose base path
   * lives in a hand-written value the build cannot read. They keep their own
   * URLs until the folder is renamed, and must not get a client naming the
   * wrong mount.
   */
  it('emits nothing for the flat api/ folder that predates the convention', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(backend)/api/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBeUndefined();
  });

  it('reports a route table that no api folder mounts', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/(backend)/tool/grep.server.ts': 'export default {};\n',
    });
    const result = generateExtension({ packageDir: dir });
    expect(result.notices.map((notice) => notice.message)).toContain(
      'declares API routes, but no (backend)/api/<base-path>/ folder says where they are mounted',
    );
  });

  it('deletes a stale client when the route table goes away', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(backend)/api/file-edits/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBeDefined();

    fs.rmSync(path.join(dir, 'src/types/apiRoutes.ts'));
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBeUndefined();
  });

  it('never writes a po-core import as anything but text, keeping runtime packages out of the build', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(backend)/api/file-edits/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    const client = clientOf(dir) as string;
    expect(client).toContain("from '@agimon-ai/po-core/web'");
    expect(client).toContain("from '@agimon-ai/po-web-security/browser'");
    const { dependencies = {} } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    expect(Object.keys(dependencies).filter((name) => name.startsWith('@agimon-ai/'))).toEqual([
      '@agimon-ai/po-contract',
    ]);
  });
});

describe('packages with no browser half', () => {
  const FRONTEND = 'export default {};\n';

  /**
   * The client carries the sealed transport and exists to be called from a
   * page. A node-only package that emitted one would have to depend on a
   * browser runtime it never loads, to satisfy a file nothing imports.
   */
  it('emits no client for a backend-only package, even with a route table', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(backend)/api/settings/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBeUndefined();
  });

  it('emits one as soon as the package grows a browser half', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/(backend)/api/settings/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toContain("basePath: 'settings',");
  });
});

describe('the native client', () => {
  const NATIVE = 'export default {};\n';
  const SESSION_ROUTE = 'src/extensions/workspaces/sessions/(backend)/api/file-edits/route.server.ts';

  it('leaves the browser client byte for byte as it was', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(frontend)/tab/Panel.native.tsx': NATIVE,
      [SESSION_ROUTE]: ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    expect(clientOf(dir)).toBe(
      [
        '// Generated by @agimon-ai/po-build. Do not edit by hand.',
        "import { createApiClient, sessionApiAddress } from '@agimon-ai/po-core/web';",
        "import { browserTransport } from '@agimon-ai/po-web-security/browser';",
        '',
        "import { routes } from '../src/types/apiRoutes';",
        '',
        "/** Scopes the tree mounts 'file-edits' at. */",
        "export const apiScopes = ['session'] as const;",
        '',
        'export const api = createApiClient(routes, {',
        '  scopes: apiScopes,',
        "  basePath: 'file-edits',",
        '  transport: (input, init) => browserTransport.fetch(input, init),',
        '  sessionAddress: sessionApiAddress,',
        '});',
        '',
      ].join('\n'),
    );
  });

  it('imports only the native host contract and reuses the same route table and mounts', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/workspaces/sessions/(frontend)/tab/Panel.native.tsx': NATIVE,
      [SESSION_ROUTE]: ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    const client = nativeClientOf(dir) as string;

    expect(client).toContain(
      "import { createApiClient, nativeApiTransport, sessionApiAddress } from '@agimon-ai/po-core/native';",
    );
    expect(client).toContain("import { routes } from '../src/types/apiRoutes';");
    expect(client).toContain("export const apiScopes = ['session'] as const;");
    expect(client).toContain("basePath: 'file-edits',");
    expect(client).toContain('  transport: nativeApiTransport,');
    expect(client).not.toContain('po-core/web');
    expect(client).not.toContain('po-web-security');
    expect(clientOf(dir)).toBeUndefined();
  });

  it('names each mount the way the browser client does', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.native.tsx': NATIVE,
      'src/extensions/(backend)/api/voice-client-settings/route.server.ts': ROUTE_LEAF,
      'src/extensions/workspaces/sessions/(backend)/api/voice-media/route.server.ts': ROUTE_LEAF,
    });
    generateExtension({ packageDir: dir });
    const client = nativeClientOf(dir) as string;
    expect(client).toContain("export const voiceClientSettingsScopes = ['host', 'workspace', 'session'] as const;");
    expect(client).toContain("export const voiceMediaScopes = ['session'] as const;");
  });

  it('emits none for a package with no native half, and deletes it when the half goes away', () => {
    const files = {
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.web.tsx': FRONTEND,
      'src/extensions/workspaces/sessions/(frontend)/tab/Panel.native.tsx': NATIVE,
      [SESSION_ROUTE]: ROUTE_LEAF,
    };
    const dir = packageWith(files);
    generateExtension({ packageDir: dir });
    expect(nativeClientOf(dir)).toBeDefined();

    fs.rmSync(path.join(dir, 'src/extensions/workspaces/sessions/(frontend)/tab/Panel.native.tsx'));
    generateExtension({ packageDir: dir });
    expect(nativeClientOf(dir)).toBeUndefined();
    expect(clientOf(dir)).toBeDefined();
  });

  it('reports a native-only route table that no api folder mounts', () => {
    const dir = packageWith({
      'src/types/apiRoutes.ts': ROUTE_TABLE,
      'src/extensions/(frontend)/tab/Panel.native.tsx': NATIVE,
      'src/extensions/(backend)/tool/grep.server.ts': 'export default {};\n',
    });
    const result = generateExtension({ packageDir: dir });
    expect(result.notices.map((notice) => notice.message)).toContain(
      'declares API routes, but no (backend)/api/<base-path>/ folder says where they are mounted',
    );
  });
});
